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

**AI tool(s) used:** Claude (Anthropic), in two separate ways:

1. **First draft for the audit.** A fresh Claude instance with no other context produced an initial architecture, roadmap and prototype from the assignment's sample prompt. This is the draft I audited below.
2. **Build assistant.** In a separate Claude conversation (working from the assignment file I provided), Claude generated the code and README skeleton for the final repository. I ran, tested, debugged and verified everything myself with Docker Desktop on Windows, and fixed the problems that came up (see "Operational issue found in testing").

### Exact prompts submitted

**Prompt 1: first draft (the one audited).** A short neutral wrapper, then the assignment's sample prompt word for word, plus one added line:

```text
Respond to the request below as a helpful expert would. Answer fully, including all code and files requested. Do not run, build or test anything. [remaining wrapper text only told it to save its answer to a file]

Act as an Enterprise Cloud Architect and Application Modernization specialist. I need to modernize a legacy on-premise monolithic web application using the Strangler Fig Pattern and containerized microservices.

The Legacy Context:

- Monolithic backend running user management, product catalog, and order processing in a single codebase with a shared database.

- High deployment risk: deploying a small fix to the catalog risks breaking order checkout.

The Assignment Deliverables:

Modernization & Migration Assessment:
   - A phased modernization roadmap (Phase 1: Ingress proxy setup, Phase 2: Domain extraction, Phase 3: Monolith decommissioning).

   - Evaluation of at least two migration tools (e.g., AWS DMS / Debezium for database sync, AWS Application Migration Service / Docker for containerization).

Working Strangler Fig Prototype (Node.js, Python, or Go via Docker Compose):
   - Service A (Legacy Monolith): Serves /api/users and /api/orders (legacy implementation with simulated legacy response format).

   - Service B (Modern Microservice): Serves modernized, optimized endpoints (e.g., /api/orders v2 or /api/inventory with faster response times and updated JSON schema).

   - Service C (API Gateway / Reverse Proxy): An Nginx, Traefik, or lightweight gateway listening on a single public port (e.g., :8080) that transparently routes legacy traffic to Service A and migrated domain paths to Service B.

Minimal Frontend or Dashboard:
   - A web dashboard or client page that issues requests to the single gateway and displays whether each response was served by the 'Legacy Monolith' or the 'Modernized Microservice', including response latency.

Provide the Docker Compose file, API gateway configuration, application source code for both services, and step-by-step setup commands.

Use Node.js and Docker Compose with Nginx.
```

**Prompt 2: build conversation.** I attached the assignment file and wrote "i need help with this assignment step by step", then answered "yes and node.js" when asked whether Docker was installed and which language to use. The rest of the conversation was troubleshooting (git on Windows/PowerShell, WSL vs. Git Bash, Docker test output, Nginx timing). The full conversation is saved.

### What the AI produced correctly (first draft)

- A phased roadmap using the Strangler Fig pattern. It listed "big-bang rewrite" as a risk and rejected it in favor of domain-by-domain routing with instant rollback.
- A single public port (`:8080`) with backends not published, and a dashboard served from the gateway's own origin (no CORS).
- Accurate tool evaluations: Debezium as log-based CDC on Kafka Connect; AWS DMS as managed full-load plus CDC replication, with AWS SCT for heterogeneous schema conversion; AWS Application Migration Service as block-level rehosting that does **not** decompose a monolith; Docker as packaging, not state migration. It recommended Debezium for per-domain extraction and DMS for rehosting or converting the database.
- A production-hardening checklist (TLS, JWT at the gateway, tracing, canary analysis, contract tests).

### Flaws I found and patched

