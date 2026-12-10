// LEGACY MONOLITH (simulated)
// Owns users + orders in one process with one "shared database" (in-memory here).
// Responds in an old-style envelope with UPPER_CASE columns, and is deliberately slow.
const http = require('http');

const PORT = Number(process.env.PORT || 3000);
const DELAY_MS = Number(process.env.LEGACY_DELAY_MS || 250); // simulated legacy slowness

// ---- the "legacy database" ----
const users = [
  { USER_ID: 1, USER_NAME: 'jsmith', EMAIL_ADDR: 'jsmith@example.com' },
  { USER_ID: 2, USER_NAME: 'mgarcia', EMAIL_ADDR: 'mgarcia@example.com' },
  { USER_ID: 3, USER_NAME: 'lchen', EMAIL_ADDR: 'lchen@example.com' },
];

let seq = 0;
const orders = []; // { seq, origin, ORDER_ID, CUST_ID, ITEM_SKU, QTY, AMT, ORD_DATE }
function addOrder(row, origin) {
  orders.push({ seq: ++seq, origin, ...row });
}
[
  { ORDER_ID: 1001, CUST_ID: 1, ITEM_SKU: 'KB-001', QTY: 1, AMT: '49.99', ORD_DATE: '2026-11-02' },
  { ORDER_ID: 1002, CUST_ID: 2, ITEM_SKU: 'MS-014', QTY: 2, AMT: '39.98', ORD_DATE: '2026-11-05' },
  { ORDER_ID: 1003, CUST_ID: 1, ITEM_SKU: 'HD-220', QTY: 1, AMT: '89.00', ORD_DATE: '2026-11-11' },
  { ORDER_ID: 1004, CUST_ID: 3, ITEM_SKU: 'CB-007', QTY: 3, AMT: '23.97', ORD_DATE: '2026-11-19' },
].forEach((o) => addOrder(o, 'legacy'));

function send(res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'X-Served-By': 'legacy-monolith',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function legacyEnvelope(rows) {
  return { status: 'OK', served_by: 'legacy', count: rows.length, data: rows };
}

const strip = ({ seq: _s, origin: _o, ...row }) => row;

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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const path = url.pathname;

  // health check: no artificial delay
  if (path === '/health') return send(res, 200, { ok: true, service: 'legacy-monolith' });

  // ---- internal endpoints (NOT routed by the gateway) ----
  if (path === '/internal/orders/changes' && req.method === 'GET') {
    const since = Number(url.searchParams.get('since') || 0);
    // Only legacy-origin rows: rows that came from the modern service must not echo back.
    const changes = orders.filter((o) => o.seq > since && o.origin === 'legacy');
    return send(res, 200, { cursor: seq, changes: changes.map((o) => ({ seq: o.seq, ...strip(o) })) });
  }
  if (path === '/internal/orders/sync' && req.method === 'POST') {
    try {
      const row = await readBody(req);
      if (!orders.some((o) => o.ORDER_ID === row.ORDER_ID)) addOrder(row, 'modern');
      return send(res, 200, { status: 'OK' });
    } catch {
      return send(res, 400, { status: 'ERROR', message: 'bad json' });
    }
  }

  // ---- public legacy API ----
  setTimeout(() => {
    if (req.method === 'GET' && (path === '/api/users' || path === '/api/legacy/users')) {
      return send(res, 200, legacyEnvelope(users));
    }
    if (req.method === 'GET' && (path === '/api/orders' || path === '/api/legacy/orders')) {
      return send(res, 200, legacyEnvelope(orders.map(strip)));
    }
    return send(res, 404, { status: 'ERROR', message: 'not found', served_by: 'legacy' });
  }, DELAY_MS);
});

server.listen(PORT, () => console.log(`[legacy] listening on :${PORT} (delay ${DELAY_MS}ms)`));
