# Strangler Fig Modernization: Assessment and Working Prototype

Role: Enterprise Cloud Architect / Application Modernization
Stack: Node.js 20, Docker Compose, Nginx

---

## Part 1. Modernization and Migration Assessment

### 1.1 Problem Statement

| Symptom | Root cause | Modernization response |
|---|---|---|
| A catalog hotfix can break checkout | One deployable artifact, one process, one release train | Split into independently deployable services, one per bounded context |
| Schema changes ripple across domains | One shared database, with cross-domain joins and foreign keys | Database per service, synchronized by CDC during transition |
| Slow, uniform performance | Everything scales together; legacy response shaping | Scale and optimize each domain on its own |
| Big-bang rewrite is too risky | All-or-nothing cutover | Strangler Fig: route traffic domain by domain, with instant rollback |

The strangler fig principle is that the new system grows around the old one. A facade (the gateway) sits in front of both. Each domain's traffic is moved over one path at a time. The monolith shrinks until it can be switched off. At every step, rollback is a one-line routing change.

### 1.2 Target Architecture

```
                      +-----------------------------+
   Clients  --------> |  Gateway (Nginx) :8080      |
 (web, mobile, B2B)   |  single public entry point  |
                      +--------------+--------------+
                                     |  path-based routing + canary header
              +----------------------+----------------------+
              |                                             |
   +----------v-----------+                     +-----------v-----------+
   |  Legacy Monolith     |                     | Modernized services   |
   |  /api/users          |                     |  /api/v2/orders       |
   |  /api/orders (v1)    |                     |  /api/inventory       |
   |  catch-all /api/*    |                     |  (later: users, ...)  |
   +----------+-----------+                     +-----------+-----------+
              |                                             |
      +-------v--------+      CDC (Debezium / DMS)    +-----v----------+
      | Shared legacy  | ---------------------------> | Service-owned  |
      | database       | <--- reverse sync (optional) | data store     |
      +----------------+                              +----------------+
```

### 1.3 Phased Roadmap

#### Phase 0. Discovery and Safety Net (Weeks 0-3, prerequisite)

- Build a domain map. Identify bounded contexts: Users/Identity, Catalog/Inventory, Orders/Checkout. Use call-graph analysis, DB table ownership, and change-frequency heat maps from git history.
- Capture a baseline: p50/p95/p99 latency per endpoint, error rates, deploy frequency, change-failure rate. These become your success metrics.
- Write characterization tests (golden-master or contract tests) against the monolith's current responses. These are the safety net for every later cutover.
- Stand up CI/CD, a container registry, centralized logging, and distributed tracing (propagate `X-Request-Id` end to end).

#### Phase 1. Ingress Proxy Setup (Weeks 3-6)

Goal: put a transparent facade in front of the monolith with zero behavior change.

| Step | Activity | Exit criterion |
|---|---|---|
| 1.1 | Containerize the monolith as-is (Docker image, 12-factor config, health endpoint) | Image runs in staging and passes characterization tests |
| 1.2 | Deploy Nginx (or Envoy/Traefik/ALB) as the single public entry point; default rule `/ -> monolith` | 100% of traffic flows through the gateway, and p95 latency overhead is under 5 ms |
| 1.3 | Move TLS termination, request IDs, access logs, rate limits, and CORS to the gateway | Gateway logs show per-route traffic |
| 1.4 | Repoint DNS or the load balancer to the gateway (weighted DNS cutover, 5% then 50% then 100%) | No client-visible change; monolith direct access closed |
| 1.5 | Add a routing-rule repository with a review process, so routing changes are code-reviewed and reversible | Routing changes ship via CI |

Rollback: point DNS back at the monolith (minutes).

#### Phase 2. Domain Extraction (Weeks 6-30, iterative; about 4-8 weeks per domain)

Extraction order is by lowest coupling and highest business value first. In this case: Inventory/Catalog read paths, then Orders read, then Orders write/checkout, then Users/Identity last because it is the most coupled.

Repeat this loop per domain:

1. **Define the contract.** Write an OpenAPI spec for the new API (for example `/api/v2/orders`), plus an anti-corruption layer (ACL) mapping legacy to modern schema.
2. **Build the service.** Own its data store, health endpoints, metrics, and structured logs. Containerize it.
3. **Sync data.** Use CDC from the legacy DB into the service's store (see tool evaluation). Backfill, then stream. Avoid dual writes from application code. If you must write from both sides, use the outbox pattern.
4. **Shadow traffic.** The gateway mirrors production requests to the new service (`mirror` directive). Compare responses offline, and do not return the mirrored response to clients.
5. **Canary.** Route internal users first (header or cookie), then 1%, 10%, 50%, 100% via weighted split. Watch error rate and latency SLOs, with automatic rollback on breach.
6. **Cut over writes.** Flip data ownership: the new service becomes the system of record, and CDC direction is reversed or turned off. Legacy tables become read-only.
7. **Retire legacy code.** Delete the old module (or feature-flag it off), and drop the unused tables after a quarantine period (for example 30 days).

Exit criterion per domain: the legacy route has had zero traffic for 2 weeks, and the legacy code is removed.

Risk controls: contract tests in CI, per-route SLO dashboards, kill-switch routing flag, data reconciliation jobs (row counts and checksums between legacy DB and service store), and a freeze on new features in the extracted legacy module.

#### Phase 3. Monolith Decommissioning (Weeks 30-40)

| Step | Activity | Exit criterion |
|---|---|---|
| 3.1 | Confirm all routes terminate at services (gateway catch-all returns 404 or 410 rather than the monolith) | Gateway access logs show 0 requests to the monolith for 30 days |
| 3.2 | Final data reconciliation and archive of the legacy database (snapshot to cold storage, with retention for compliance) | Signed-off reconciliation report |
| 3.3 | Remove CDC pipelines, replication slots, and legacy DB credentials | No remaining connections to the legacy DB |
| 3.4 | Shut down the monolith in stages: scale to 0, wait a defined period, then delete | No incidents during the wait period |
| 3.5 | Decommission on-premise hardware and licenses, update the CMDB, DR runbooks, and cost reporting | Hardware reclaimed |
| 3.6 | Retrospective; convert the gateway into the long-term API gateway (auth, quotas, versioning) | Documented operating model |

Rollback: until step 3.4 completes, the monolith can be re-attached with one routing change.

#### Success Metrics

| Metric | Baseline (measure in Phase 0) | Target |
|---|---|---|
| Deployment frequency | Monthly | Per-service, daily |
| Change-failure rate | Measured | Under 15% |
| Catalog hotfix blast radius on checkout | 100% coupled | 0% (independent deploys) |
| p95 latency, extracted endpoints | Measured | At least 50% lower |
| Mean time to restore | Measured | Under 1 hour |

### 1.4 Migration Tool Evaluation

#### A. Database Synchronization

