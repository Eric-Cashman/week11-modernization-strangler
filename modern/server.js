// MODERN ORDERS MICROSERVICE
// Owns its OWN data store (a JSON file standing in for a dedicated database).
// It never reads the legacy database at request time, so a legacy outage cannot hurt it.
// Data arrives two ways during the transition:
//   1. Inbound sync  : poll the legacy change feed (stand-in for CDC via Debezium / AWS DMS)
//   2. Outbound write: new orders are queued in an outbox and written back to the legacy
//                      system so legacy reports keep working (dual-write with retry)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 3100);
const LEGACY_URL = process.env.LEGACY_URL || 'http://legacy_service:3000';
const DATA_FILE = process.env.DATA_FILE || '/data/store.json';
const SYNC_MS = Number(process.env.SYNC_MS || 3000);

// ---- persistence ----
let state = { cursor: 0, orders: {}, outbox: [], nextLegacyId: 5000 };
try {
  state = { ...state, ...JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) };
} catch {
  /* first start */
}
function save() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(state));
}

// ---- schema translation: legacy row -> modern v2 ----
function fromLegacy(row) {
  const totalCents = Math.round(parseFloat(row.AMT) * 100);
  return {
    id: `ord-${row.ORDER_ID}`,
    customerId: row.CUST_ID,
    items: [{ sku: row.ITEM_SKU, qty: row.QTY, unitPriceCents: Math.round(totalCents / row.QTY) }],
    totalCents,
    currency: 'USD',
    status: 'confirmed',
    createdAt: new Date(row.ORD_DATE + 'T00:00:00Z').toISOString(),
    source: 'legacy-sync',
  };
}
function toLegacy(order, legacyId) {
  const it = order.items[0];
  return {
    ORDER_ID: legacyId,
    CUST_ID: order.customerId,
    ITEM_SKU: it.sku,
    QTY: it.qty,
    AMT: (order.totalCents / 100).toFixed(2),
    ORD_DATE: order.createdAt.slice(0, 10),
  };
}

// ---- sync worker ----
let lastSync = { ok: null, at: null, error: null };
async function pullFromLegacy() {
  const r = await fetch(`${LEGACY_URL}/internal/orders/changes?since=${state.cursor}`, {
    signal: AbortSignal.timeout(2000),
  });
  if (!r.ok) throw new Error(`legacy responded ${r.status}`);
  const { cursor, changes } = await r.json();
  for (const row of changes) {
    const o = fromLegacy(row);
    if (!state.orders[o.id]) state.orders[o.id] = o; // idempotent upsert
  }
  state.cursor = cursor;
}
async function flushOutbox() {
  while (state.outbox.length) {
    const item = state.outbox[0];
    const r = await fetch(`${LEGACY_URL}/internal/orders/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(item),
      signal: AbortSignal.timeout(2000),
    });
    if (!r.ok) throw new Error(`legacy sync responded ${r.status}`);
    state.outbox.shift();
  }
}
async function syncOnce() {
  try {
    await flushOutbox();
    await pullFromLegacy();
    lastSync = { ok: true, at: new Date().toISOString(), error: null };
  } catch (e) {
    // Legacy down? Fine. We keep serving from our own store and retry next tick.
    if (lastSync.ok !== false) console.log(`[modern] legacy unreachable (${e.message}); serving from local store`);
    lastSync = { ok: false, at: new Date().toISOString(), error: e.message };
  }
  save();
}

// ---- http helpers ----
function send(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'X-Served-By': 'modern-microservice',
    'X-Api-Version': '2',
  });
  res.end(JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(e);
      }
    });
  });
}
function validate(b) {
  const errors = [];
  if (!Number.isInteger(b.customerId)) errors.push('customerId must be an integer');
  if (!Array.isArray(b.items) || b.items.length !== 1) errors.push('items must contain exactly one line item (prototype limit)');
  else {
    const it = b.items[0];
    if (typeof it.sku !== 'string' || !it.sku) errors.push('items[0].sku is required');
    if (!Number.isInteger(it.qty) || it.qty < 1) errors.push('items[0].qty must be an integer >= 1');
    if (!Number.isInteger(it.unitPriceCents) || it.unitPriceCents < 0) errors.push('items[0].unitPriceCents must be an integer >= 0');
  }
  return errors;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  if (p === '/health') return send(res, 200, { ok: true, service: 'modern-orders', lastSync });

  if (req.method === 'GET' && p === '/api/orders') {
    const data = Object.values(state.orders).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return send(res, 200, {
      data,
      meta: { schema: 'v2', count: data.length, source: 'modern-microservice', lastSync, outboxDepth: state.outbox.length },
    });
  }

  const m = p.match(/^\/api\/orders\/([\w-]+)$/);
  if (req.method === 'GET' && m) {
    const o = state.orders[m[1]];
    return o ? send(res, 200, { data: o }) : send(res, 404, { error: 'order_not_found' });
  }

  if (req.method === 'POST' && p === '/api/orders') {
    let body;
    try {
      body = await readBody(req);
    } catch {
      return send(res, 400, { error: 'invalid_json' });
    }
    const errors = validate(body);
    if (errors.length) return send(res, 422, { error: 'validation_failed', details: errors });

    const legacyId = state.nextLegacyId++;
    const order = {
      id: `ord-${legacyId}`,
      customerId: body.customerId,
      items: body.items,
      totalCents: body.items[0].qty * body.items[0].unitPriceCents,
      currency: 'USD',
      status: 'confirmed',
      createdAt: new Date().toISOString(),
      source: 'modern',
    };
    state.orders[order.id] = order;
    state.outbox.push(toLegacy(order, legacyId)); // dual-write: queued, retried until legacy accepts
    save();
    return send(res, 201, { data: order });
  }

  return send(res, 404, { error: 'not_found' });
});

server.listen(PORT, () => {
  console.log(`[modern] listening on :${PORT}, legacy at ${LEGACY_URL}, store at ${DATA_FILE}`);
  syncOnce();
  setInterval(syncOnce, SYNC_MS);
});
