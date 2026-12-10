# Week 11: Strangler Fig Modernization Prototype

A local Docker Compose topology that incrementally replaces a legacy monolith with a modern microservice behind a single API gateway. Clients only ever talk to `http://localhost:8080`.

- **Live Demo URL:** N/A - Local Docker Compose Strangler Topology
- **Video:** `<paste unlisted YouTube link>`

---

## 1. Application Context & Migration Plan

**Legacy system (simulated):** an on-premise retail monolith that handles users and orders in one codebase over one shared database. Deploying a small catalog or order fix risks breaking checkout, so releases are rare and risky.

**Goal:** peel off the *orders* domain first, keep *users* on the monolith, and never take the system down.

### Architecture

```mermaid
flowchart LR
    C[Client / Dashboard] -->|single origin :8080| G[Nginx API Gateway]
    G -->|/api/users<br>/api/legacy/*| L[Legacy Monolith<br>:3000]
    G -->|/api/orders| M[Modern Orders Service<br>:3100]
    L --- LDB[(Legacy DB)]
    M --- MDB[(Modern orders store)]
    M -. "inbound sync (CDC stand-in):<br>polls legacy change feed" .-> L
    M -. "outbound dual-write via outbox<br>(retried until legacy accepts)" .-> L
```

| Path (public, via :8080) | Owner | Notes |
|---|---|---|
| `GET /api/users` | Legacy monolith | Not migrated yet |
| `GET /api/orders`, `POST /api/orders` | Modern microservice | Migrated; v2 JSON schema, validation |
| `GET /api/legacy/orders` | Legacy monolith | Rollback / comparison path |
| `/internal/*` | nobody | Blocked at the gateway (404) |

### Phased roadmap (Assessment -> Strangler Proxy -> Component Extraction -> Cutover)

| Phase | What happens | Exit criteria |
|---|---|---|
| 0. Assessment | Map domains (users, catalog, orders), their data ownership and call patterns. Pick the first slice: orders (clear boundary, high change rate). Containerize the monolith as-is (Docker) so it can run beside new services. | Domain map agreed; monolith runs in a container unchanged |
| 1. Strangler proxy | Put the gateway in front of the monolith. 100% of traffic still goes to legacy. No client change. | Gateway live, latency and error rates match the pre-gateway baseline |
| 2. Component extraction | Build the orders service with its own datastore. Backfill history, then keep both sides in sync (CDC inbound, dual-write/outbox outbound). Shadow or canary a small % of traffic. | Data parity checks pass; canary error rate acceptable |
| 3. Cutover | Flip the `/api/orders` route to the modern service. Keep `/api/legacy/orders` as an instant rollback path. | Stable for an agreed window |
| 4. Decommission | Repeat for users. When no route points at the monolith, stop syncing and retire it. | No traffic to legacy for N weeks |

### Migration & modernization tools evaluated

| Tool | What it actually does | Where it fits here | What it does *not* do |
|---|---|---|---|
| **Docker / Compose** | Packages an app and its runtime into a container | Phase 0: run the monolith unchanged beside new services | Does not split a monolith into services |
| **Nginx (or Envoy / Kong / Traefik)** | Reverse proxy / gateway; routes by path | Phase 1+: the strangler facade. Used here | Does not move data or code. Nginx OSS needs a reload to change routes; Envoy/Kong can update dynamically |
| **Debezium** | Log-based change data capture (reads DB transaction logs, e.g. MySQL binlog / Postgres WAL) and streams row changes, typically through Kafka Connect | Production replacement for my polling feed: keeps the orders DB in sync with legacy | Does not extract business logic or redesign schemas; needs Kafka infrastructure |
| **AWS DMS** | Managed full-load plus ongoing replication between databases | Alternative to Debezium for backfill + CDC | Moves data, not application code; schema conversion is a separate tool (AWS SCT) and stored procedures/triggers are not migrated automatically |
| **AWS Application Migration Service** | Block-level "lift and shift" replication of servers to EC2 | Optional Phase 0 if the monolith must first leave the data center | Rehosts as-is. It does not refactor or decompose anything |
| **Flyway / Liquibase** | Version-controlled schema migrations | Manage the modern service's own database schema | Not a data-sync tool |