**Debezium (open source, log-based CDC on Kafka Connect)**

- Pros: Works on-premise and in any cloud. Reads the DB transaction log (low overhead, no schema triggers). Streams ordered change events to Kafka, so multiple consumers (the new service, search index, analytics) can all subscribe. Supports an outbox event router. Supports MySQL, PostgreSQL, SQL Server, Oracle, and MongoDB. Rich transformations (SMTs). No per-hour fee.
- Cons: You operate Kafka and Connect (or use a managed offering such as MSK or Confluent). Needs DB-level configuration (binlog or `wal_level=logical`, replication privileges). Schema evolution needs discipline (Schema Registry). Initial snapshot of large tables needs tuning.
- Best for: Multi-consumer, event-driven target architecture, and hybrid or on-premise sources.

**AWS Database Migration Service (DMS)**

- Pros: Managed service with full load plus ongoing CDC. Supports heterogeneous migrations (for example Oracle to PostgreSQL) with AWS Schema Conversion Tool. Built-in validation, CloudWatch metrics, and little infrastructure to run. Fast time to value for "lift the data to AWS".
- Cons: AWS-centric. Point-to-point replication, not an event backbone, so fan-out to many consumers needs extra services (for example Kinesis or MSK targets). Limited transformation capability. LOB handling and DDL propagation have caveats. Replication instance cost and sizing must be managed. Less suited to domain-level event semantics.
- Best for: Moving the data store itself to AWS, and heterogeneous engine conversion.

| Criterion | Debezium | AWS DMS |
|---|---|---|
| Hosting model | Self-managed or managed Kafka | Fully managed |
| Source flexibility | Very high | High (AWS-supported engines) |
| Event fan-out | Native (Kafka topics) | Limited |
| Transformation | SMTs, stream processing | Basic mapping rules |
| Schema conversion | None | AWS SCT |
| Operational burden | Higher | Lower |
| Cost | Infra and staff time | Instance hours |
| Fit for per-domain extraction | Excellent | Good |

**Recommendation:** Use Debezium (with the outbox pattern for service-owned events) for domain-by-domain extraction, because the goal is multiple independent data owners and event streams. Use AWS DMS as a one-time tool if and when the legacy database itself must be rehosted or converted to a managed engine (for example Oracle to Aurora PostgreSQL).

#### B. Compute and Containerization

**Docker (plus Compose for local, ECS/EKS/Kubernetes for production)**

- Pros: Portable, reproducible builds. Per-service images enable independent deploys and scaling. Huge ecosystem. Works on-premise and in cloud. Ideal for the new services and for the containerized monolith as a gateway-fronted workload.
- Cons: Requires code to be 12-factor friendly (config, logging, statelessness). Does not by itself migrate state or servers. Orchestration adds its own learning curve.

**AWS Application Migration Service (MGN)**

- Pros: Block-level continuous replication of servers (physical, virtual, or other-cloud) into AWS. Rehost ("lift-and-shift") with minimal downtime and no code changes. Test and cutover launch waves. Useful when the monolith is hard to containerize (legacy OS, undocumented dependencies, licensed software).
- Cons: Does not decompose the monolith. You migrate the same architecture, so deployment coupling remains. AWS-only target. It is a migration tool, not a modernization tool.

| Criterion | Docker | AWS MGN |
|---|---|---|
| Purpose | Package and run services | Rehost whole servers |
| Fixes deploy coupling | Yes (with decomposition) | No |
| Code changes needed | Some (12-factor) | None |
| Speed to first value | Medium | Fast |
| Portability | High | AWS only |
| Fit in this roadmap | Phases 1-3 | Optional pre-step for the monolith host |

**Recommendation:** Containerize with Docker for all new services and for the monolith where feasible. Use MGN only as a tactical rehost of the monolith's host if it cannot be containerized quickly. Phase 1 can then proceed with the gateway sitting in front of the rehosted instance.

#### C. Routing Layer (for completeness)

| Option | Strength | Consideration |
|---|---|---|
| **Nginx** (used in the prototype) | Ubiquitous, tiny footprint, simple `location` routing, `map` and `split_clients` for canaries, `mirror` for shadowing | Config reload for changes, with no dynamic discovery in OSS |
| Traefik | Dynamic config from Docker/K8s labels | Less granular traffic shaping in some cases |
| Envoy / Istio | Rich traffic shifting, retries, observability | Heavier operationally |
| AWS ALB / API Gateway | Managed, with weighted target groups | AWS-only, and per-request cost on API Gateway |

### 1.5 Key Design Decisions and Risks

1. **No shared database after extraction.** A service that reads another domain's tables recreates the monolith. Use APIs or events.
2. **Avoid dual writes.** Use CDC or the transactional outbox for consistency, with reconciliation jobs as a safety net.
3. **Version APIs.** Keep `/api/orders` (v1) stable for existing clients while `/api/v2/orders` is introduced. Use an ACL to translate.
4. **Distributed transactions.** Checkout spanning inventory and orders needs a saga (orchestrated or choreographed) with compensations.
5. **Observability first.** Correlation IDs from the gateway, RED metrics per route, and a dashboard that shows legacy vs modern traffic share (the prototype dashboard demonstrates the concept).
6. **Team topology.** Assign each extracted service a clear owner, with its own on-call and pipeline.

---

## Part 2. Working Prototype

### 2.1 What It Demonstrates

| Public path (via gateway `:8080`) | Routed to | Notes |
|---|---|---|
| `/api/users` | Legacy Monolith | Legacy response format (uppercase keys, string dates, `RESULT_SET`) |
| `/api/orders` | Legacy Monolith by default | **Canary:** with header `X-Route-Orders: modern`, routed to the modern service instead (the strangler cutover in action) |
| `/api/v2/orders` | Modern Microservice | camelCase, ISO-8601 dates, money object, pagination metadata |
| `/api/inventory` | Modern Microservice | New domain with a modern schema |
| any other `/api/*` | Legacy Monolith | Strangler default: unmigrated paths fall through to legacy |
| `/` | Dashboard (static, served by the gateway) | Shows which backend served each response, plus latency |

Every response carries an `X-Served-By` header (`legacy-monolith` or `modernized-microservice`). The dashboard reads it. The legacy service simulates a slow legacy stack (250-500 ms). The modern service responds in single-digit to low double-digit milliseconds.

### 2.2 Project Structure

```
strangler-fig/
├── docker-compose.yml
├── gateway/
│   └── nginx.conf
├── legacy-monolith/
│   ├── Dockerfile
│   ├── package.json
│   └── server.js
├── modern-service/
│   ├── Dockerfile
│   ├── package.json
│   └── server.js
└── dashboard/
    └── index.html
```

### 2.3 Step-by-Step Setup

Prerequisites: Docker Engine 24+ and the Docker Compose v2 plugin. Node.js is not required on the host.

