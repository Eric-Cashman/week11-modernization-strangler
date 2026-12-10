# Video plan (target 6:00, hard limits 5:00 to 7:00)

Record screen + webcam together (Loom/OBS/Zoom). Practice once with a timer. Talk to the camera; don't read a script word for word.

Before recording: `docker compose down -v && docker compose up --build -d`, open the dashboard, open DevTools (Network tab, "Preserve log" on), have a terminal ready, close notifications.

| Time | Show | Say / do |
|---|---|---|
| 0:00-1:30 | README architecture diagram | Name the legacy problem (shared DB, risky deploys). Walk Client -> Gateway -> Legacy / Modern. **Name one real flaw you caught in the AI draft** (from your audit table) and how you fixed it. Mention why not big-bang. |
| 1:30-3:15 | Terminal + dashboard | `curl -i :8080/api/users` (point at `X-Served-By: legacy-monolith`). `curl -i :8080/api/orders` (point at `modern-microservice`, `X-Api-Version: 2`, different JSON shape). Click "Run all" on the dashboard; note the latency gap (legacy is deliberately about 250ms slower). Show the `POST` creating an order. |
| 3:15-5:15 | DevTools Network, then terminal | Show every request goes to `localhost:8080`, no CORS, console clean. Turn on auto-poll. Run `docker stop legacy_service` **on screen**. Dashboard: orders stay green, users/legacy turn red with 502. Point out the 502 comes back fast. Optionally `./scripts/qa.sh`. Then `docker start legacy_service` and show recovery. |
| 5:15-6:30 | Face to camera | Endless-rewrite trap: ship one slice at a time, keep rollback, route by path, own your data before you cut over, measure at each step. Business value arrives with every slice, not at the end. |

Rubric reminders: face visible the whole time, clear audio, land between 5:00 and 7:00, and actually stop the container live (that's most of the QA points).