### What is real vs. simulated in this prototype

- The legacy "database" is in-process memory, and the modern "database" is a JSON file on a Docker volume. In production these would be real databases, with Debezium or DMS doing the sync.
- Inbound sync is a poller against a change feed (`/internal/orders/changes`), standing in for CDC.
- Outbound dual-write uses an **outbox**: a new order is stored locally first, queued, and retried until legacy accepts it, so a legacy outage never loses or blocks an order.
- Legacy is in memory, so restarting it resets its data to the seed. A real database would persist.

---

## 2. Setup & Execution Guide

Requires Docker Desktop (Compose v2).

```bash
# 1. Launch gateway + legacy + modern
docker compose up --build -d

# 2. Open the dashboard
#    http://localhost:8080

# 3. Test through the single gateway port
curl -i http://localhost:8080/api/users          # X-Served-By: legacy-monolith
curl -i http://localhost:8080/api/orders         # X-Served-By: modern-microservice, X-Api-Version: 2
curl -i http://localhost:8080/api/legacy/orders  # legacy, old format (rollback path)

# Create an order through the gateway (goes to the modern service)
curl -i -X POST http://localhost:8080/api/orders \
  -H 'Content-Type: application/json' \
  -d '{"customerId":2,"items":[{"sku":"DEMO-1","qty":2,"unitPriceCents":500}]}'

# 4. Fault isolation test
docker stop legacy_service
curl -i http://localhost:8080/api/orders         # still 200 from modern
curl -i http://localhost:8080/api/users          # 502 Bad Gateway, returns in ~1s, no hang
docker start legacy_service                      # recovery

# 5. Automated QA run (does steps 3-4 and checks results)
./scripts/qa.sh

# Tear down
docker compose down -v
```

---

## 3. AI Disclosure & Prompt Appendix

**AI tool(s) used:** `<TODO: e.g. Claude (Sonnet 5.5)>`

### Exact prompts submitted

> `<TODO: paste your exact prompts here, word for word, in order. Include follow-ups.>`

### What the AI produced correctly

> `<TODO: write from what you actually observed.>`

### Flaws I found and patched

Fill this from your real audit. Use the four assignment checkpoints as headings and record what you actually found in the AI's *first* draft:

| Checkpoint | Did the AI's draft get it wrong? (what exactly) | My fix |
|---|---|---|
| Big-bang assumption | `<TODO>` | Incremental strangler: both systems coexist, per-path cutover, rollback route kept |
| Single ingress boundary | `<TODO>` | Everything via gateway `:8080`; dashboard served from the same origin (no CORS) |
| Data decoupling / dual-write | `<TODO>` | Modern service has its own store; inbound sync + outbound outbox; no `depends_on` legacy |
| Tool viability | `<TODO>` | Tools table above states what each tool does and does not do |

---

## 4. QA Test Summary

| # | Check | Expected | Result |
|---|---|---|---|
| 1a | `GET /api/users` via gateway | 200, `X-Served-By: legacy-monolith` | `<TODO>` |
| 1b | `GET /api/orders` via gateway | 200, `X-Served-By: modern-microservice`, `X-Api-Version: 2` | `<TODO>` |
| 2a | Stop `legacy_service`, call `/api/orders` | 200, no degradation | `<TODO>` |
| 2b | Stop `legacy_service`, call `/api/users` | Fast clean 502 (no hang) | `<TODO>` |
| 3 | Dashboard at 1920x1080 and mobile width | Renders cleanly; legacy/modern badges distinct | `<TODO>` |
| 4a | DevTools Network | All requests to `localhost:8080` only | `<TODO>` |
| 4b | DevTools Console | No uncaught JS exceptions | `<TODO>` |

Note for 4b: when a request returns 502, Chrome prints a "Failed to load resource" network line in the console. That is a network log, not a JavaScript exception, and the dashboard handles it without throwing.

Automated run: `./scripts/qa.sh` (paste its output here as evidence).