```bash
# 1. Create the project skeleton
mkdir -p strangler-fig/{gateway,legacy-monolith,modern-service,dashboard}
cd strangler-fig

# 2. Create each file below (docker-compose.yml, gateway/nginx.conf,
#    legacy-monolith/*, modern-service/*, dashboard/index.html)
#    by copying the contents from sections 2.4 - 2.8.

# 3. Build and start everything
docker compose up --build -d

# 4. Confirm all three containers are healthy
docker compose ps

# 5. Open the dashboard
#    http://localhost:8080/

# 6. Smoke-test with curl (see section 2.9)
curl -i http://localhost:8080/api/users

# 7. Follow the gateway log to see routing decisions
docker compose logs -f gateway

# 8. Tear down when finished
docker compose down
```

### 2.4 `docker-compose.yml`

```yaml
# Strangler Fig prototype: one public port (8080), two private backends.
services:
  gateway:
    image: nginx:1.27-alpine
    container_name: strangler-gateway
    ports:
      - "8080:80"            # the ONLY published port
    volumes:
      - ./gateway/nginx.conf:/etc/nginx/nginx.conf:ro
      - ./dashboard:/usr/share/nginx/html:ro
    depends_on:
      legacy-monolith:
        condition: service_healthy
      modern-service:
        condition: service_healthy
    restart: unless-stopped

  legacy-monolith:            # Service A
    build: ./legacy-monolith
    container_name: legacy-monolith
    expose:
      - "3000"                # reachable on the compose network only
    environment:
      - PORT=3000
      - LEGACY_MIN_DELAY_MS=250
      - LEGACY_MAX_DELAY_MS=500
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://127.0.0.1:3000/health"]
      interval: 5s
      timeout: 3s
      retries: 10
    restart: unless-stopped

  modern-service:             # Service B
    build: ./modern-service
    container_name: modern-service
    expose:
      - "3000"
    environment:
      - PORT=3000
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://127.0.0.1:3000/health"]
      interval: 5s
      timeout: 3s
      retries: 10
    restart: unless-stopped
```

### 2.5 `gateway/nginx.conf` (Service C)

```nginx
worker_processes auto;

events {
    worker_connections 1024;
}

http {
    include       /etc/nginx/mime.types;
    default_type  application/octet-stream;

    # ---- Logging: shows which backend handled each request -------------
    log_format strangler '$remote_addr [$time_local] "$request" $status '
                         'rt=$request_time route=$route_rule '
                         'served_by=$upstream_http_x_served_by req_id=$request_id';
    access_log /dev/stdout strangler;
    error_log  /dev/stderr warn;

    # ---- Upstreams -----------------------------------------------------
    upstream legacy_monolith {
        server legacy-monolith:3000;
        keepalive 16;
    }

    upstream modern_service {
        server modern-service:3000;
        keepalive 16;
    }

    # ---- Canary / cutover switch for /api/orders ------------------------
    # Default: legacy. A client (or QA, or a feature flag) sending
    #   X-Route-Orders: modern
    # is sent to the modern service. This is the strangler "cutover knob".
    #
    # To CUT OVER ALL TRAFFIC for /api/orders, change the default below to
    # modern_service and run:  docker compose exec gateway nginx -s reload
    # To ROLL BACK, change it back and reload.
    map $http_x_route_orders $orders_upstream {
        default  legacy_monolith;
        "modern" modern_service;
    }

    # Optional percentage-based canary (uncomment and use $orders_upstream_pct
    # in the /api/orders location instead of $orders_upstream):
    #
    # split_clients "${remote_addr}${http_user_agent}" $orders_upstream_pct {
    #     10%  modern_service;
    #     *    legacy_monolith;
    # }

    server {
        listen 80;
        server_name _;

        # Shared proxy behavior (inherited by every location below)
        proxy_http_version 1.1;
        proxy_set_header Connection        "";
        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Request-Id      $request_id;
        proxy_connect_timeout 2s;
        proxy_read_timeout    10s;

        # Variable populated per location for logging / response header
        set $route_rule "none";

        # ---- Dashboard (static) -----------------------------------------
        location = / {
            root /usr/share/nginx/html;
            index index.html;
            add_header Cache-Control "no-store" always;
        }

        location = /index.html {
            root /usr/share/nginx/html;
            add_header Cache-Control "no-store" always;
        }

        # ---- Gateway health ---------------------------------------------
        location = /gateway-health {
            access_log off;
            default_type text/plain;
            return 200 "ok\n";
        }

        # ---- MIGRATED DOMAINS -> Modern microservice ---------------------
        # Exact/prefix matches for paths that have been strangled out.
        location ^~ /api/v2/orders {
            set $route_rule "migrated:/api/v2/orders->modern";
            add_header X-Gateway    "strangler-nginx" always;
            add_header X-Route-Rule $route_rule       always;
            add_header X-Request-Id $request_id       always;
            proxy_pass http://modern_service;
        }

        location ^~ /api/inventory {
            set $route_rule "migrated:/api/inventory->modern";
            add_header X-Gateway    "strangler-nginx" always;
            add_header X-Route-Rule $route_rule       always;
            add_header X-Request-Id $request_id       always;
            proxy_pass http://modern_service;
        }

        # ---- CANARY DOMAIN: /api/orders (v1 contract) --------------------
        # Legacy by default; modern when X-Route-Orders: modern is present.
        location ^~ /api/orders {
            set $route_rule "canary:/api/orders->by-header";
            add_header X-Gateway    "strangler-nginx" always;
            add_header X-Route-Rule $route_rule       always;
            add_header X-Request-Id $request_id       always;
            proxy_pass http://$orders_upstream;
        }

        # ---- LEGACY DOMAINS -> Monolith ---------------------------------
        location ^~ /api/users {
            set $route_rule "legacy:/api/users->monolith";
            add_header X-Gateway    "strangler-nginx" always;
            add_header X-Route-Rule $route_rule       always;
            add_header X-Request-Id $request_id       always;
            proxy_pass http://legacy_monolith;
        }

        # ---- STRANGLER DEFAULT: everything else under /api -> Monolith ----
        location /api/ {
            set $route_rule "default:/api/*->monolith";
            add_header X-Gateway    "strangler-nginx" always;
            add_header X-Route-Rule $route_rule       always;
            add_header X-Request-Id $request_id       always;
            proxy_pass http://legacy_monolith;
        }

        # Anything outside /api and the dashboard
        location / {
            return 404;
        }
    }
}
```

Notes on the config:

- `proxy_pass http://$orders_upstream;` works without a `resolver` because the variable resolves to a named `upstream` block, which is resolved at startup.
- `add_header` in a `location` replaces inherited `add_header` directives, so each location repeats them.
- `^~` makes the prefix match win over any regex locations, which keeps routing predictable.

### 2.6 Service A: Legacy Monolith

**`legacy-monolith/package.json`**