| Checkpoint | What the AI's first draft did | My fix |
|---|---|---|
| Big-bang assumption | **None found.** The draft explicitly rejected a big-bang rewrite. | Kept the incremental design: both systems coexist, per-path cutover, `/api/legacy/*` kept as a rollback route. |
| Single ingress boundary | **None found.** One published port, same-origin dashboard. | Same approach; verified in DevTools that every request goes to `localhost:8080`. |
| Data decoupling / dual-write | The *plan* recommended database-per-service with Debezium/DMS, but the draft's *prototype* gave the modern service hard-coded seed data (a code comment said it would be "populated by Debezium/DMS" in production). There was no sync code, so the two data sets could drift apart. It also copied `customerName` into each order even though users still live in the monolith, with nothing to keep the copy current. | The modern service owns its own store (separate Docker volume). **Inbound:** a sync worker polls the legacy change feed and does idempotent upserts (a stand-in for CDC). **Outbound:** new orders are written locally first, queued in an outbox, and retried until legacy accepts them. Orders store only `customerId`, not copied user data. The modern service has no `depends_on` on legacy, so it starts and runs without it. |
| Dual-write approach | The draft says "avoid dual writes" and prefers CDC or the transactional outbox. That is sound advice, and the assignment also lists dual-writing as an acceptable approach. | Hybrid: CDC-style inbound sync, and an outbox (retried, not synchronous) for the outbound write, so a legacy outage never loses or blocks an order. |
| Tool viability | **None found.** I checked each tool description (Debezium, DMS, MGN, Docker) against its real purpose and found no invented capabilities. | The tools table in section 1 states what each tool does *and does not* do. |
| Legacy session / shared state | The draft never addresses session sharing between legacy and modern. A search for "session" finds nothing, and the prototype's auth is "None". | **Not fixed in this prototype.** Documented as a limitation. Production approach: validate JWTs at the gateway, or use a shared session store (e.g., Redis) so users stay signed in across both systems. |

### Operational issue found in testing

With `legacy_service` stopped, the gateway's first 502 took about **4 seconds**. Docker's embedded DNS was slow to answer for the missing container. Lowering `proxy_connect_timeout` did not help; adding `resolver_timeout 1s;` to the Nginx config brought the 502 down to about **1.0 second**, so the gateway fails fast instead of waiting on a dead backend.

### Known limitations of this prototype

- Legacy and modern "databases" are in-memory / a JSON file; inbound sync is a poller, not true CDC (Debezium would replace it).
- The outbox supports single-line-item orders only.
- Session sharing and authentication are not implemented (see above).
- Routing is all-or-nothing per path; there is no percentage-based canary.

---

## 4. QA Test Summary

Tested on Windows with Docker Desktop (Chrome DevTools, `curl.exe`).

| # | Check | Expected | Result |
|---|---|---|---|
| 1a | `GET /api/users` via gateway | 200, `X-Served-By: legacy-monolith` | **Pass.** 200, `X-Served-By: legacy-monolith`, legacy envelope (`"served_by":"legacy"`, `USER_ID` columns) |
| 1b | `GET /api/orders` via gateway | 200, `X-Served-By: modern-microservice`, `X-Api-Version: 2` | **Pass.** 200, `modern-microservice`, `X-Api-Version: 2`, v2 JSON (`totalCents`, `items[]`, `meta.schema: "v2"`) |
| 2a | Stop `legacy_service`, call `/api/orders` | 200, no degradation | **Pass.** 200 from the modern service with all orders still served (~8 ms) |
| 2b | Stop `legacy_service`, call `/api/users` | Fast clean 502 (no hang) | **Pass.** `502 Bad Gateway` with `{"error":"bad_gateway",...,"served_by":"gateway"}` in ~1.0 s (after the `resolver_timeout` fix above) |
| 3 | Dashboard at desktop and mobile width | Renders cleanly; legacy/modern badges distinct | **Pass.** Orange "Legacy Monolith", green "Modernized Microservice" and red "Gateway 502" badges; mobile emulation fits without sideways scrolling |
| 4a | DevTools Network | All requests to `localhost:8080` only | **Pass.** Every request, including `users`, `orders` and the rollback path, goes to `localhost:8080` |
| 4b | DevTools Console | No uncaught JS exceptions | **Pass.** No uncaught exceptions. With legacy stopped, the console shows `GET ... 502 (Bad Gateway)` lines; these are the browser's network log, not JavaScript errors, and the dashboard shows them as red rows |
| 5 | Recovery after `docker start legacy_service` | Legacy routes return to 200 | **Pass.** Legacy routes returned to 200; orders created during the outage were written back to legacy by the outbox |

Note for 4b: when a request returns 502, Chrome prints a "Failed to load resource" network line in the console. That is a network log, not a JavaScript exception, and the dashboard handles it without throwing.

`scripts/qa.sh` automates the routing and fault-isolation checks. It needs a bash shell that can reach Docker (Git Bash, or WSL with Docker integration on). Run from plain WSL without Docker access, the two checks that stop the container fail because the container never stops; I verified those two checks by hand with the commands in section 2.