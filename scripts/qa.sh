#!/usr/bin/env bash
# QA script for the Strangler Fig prototype. Run AFTER `docker compose up --build -d`.
# Usage: ./scripts/qa.sh            (full run, includes stopping/starting legacy_service)
set -u
GW="${GATEWAY:-http://localhost:8080}"
PASS=0; FAIL=0

check() { # name, condition(0=ok), detail
  if [ "$2" -eq 0 ]; then echo "  [PASS] $1"; PASS=$((PASS+1)); else echo "  [FAIL] $1  ($3)"; FAIL=$((FAIL+1)); fi
}
status()  { curl -s -o /dev/null -w "%{http_code}" --max-time 8 "$GW$1"; }
header()  { curl -s -D - -o /dev/null --max-time 8 "$GW$1" | tr -d '\r' | grep -i "^$2:" | cut -d' ' -f2-; }
timing()  { curl -s -o /dev/null -w "%{time_total}" --max-time 8 "$GW$1"; }

echo "== QA 1: Transparent ingress routing =="
s=$(status /api/users);         h=$(header /api/users x-served-by)
check "GET /api/users -> 200"                    $([ "$s" = 200 ] && echo 0 || echo 1) "got $s"
check "GET /api/users served by legacy-monolith" $([ "$h" = legacy-monolith ] && echo 0 || echo 1) "got '$h'"
s=$(status /api/orders);        h=$(header /api/orders x-served-by); v=$(header /api/orders x-api-version)
check "GET /api/orders -> 200"                        $([ "$s" = 200 ] && echo 0 || echo 1) "got $s"
check "GET /api/orders served by modern-microservice" $([ "$h" = modern-microservice ] && echo 0 || echo 1) "got '$h'"
check "GET /api/orders has X-Api-Version: 2"          $([ "$v" = 2 ] && echo 0 || echo 1) "got '$v'"
h=$(header /api/legacy/orders x-served-by)
check "GET /api/legacy/orders (rollback path) served by legacy" $([ "$h" = legacy-monolith ] && echo 0 || echo 1) "got '$h'"
s=$(status /internal/orders/changes)
check "Internal feed is NOT exposed through gateway (404)" $([ "$s" = 404 ] && echo 0 || echo 1) "got $s"

echo "== Data decoupling: orders in modern store =="
n=$(curl -s "$GW/api/orders" | grep -o '"id":"ord-' | wc -l)
check "Modern store contains synced legacy orders (>=4)" $([ "$n" -ge 4 ] && echo 0 || echo 1) "found $n"

echo "== QA 2: Fault isolation (stopping legacy_service) =="
docker stop legacy_service >/dev/null && sleep 1
s=$(status /api/orders)
check "Modern /api/orders still 200 with legacy down" $([ "$s" = 200 ] && echo 0 || echo 1) "got $s"
s=$(status /api/users); t=$(timing /api/users)
check "Legacy /api/users -> 502 (not a hang)" $([ "$s" = 502 ] && echo 0 || echo 1) "got $s"
fast=$(echo "$t < 5" | bc -l 2>/dev/null || echo 1)
check "502 returned in < 5s (took ${t}s)" $([ "$fast" = 1 ] && echo 0 || echo 1) "took $t"
s=$(status /api/legacy/orders)
check "Legacy rollback path -> 502 while down" $([ "$s" = 502 ] && echo 0 || echo 1) "got $s"

echo "== Dual-write: order created while legacy is down is queued =="
code=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$GW/api/orders" -H 'Content-Type: application/json' \
  -d '{"customerId":2,"items":[{"sku":"QA-001","qty":2,"unitPriceCents":500}]}')
check "POST /api/orders -> 201 with legacy down" $([ "$code" = 201 ] && echo 0 || echo 1) "got $code"
code=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$GW/api/orders" -H 'Content-Type: application/json' -d '{"customerId":"x"}')
check "Invalid POST -> 422 validation error" $([ "$code" = 422 ] && echo 0 || echo 1) "got $code"

echo "== Recovery =="
docker start legacy_service >/dev/null
for i in $(seq 1 20); do [ "$(status /api/users)" = 200 ] && break; sleep 1; done
check "Legacy /api/users back to 200 after restart" $([ "$(status /api/users)" = 200 ] && echo 0 || echo 1) "still down"
sleep 5
h=$(curl -s "$GW/api/legacy/orders" | grep -c 'QA-001')
check "Queued order was written back to legacy (outbox drained)" $([ "$h" -ge 1 ] && echo 0 || echo 1) "QA-001 not in legacy yet"

echo
echo "Result: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