```json
{
  "name": "legacy-monolith",
  "version": "1.0.0",
  "description": "Simulated legacy monolith: users + orders (+ product data) in one codebase over one shared database",
  "main": "server.js",
  "scripts": {
    "start": "node server.js"
  },
  "license": "UNLICENSED",
  "private": true
}
```

**`legacy-monolith/Dockerfile`**

```dockerfile
FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json ./
COPY server.js ./
USER node
EXPOSE 3000
CMD ["node", "server.js"]
```

**`legacy-monolith/server.js`**

```javascript
'use strict';

/**
 * SERVICE A: LEGACY MONOLITH (simulation)
 *
 * Characteristics deliberately modeled on a typical legacy system:
 *  - One codebase handling users, orders and products
 *  - One shared "database" object that every module reads and writes
 *  - Slow responses (simulated query + rendering overhead)
 *  - Legacy wire format: UPPER_SNAKE keys, string-typed numbers,
 *    YYYYMMDD dates, status codes as single letters, a wrapper envelope
 */

const http = require('http');
const { URL } = require('url');

const PORT = parseInt(process.env.PORT || '3000', 10);
const MIN_DELAY = parseInt(process.env.LEGACY_MIN_DELAY_MS || '250', 10);
const MAX_DELAY = parseInt(process.env.LEGACY_MAX_DELAY_MS || '500', 10);

// ---------------------------------------------------------------------------
// The single shared database (all domains in one place, tightly coupled)
// ---------------------------------------------------------------------------
const SHARED_DB = {
  USERS: [
    { USR_ID: '0001', USR_NM: 'Ada Lovelace',   USR_EML: 'ada@example.com',   CRT_DT: '20190314', ACT_FLG: 'Y' },
    { USR_ID: '0002', USR_NM: 'Grace Hopper',   USR_EML: 'grace@example.com', CRT_DT: '20200102', ACT_FLG: 'Y' },
    { USR_ID: '0003', USR_NM: 'Alan Turing',    USR_EML: 'alan@example.com',  CRT_DT: '20210720', ACT_FLG: 'N' },
    { USR_ID: '0004', USR_NM: 'Edsger Dijkstra', USR_EML: 'edsger@example.com', CRT_DT: '20220511', ACT_FLG: 'Y' }
  ],
  PRODUCTS: [
    { PRD_ID: 'P100', PRD_NM: 'Mechanical Keyboard', PRD_PRC: '89.99' },
    { PRD_ID: 'P200', PRD_NM: 'USB-C Dock',          PRD_PRC: '129.50' },
    { PRD_ID: 'P300', PRD_NM: '27in Monitor',        PRD_PRC: '249.00' }
  ],
  ORDERS: [
    { ORD_ID: '5001', USR_ID: '0001', ORD_STS: 'S', ORD_TOT: '179.98', ORD_DT: '20240105', LINES: [{ PRD_ID: 'P100', QTY: '2' }] },
    { ORD_ID: '5002', USR_ID: '0002', ORD_STS: 'P', ORD_TOT: '129.50', ORD_DT: '20240118', LINES: [{ PRD_ID: 'P200', QTY: '1' }] },
    { ORD_ID: '5003', USR_ID: '0001', ORD_STS: 'C', ORD_TOT: '249.00', ORD_DT: '20240202', LINES: [{ PRD_ID: 'P300', QTY: '1' }] },
    { ORD_ID: '5004', USR_ID: '0004', ORD_STS: 'S', ORD_TOT: '219.49', ORD_DT: '20240219', LINES: [{ PRD_ID: 'P100', QTY: '1' }, { PRD_ID: 'P200', QTY: '1' }] }
  ]
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const randomDelay = () => MIN_DELAY + Math.floor(Math.random() * Math.max(1, MAX_DELAY - MIN_DELAY));

function legacyEnvelope(resultSet, extra = {}) {
  return {
    STATUS: 'OK',
    RETURN_CODE: '0000',
    SYS_ID: 'LEGACY-MONOLITH-01',
    RESULT_COUNT: String(resultSet.length),
    RESULT_SET: resultSet,
    ...extra
  };
}

function legacyError(code, message) {
  return { STATUS: 'ERR', RETURN_CODE: code, ERR_MSG: message, RESULT_COUNT: '0', RESULT_SET: [] };
}

function send(res, statusCode, body, startedAt) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'X-Served-By': 'legacy-monolith',
    'X-Service-Time-Ms': String(Date.now() - startedAt),
    'X-Api-Version': 'v1-legacy',
    'Cache-Control': 'no-store'
  });
  res.end(payload);
}

// ---------------------------------------------------------------------------
// Domain handlers (all in one codebase, all touching SHARED_DB)
// ---------------------------------------------------------------------------
function listUsers() {
  return legacyEnvelope(SHARED_DB.USERS);
}

function getUser(id) {
  const user = SHARED_DB.USERS.find((u) => u.USR_ID === id);
  return user ? legacyEnvelope([user]) : null;
}

function listOrders() {
  // Legacy "join": orders enriched with user name and product names,
  // reaching directly into other domains' tables.
  const rows = SHARED_DB.ORDERS.map((o) => {
    const user = SHARED_DB.USERS.find((u) => u.USR_ID === o.USR_ID);
    return {
      ORD_ID: o.ORD_ID,
      USR_ID: o.USR_ID,
      USR_NM: user ? user.USR_NM : 'UNKNOWN',
      ORD_STS: o.ORD_STS, // S=shipped, P=pending, C=cancelled
      ORD_TOT: o.ORD_TOT, // string money
      ORD_DT: o.ORD_DT,   // YYYYMMDD
      LINE_CNT: String(o.LINES.length)
    };
  });
  return legacyEnvelope(rows);
}

function getOrder(id) {
  const o = SHARED_DB.ORDERS.find((x) => x.ORD_ID === id);
  if (!o) return null;
  const lines = o.LINES.map((l) => {
    const p = SHARED_DB.PRODUCTS.find((pp) => pp.PRD_ID === l.PRD_ID);
    return { PRD_ID: l.PRD_ID, PRD_NM: p ? p.PRD_NM : 'UNKNOWN', QTY: l.QTY, UNIT_PRC: p ? p.PRD_PRC : '0.00' };
  });
  return legacyEnvelope([{ ...o, LINES: lines }]);
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const startedAt = Date.now();
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname.replace(/\/+$/, '') || '/';

  // Health check responds instantly (not part of the simulated slowness)
  if (path === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('ok');
  }

  if (req.method !== 'GET') {
    return send(res, 405, legacyError('0405', 'METHOD NOT ALLOWED'), startedAt);
  }

  // Simulated legacy latency (slow queries, heavy rendering, no caching)
  await sleep(randomDelay());

  const reqId = req.headers['x-request-id'] || '-';
  console.log(`[legacy] ${req.method} ${req.url} req_id=${reqId}`);

  let m;
  if (path === '/api/users') {
    return send(res, 200, listUsers(), startedAt);
  }
  if ((m = path.match(/^\/api\/users\/([^/]+)$/))) {
    const body = getUser(m[1]);
    return body ? send(res, 200, body, startedAt) : send(res, 404, legacyError('0404', 'USER NOT FOUND'), startedAt);
  }
  if (path === '/api/orders') {
    return send(res, 200, listOrders(), startedAt);
  }
  if ((m = path.match(/^\/api\/orders\/([^/]+)$/))) {
    const body = getOrder(m[1]);
    return body ? send(res, 200, body, startedAt) : send(res, 404, legacyError('0404', 'ORDER NOT FOUND'), startedAt);
  }

  return send(res, 404, legacyError('0404', 'RESOURCE NOT FOUND'), startedAt);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[legacy] monolith listening on :${PORT} (delay ${MIN_DELAY}-${MAX_DELAY} ms)`);
});

// Graceful shutdown so `docker compose down` is fast
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => server.close(() => process.exit(0)));
}
```

### 2.7 Service B: Modern Microservice

**`modern-service/package.json`**

```json
{
  "name": "modern-service",
  "version": "2.0.0",
  "description": "Modernized orders (v2) and inventory microservice owning its own data store",
  "main": "server.js",
  "scripts": {
    "start": "node server.js"
  },
  "license": "UNLICENSED",
  "private": true
}
```

**`modern-service/Dockerfile`**

```dockerfile
FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json ./
COPY server.js ./
USER node
EXPOSE 3000
CMD ["node", "server.js"]
```

**`modern-service/server.js`**

```javascript
'use strict';

/**
 * SERVICE B: MODERNIZED MICROSERVICE
 *
 * Owns its own data store (here an in-memory repository standing in for the
 * service-owned database that CDC keeps in sync with the legacy DB during
 * the transition). Differences from the monolith:
 *  - Clean JSON: camelCase, numbers as numbers, ISO-8601 timestamps
 *  - Money as { amount, currency } in minor units
 *  - Pagination + HATEOAS-style links
 *  - ETag + in-process response cache -> very low latency
 *  - Structured JSON logs
 *
 * Endpoints:
 *   GET /health
 *   GET /api/v2/orders            (also served at /api/orders for canary routing)
 *   GET /api/v2/orders/:id
 *   GET /api/inventory
 *   GET /api/inventory/:sku
 */

const http = require('http');
const crypto = require('crypto');
const { URL } = require('url');

const PORT = parseInt(process.env.PORT || '3000', 10);

// ---------------------------------------------------------------------------
// Service-owned data (seeded to match the legacy records; in production this
// is populated by Debezium/DMS change events, then becomes the system of record)
// ---------------------------------------------------------------------------
const STATUS_LABELS = { S: 'SHIPPED', P: 'PENDING', C: 'CANCELLED' };

const ORDERS = [
  { id: '5001', customerId: '0001', customerName: 'Ada Lovelace',    status: 'SHIPPED',   totalMinor: 17998, createdAt: '2024-01-05T09:12:00Z', lines: [{ sku: 'P100', quantity: 2, unitPriceMinor: 8999 }] },
  { id: '5002', customerId: '0002', customerName: 'Grace Hopper',    status: 'PENDING',   totalMinor: 12950, createdAt: '2024-01-18T14:03:00Z', lines: [{ sku: 'P200', quantity: 1, unitPriceMinor: 12950 }] },
  { id: '5003', customerId: '0001', customerName: 'Ada Lovelace',    status: 'CANCELLED', totalMinor: 24900, createdAt: '2024-02-02T18:45:00Z', lines: [{ sku: 'P300', quantity: 1, unitPriceMinor: 24900 }] },
  { id: '5004', customerId: '0004', customerName: 'Edsger Dijkstra', status: 'SHIPPED',   totalMinor: 21949, createdAt: '2024-02-19T11:30:00Z', lines: [{ sku: 'P100', quantity: 1, unitPriceMinor: 8999 }, { sku: 'P200', quantity: 1, unitPriceMinor: 12950 }] }
];

const INVENTORY = [
  { sku: 'P100', name: 'Mechanical Keyboard', onHand: 142, reserved: 8,  warehouse: 'SEA-1', reorderPoint: 40, updatedAt: '2026-12-01T08:00:00Z' },
  { sku: 'P200', name: 'USB-C Dock',          onHand: 37,  reserved: 5,  warehouse: 'SEA-1', reorderPoint: 25, updatedAt: '2026-12-02T10:30:00Z' },
  { sku: 'P300', name: '27in Monitor',        onHand: 9,   reserved: 3,  warehouse: 'PDX-2', reorderPoint: 15, updatedAt: '2026-12-03T16:15:00Z' }
];

// ---------------------------------------------------------------------------
// Representations (the modern schema)
// ---------------------------------------------------------------------------
const money = (minor) => ({ amount: minor, currency: 'USD', formatted: `$${(minor / 100).toFixed(2)}` });

function orderSummary(o) {
  return {
    id: o.id,
    status: o.status,
    customer: { id: o.customerId, name: o.customerName },
    total: money(o.totalMinor),
    itemCount: o.lines.reduce((n, l) => n + l.quantity, 0),
    createdAt: o.createdAt,
    links: { self: `/api/v2/orders/${o.id}` }
  };
}

function orderDetail(o) {
  return {
    ...orderSummary(o),
    lines: o.lines.map((l) => {
      const product = INVENTORY.find((p) => p.sku === l.sku);
      return {
        sku: l.sku,
        name: product ? product.name : null,
        quantity: l.quantity,
        unitPrice: money(l.unitPriceMinor),
        lineTotal: money(l.unitPriceMinor * l.quantity)
      };
    })
  };
}

function inventoryItem(p) {
  return {
    sku: p.sku,
    name: p.name,
    stock: {
      onHand: p.onHand,
      reserved: p.reserved,
      available: p.onHand - p.reserved,
      lowStock: p.onHand - p.reserved <= p.reorderPoint
    },
    warehouse: p.warehouse,
    updatedAt: p.updatedAt,
    links: { self: `/api/inventory/${p.sku}` }
  };
}

// ---------------------------------------------------------------------------
// Response cache (keyed by URL) + ETag support
// ---------------------------------------------------------------------------
const CACHE_TTL_MS = 5000;
const cache = new Map(); // key -> { body, etag, expires }

function respond(req, res, startedAt, status, data, { cacheKey } = {}) {
  let body, etag;
  const cached = cacheKey && cache.get(cacheKey);
  if (cached && cached.expires > Date.now()) {
    ({ body, etag } = cached);
  } else {
    body = JSON.stringify(data);
    etag = '"' + crypto.createHash('sha1').update(body).digest('hex').slice(0, 16) + '"';
    if (cacheKey && status === 200) cache.set(cacheKey, { body, etag, expires: Date.now() + CACHE_TTL_MS });
  }

  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Served-By': 'modernized-microservice',
    'X-Service-Time-Ms': String(Date.now() - startedAt),
    'X-Api-Version': 'v2',
    'Cache-Control': 'private, max-age=0, must-revalidate',
    ETag: etag
  };

  if (status === 200 && req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  headers['Content-Length'] = Buffer.byteLength(body);
  res.writeHead(status, headers);
  res.end(body);
}

const problem = (status, title, detail) => ({ type: 'about:blank', title, status, detail });

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------
const server = http.createServer((req, res) => {
  const startedAt = Date.now();
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (path === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('ok');
  }

  // Structured log line
  res.on('finish', () => {
    console.log(JSON.stringify({
      svc: 'modern-service',
      method: req.method,
      path: req.url,
      status: res.statusCode,
      ms: Date.now() - startedAt,
      reqId: req.headers['x-request-id'] || null
    }));
  });

  if (req.method !== 'GET') {
    return respond(req, res, startedAt, 405, problem(405, 'Method Not Allowed', 'Only GET is supported in this prototype'));
  }

  let m;

  // Orders v2 (the /api/orders alias lets the gateway canary the v1 path to this service)
  if (path === '/api/v2/orders' || path === '/api/orders') {
    const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10) || 1);
    const size = Math.min(50, Math.max(1, parseInt(url.searchParams.get('size') || '20', 10) || 20));
    const status = (url.searchParams.get('status') || '').toUpperCase();
    const filtered = status ? ORDERS.filter((o) => o.status === status) : ORDERS;
    const slice = filtered.slice((page - 1) * size, page * size);
    return respond(req, res, startedAt, 200, {
      data: slice.map(orderSummary),
      meta: { page, size, total: filtered.length, totalPages: Math.max(1, Math.ceil(filtered.length / size)) },
      links: { self: '/api/v2/orders' }
    }, { cacheKey: req.url });
  }

  if ((m = path.match(/^\/api\/(?:v2\/)?orders\/([^/]+)$/))) {
    const order = ORDERS.find((o) => o.id === m[1]);
    return order
      ? respond(req, res, startedAt, 200, { data: orderDetail(order) }, { cacheKey: req.url })
      : respond(req, res, startedAt, 404, problem(404, 'Order not found', `No order with id ${m[1]}`));
  }

  // Inventory
  if (path === '/api/inventory') {
    const lowOnly = url.searchParams.get('lowStock') === 'true';
    const items = INVENTORY.map(inventoryItem).filter((i) => !lowOnly || i.stock.lowStock);
    return respond(req, res, startedAt, 200, {
      data: items,
      meta: { total: items.length, generatedAt: new Date().toISOString() }
    }, { cacheKey: req.url });
  }

  if ((m = path.match(/^\/api\/inventory\/([^/]+)$/))) {
    const item = INVENTORY.find((p) => p.sku === m[1]);
    return item
      ? respond(req, res, startedAt, 200, { data: inventoryItem(item) }, { cacheKey: req.url })
      : respond(req, res, startedAt, 404, problem(404, 'SKU not found', `No inventory item ${m[1]}`));
  }

  return respond(req, res, startedAt, 404, problem(404, 'Not Found', `No route for ${path}`));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(JSON.stringify({ svc: 'modern-service', msg: `listening on :${PORT}` }));
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => server.close(() => process.exit(0)));
}
```

### 2.8 Dashboard: `dashboard/index.html`

The gateway serves this page from the same origin, so there are no CORS issues and the response headers (`X-Served-By`, `X-Route-Rule`) are readable by script.

```html
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Strangler Fig Dashboard</title>
  <style>
    :root {
      --bg: #f6f7f9; --card: #ffffff; --text: #1c2430; --muted: #5b6676; --border: #dde1e8;
      --legacy: #b45309; --legacy-bg: #fef3c7;
      --modern: #047857; --modern-bg: #d1fae5;
      --err: #b91c1c; --err-bg: #fee2e2;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0f141b; --card: #171e28; --text: #e6eaf0; --muted: #98a3b3; --border: #2a3441;
        --legacy: #fbbf24; --legacy-bg: #3a2a08;
        --modern: #34d399; --modern-bg: #0b3326;
        --err: #f87171; --err-bg: #3b1212;
      }
    }
    * { box-sizing: border-box; }
    body { margin: 0; font: 15px/1.5 system-ui, -apple-system, Segoe UI, sans-serif; background: var(--bg); color: var(--text); }
    main { max-width: 1100px; margin: 0 auto; padding: 24px 16px 48px; }
    h1 { font-size: 1.5rem; margin: 0 0 4px; }
    p.sub { margin: 0 0 20px; color: var(--muted); }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 16px; margin-bottom: 16px; }
    .controls { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
    button { font: inherit; padding: 8px 14px; border-radius: 8px; border: 1px solid var(--border); background: var(--card); color: var(--text); cursor: pointer; }
    button:hover { border-color: var(--muted); }
    button.primary { background: #2563eb; border-color: #2563eb; color: #fff; }
    label.toggle { display: inline-flex; gap: 8px; align-items: center; color: var(--muted); }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px; }
    .stat { border-radius: 10px; padding: 14px; border: 1px solid var(--border); }
    .stat.legacy { background: var(--legacy-bg); }
    .stat.modern { background: var(--modern-bg); }
    .stat h3 { margin: 0 0 6px; font-size: .85rem; text-transform: uppercase; letter-spacing: .04em; }
    .stat.legacy h3 { color: var(--legacy); }
    .stat.modern h3 { color: var(--modern); }
    .stat .big { font-size: 1.8rem; font-weight: 700; }
    .stat .small { color: var(--muted); font-size: .85rem; }
    table { width: 100%; border-collapse: collapse; font-size: .9rem; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { color: var(--muted); font-weight: 600; font-size: .8rem; text-transform: uppercase; }
    .badge { display: inline-block; padding: 2px 10px; border-radius: 999px; font-weight: 600; font-size: .8rem; white-space: nowrap; }
    .badge.legacy { background: var(--legacy-bg); color: var(--legacy); }
    .badge.modern { background: var(--modern-bg); color: var(--modern); }
    .badge.error  { background: var(--err-bg);    color: var(--err); }
    .bar { height: 6px; border-radius: 3px; background: var(--border); margin-top: 4px; min-width: 80px; }
    .bar > span { display: block; height: 100%; border-radius: 3px; }
    .bar.legacy > span { background: var(--legacy); }
    .bar.modern > span { background: var(--modern); }
    code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .8rem; }
    pre { margin: 0; max-height: 220px; overflow: auto; background: var(--bg); border: 1px solid var(--border); border-radius: 8px; padding: 10px; white-space: pre-wrap; word-break: break-word; }
    .table-wrap { overflow-x: auto; }
    .muted { color: var(--muted); }
  </style>
</head>
<body>
<main>
  <h1>Strangler Fig Migration Dashboard</h1>
  <p class="sub">Every request below goes to the single gateway at this origin. The badge shows which backend actually served it.</p>

  <section class="card">
    <div class="controls">
      <button class="primary" id="runAll">Run all endpoints</button>
      <button id="run10">Run all x10 (latency sample)</button>
      <button id="clear">Clear results</button>
      <label class="toggle">
        <input type="checkbox" id="canary">
        Canary: send <code>X-Route-Orders: modern</code> (routes <code>/api/orders</code> to the modern service)
      </label>
    </div>
  </section>

  <section class="grid" style="margin-bottom:16px">
    <div class="stat legacy">
      <h3>Legacy Monolith</h3>
      <div class="big" id="legacyAvg">-</div>
      <div class="small" id="legacyMeta">no requests yet</div>
    </div>
    <div class="stat modern">
      <h3>Modernized Microservice</h3>
      <div class="big" id="modernAvg">-</div>
      <div class="small" id="modernMeta">no requests yet</div>
    </div>
    <div class="stat" style="background:var(--card)">
      <h3 style="color:var(--muted)">Speedup</h3>
      <div class="big" id="speedup">-</div>
      <div class="small">average legacy latency / modern latency</div>
    </div>
  </section>

  <section class="card">
    <h2 style="margin:0 0 10px;font-size:1.05rem">Endpoints</h2>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Endpoint</th><th>Expected owner</th><th></th></tr></thead>
        <tbody id="endpointList"></tbody>
      </table>
    </div>
  </section>

  <section class="card">
    <h2 style="margin:0 0 10px;font-size:1.05rem">Request log (newest first)</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr><th>Time</th><th>Request</th><th>Status</th><th>Served by</th><th>Round-trip</th><th>Server time</th><th>Gateway rule</th><th>Response (preview)</th></tr>
        </thead>
        <tbody id="log"></tbody>
      </table>
    </div>
    <p class="muted" id="empty">No requests yet. Click "Run all endpoints".</p>
  </section>
</main>

<script>
(function () {
  'use strict';

  const ENDPOINTS = [
    { label: 'Users (legacy)',            path: '/api/users',        expect: 'legacy' },
    { label: 'Orders v1 (legacy default)', path: '/api/orders',       expect: 'legacy (modern with canary)' },
    { label: 'Orders v2 (modern)',         path: '/api/v2/orders',    expect: 'modern' },
    { label: 'Inventory (modern)',         path: '/api/inventory',    expect: 'modern' },
    { label: 'Unmigrated path (fallthrough)', path: '/api/users/0002', expect: 'legacy' }
  ];

  const MAX_LOG_ROWS = 200;
  const stats = { legacy: [], modern: [] };

  const $ = (id) => document.getElementById(id);
  const logBody = $('log');

  function cell(text, cls) {
    const td = document.createElement('td');
    if (cls) td.className = cls;
    td.textContent = text;
    return td;
  }

  function badge(kind, label) {
    const span = document.createElement('span');
    span.className = 'badge ' + kind;
    span.textContent = label;
    return span;
  }

  function classify(servedBy) {
    if (servedBy === 'legacy-monolith') return { kind: 'legacy', label: 'Legacy Monolith' };
    if (servedBy === 'modernized-microservice') return { kind: 'modern', label: 'Modernized Microservice' };
    return { kind: 'error', label: 'Unknown / error' };
  }

  async function callEndpoint(ep) {
    const headers = { Accept: 'application/json' };
    if ($('canary').checked) headers['X-Route-Orders'] = 'modern';

    const t0 = performance.now();
    let entry = { time: new Date(), path: ep.path, canary: $('canary').checked };
    try {
      const res = await fetch(ep.path, { headers, cache: 'no-store' });
      const text = await res.text();
      entry.ms = performance.now() - t0;
      entry.status = res.status;
      entry.servedBy = res.headers.get('x-served-by');
      entry.serverMs = res.headers.get('x-service-time-ms');
      entry.rule = res.headers.get('x-route-rule');
      entry.preview = text.slice(0, 400);
    } catch (err) {
      entry.ms = performance.now() - t0;
      entry.status = 'ERR';
      entry.servedBy = null;
      entry.preview = String(err);
    }
    return entry;
  }

  function record(entry) {
    const c = classify(entry.servedBy);
    if (stats[c.kind]) stats[c.kind].push(entry.ms);
    renderRow(entry, c);
    renderStats();
  }

  function renderRow(entry, c) {
    const tr = document.createElement('tr');
    tr.appendChild(cell(entry.time.toLocaleTimeString()));

    const reqCell = cell(entry.path);
    if (entry.canary) {
      reqCell.appendChild(document.createElement('br'));
      const small = document.createElement('small');
      small.className = 'muted';
      small.textContent = '(canary header sent)';
      reqCell.appendChild(small);
    }
    tr.appendChild(reqCell);

    tr.appendChild(cell(String(entry.status)));

    const sb = document.createElement('td');
    sb.appendChild(badge(c.kind, c.label));
    tr.appendChild(sb);

    const lat = document.createElement('td');
    lat.textContent = entry.ms.toFixed(0) + ' ms';
    const bar = document.createElement('div');
    bar.className = 'bar ' + (c.kind === 'legacy' ? 'legacy' : 'modern');
    const fill = document.createElement('span');
    fill.style.width = Math.min(100, (entry.ms / 600) * 100) + '%';
    bar.appendChild(fill);
    lat.appendChild(bar);
    tr.appendChild(lat);

    tr.appendChild(cell(entry.serverMs ? entry.serverMs + ' ms' : '-'));
    tr.appendChild(cell(entry.rule || '-'));

    const pv = document.createElement('td');
    const pre = document.createElement('pre');
    pre.textContent = entry.preview;
    pv.appendChild(pre);
    tr.appendChild(pv);

    logBody.insertBefore(tr, logBody.firstChild);
    while (logBody.children.length > MAX_LOG_ROWS) logBody.removeChild(logBody.lastChild);
    $('empty').style.display = 'none';
  }

  const avg = (a) => a.reduce((s, v) => s + v, 0) / a.length;

  function renderStats() {
    for (const k of ['legacy', 'modern']) {
      const arr = stats[k];
      if (arr.length) {
        const sorted = arr.slice().sort((a, b) => a - b);
        const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
        $(k + 'Avg').textContent = avg(arr).toFixed(0) + ' ms';
        $(k + 'Meta').textContent = arr.length + ' requests, p95 ' + p95.toFixed(0) + ' ms, min ' + sorted[0].toFixed(0) + ' ms';
      } else {
        $(k + 'Avg').textContent = '-';
        $(k + 'Meta').textContent = 'no requests yet';
      }
    }
    $('speedup').textContent = (stats.legacy.length && stats.modern.length)
      ? (avg(stats.legacy) / avg(stats.modern)).toFixed(1) + 'x'
      : '-';
  }

  async function runAll(times) {
    const buttons = document.querySelectorAll('button');
    buttons.forEach((b) => (b.disabled = true));
    try {
      for (let i = 0; i < times; i++) {
        for (const ep of ENDPOINTS) {
          record(await callEndpoint(ep));
        }
      }
    } finally {
      buttons.forEach((b) => (b.disabled = false));
    }
  }

  // Endpoint list with per-endpoint "Call" buttons
  const list = $('endpointList');
  for (const ep of ENDPOINTS) {
    const tr = document.createElement('tr');
    tr.appendChild(cell(ep.label + '  ' + ep.path));
    tr.appendChild(cell(ep.expect));
    const td = document.createElement('td');
    const btn = document.createElement('button');
    btn.textContent = 'Call';
    btn.addEventListener('click', async () => record(await callEndpoint(ep)));
    td.appendChild(btn);
    tr.appendChild(td);
    list.appendChild(tr);
  }

  $('runAll').addEventListener('click', () => runAll(1));
  $('run10').addEventListener('click', () => runAll(10));
  $('clear').addEventListener('click', () => {
    stats.legacy = []; stats.modern = [];
    logBody.textContent = '';
    $('empty').style.display = '';
    renderStats();
  });
})();
</script>
</body>
</html>
```

### 2.9 Verification Commands

```bash
# Legacy: slow, UPPER_SNAKE legacy format, X-Served-By: legacy-monolith
curl -s -i http://localhost:8080/api/users | head -n 20

# Legacy orders v1 (default route)
curl -s -D - -o /dev/null http://localhost:8080/api/orders | grep -i -E "x-served-by|x-route-rule|http/"

# Modern orders v2: fast, camelCase, money objects
curl -s -i http://localhost:8080/api/v2/orders

# Modern inventory (new domain)
curl -s http://localhost:8080/api/inventory | head -c 600; echo

# STRANGLER CANARY: same legacy URL, routed to the modern service via header
curl -s -D - -o /dev/null -H "X-Route-Orders: modern" http://localhost:8080/api/orders \
  | grep -i -E "x-served-by|x-route-rule|x-api-version"

# Latency comparison (total time in seconds)
for p in /api/users /api/v2/orders; do
  printf "%-16s " "$p"; curl -s -o /dev/null -w "%{time_total}s\n" "http://localhost:8080$p"
done

# Backends are NOT directly reachable from the host (only :8080 is published)
curl -s -m 2 http://localhost:3000/health || echo "port 3000 not published (expected)"
```

Expected results:

| Request | `X-Served-By` | Approx. latency |
|---|---|---|
| `GET /api/users` | `legacy-monolith` | 250-500 ms |
| `GET /api/orders` | `legacy-monolith` | 250-500 ms |
| `GET /api/orders` + `X-Route-Orders: modern` | `modernized-microservice` | under 20 ms |
| `GET /api/v2/orders` | `modernized-microservice` | under 20 ms |
| `GET /api/inventory` | `modernized-microservice` | under 20 ms |
| `GET /api/anything-else` | `legacy-monolith` (404 in legacy format) | 250-500 ms |

### 2.10 Demonstrating the Full Cutover and Rollback

This is the Phase 2 "flip the switch" step, and it needs no client changes.

```bash
# 1. Cut over ALL /api/orders traffic to the modern service:
#    edit gateway/nginx.conf, in the map block change
#        default  legacy_monolith;
#    to
#        default  modern_service;

# 2. Validate config and reload with zero downtime
docker compose exec gateway nginx -t
docker compose exec gateway nginx -s reload

# 3. Verify
curl -s -D - -o /dev/null http://localhost:8080/api/orders | grep -i x-served-by
#    x-served-by: modernized-microservice

# 4. ROLLBACK: restore "default legacy_monolith;" and reload again (seconds).
```

Because `nginx.conf` is bind-mounted, a reload is enough, with no image rebuild.

Simulating the Phase 3 end state: change the final `location /api/` block to `return 410;` once nothing should reach the monolith, then stop it with `docker compose stop legacy-monolith`. Migrated routes keep working.

### 2.11 Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| `host not found in upstream` at gateway start | A backend container is not running. Run `docker compose ps` and `docker compose logs legacy-monolith modern-service`. |
| Gateway waits at startup | It waits for backend healthchecks. `docker compose ps` shows health status. |
| Port 8080 already in use | Change the mapping to `"8081:80"` in the compose file and browse to `:8081`. |
| Dashboard shows "Unknown / error" | The backend is down, or the path is outside the routed set. Check the gateway log: `docker compose logs gateway`. |
| Config change has no effect | Run `docker compose exec gateway nginx -t && docker compose exec gateway nginx -s reload`. |
| Healthcheck fails | `node:20-alpine` ships BusyBox `wget`. If you switch to a distroless image, use a Node-based healthcheck instead. |

---

## Part 3. Production Hardening Checklist (beyond the prototype)

| Area | Prototype | Production |
|---|---|---|
| Gateway | Single Nginx container | HA pair behind a cloud or on-premise load balancer, TLS termination, WAF, rate limits, mTLS to services |
| Routing changes | Edit file and reload | GitOps pipeline, automated canary analysis, automatic rollback on SLO breach |
| Data | In-memory seed data | Service-owned DB, Debezium/DMS CDC, outbox, reconciliation jobs |
| Auth | None | JWT validation at the gateway, with service-to-service identity |
| Observability | Access log, `X-Served-By` | OpenTelemetry traces (propagate `X-Request-Id` / `traceparent`), RED metrics, per-route legacy vs modern traffic share |
| Delivery | `docker compose` | Container registry, image scanning, ECS/EKS/Kubernetes with independent per-service pipelines |
| Resilience | Basic timeouts | Retries with budgets, circuit breakers, bulkheads, load shedding |
| Testing | Manual curl | Contract tests (Pact/OpenAPI), shadow-traffic diffing, chaos drills |

## Summary

1. The roadmap moves in three phases: Phase 1 puts a gateway in front of the monolith with no behavior change. Phase 2 extracts domains one at a time using CDC, shadowing, and canary routing. Phase 3 retires the monolith once its traffic is zero.
2. Debezium is the recommended tool for domain-level data synchronization. DMS is the tool for rehosting or converting the DB. Docker is the primary containerization tool. MGN is a tactical rehost option only.
3. The prototype shows the pattern end to end. One public port (`:8080`) fronts a slow legacy monolith and a fast modern microservice. Unmigrated paths fall through to legacy. The migrated paths and the header-driven `/api/orders` canary go to the modern service. The dashboard makes the routing and the latency difference visible. A single-line config change plus a reload performs the cutover or the rollback.