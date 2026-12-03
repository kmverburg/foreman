# foreman

app to monitor the software factory: version 1 shows the factory's Claude usage (tokens, estimated cost, per agent/app/ticket, wasted work, 8-week trend). Live at https://foreman.kmverburg.nl. Built from the factory's app starter (`docs/app-starter.md` in the factory repo).

## Stack
- `public/index.html`: the page (styles, markup, rendering). Vanilla JS, no framework, no build step. Mobile first, light/dark via `prefers-color-scheme` (CSS variables), bottom tab bar (Usage / Performance), small SVG bar charts (no library), tables scroll inside their own container.
- `public/filters.js`: all filter, sort and summary logic as pure functions (global `Filters` in the browser, `require()` in tests: `tests/filters.spec.js`). Parses/builds the URL query (`?view=performance&range=7d&agent=builder&p_project=Foreman`; Performance keys start with `p_`; only non-default values), date ranges (7d/30d/90d/all/custom, UTC days), `filterRuns`/`summarizeRuns` (Usage) and `filterTickets`/`summarizeTickets` (Performance), `sortList`. The page filters in the browser on the raw rows of `GET /api/runs` and `GET /api/tickets` (Access login, read-only, newest 20000 rows, `{rows, truncated, empty}`; deliberately not below `/api/usage` or `/api/ticket-records`). `/api/summary` and `/api/insights` still exist but the page no longer uses them. Change filter behaviour in `filters.js` and add a test there first; `index.html` only draws.
- `src/worker.js`: Cloudflare Worker. Serves `public/` and a JSON API under `/api/` (`/api/items`, `/api/me`, `/api/log`). Items are one JSON list in KV (binding `DATA`).
- `src/access.js`: the Cloudflare Access login check, used for every `/api/` route.
- Cloudflare Access sits in front of the site in production. The Worker validates the token in `Cf-Access-Jwt-Assertion` (RS256 signature, issuer, audience, expiry) using `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` from `wrangler.toml`; with those empty every `/api/` route answers 503. Both are identifiers, not secrets: they come from the Access application for `foreman.kmverburg.nl` (Zero Trust > Access > Applications: team domain and the application's audience tag). Production must have them filled in at the top-level `[vars]`; `tests/config.spec.js` fails if either is empty. The `previews.vars` ones stay empty until previews have their own Access application.

## Usage data
- The factory pushes records to `POST /api/usage` (one object or a list, max 1 MB / 1000 records, all-or-nothing validation). It is the only `/api/` route outside Cloudflare Access: it needs `Authorization: Bearer <FOREMAN_INGEST_SECRET>` (Worker secret; 401 on a wrong/missing one, 503 if unset). Tests and `npm run dev` use the dummy secret `test-ingest-secret` (`scripts/keys.js`).
- The answer is `{ok, received, inserted, existing}`: `inserted` = records with a new `(run_url, agent)` key, `existing` = records whose key was already stored (replaced) or repeated earlier in the same batch; `inserted + existing = received`. The keys are looked up before the write.
- The public Access exception for `/api/usage` also covers everything below it (Cloudflare applies rules by root path), so no other route may live under that prefix. The Worker answers 404 to every `/api/usage/...` path before any other handling.
- Stored in D1 (binding `DB`, table `usage`, schema in `migrations/0001_usage.sql`; the Worker also runs it on first use). One row per run and agent; the key is `(run_url, agent)`, so resending a record replaces it instead of counting twice.
- Record fields: `agent`, `run_url`, `time` (ISO) are required. Optional: `ticket` (e.g. KV-96, linked to Linear), `repo`, `outcome`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `turns`, `duration_ms`, `model`, `cost_usd` (API-equivalent estimate), `plan_session_pct`, `plan_week_pct` (0-100, plan limits; the latest ones are shown). Wasted work = outcome `failed`/`failure`/`error`/`timeout`/`cancelled` (failed runs) or `no_change`/`no_changes`/`nothing_changed`/`unchanged` (rounds that changed nothing).
- `GET /api/summary` (Access login) returns the numbers for the page, computed by `summarize()` in `src/usage.js`. Weeks run Monday to Sunday, UTC. Tokens = input + output + cache read + cache write.
- Sample data locally: `npm run dev`, then `node scripts/sample.js` (8 weeks of records; safe to run twice).

## Ticket records (factory performance)
- The factory pushes one record per ticket to `POST /api/ticket-records` (one object or a list; same `Authorization: Bearer <FOREMAN_INGEST_SECRET>`, same limits and all-or-nothing validation as `/api/usage`). Public like `/api/usage`, so it has the same rule: **a public route also makes everything below it public** (Cloudflare Access rules apply by root path). The Worker answers 404 to every `/api/ticket-records/...` path before any other handling, no other route may start with `/api/ticket-records` (a test checks), and `GET /api/insights` (the screens' data, behind Access) is deliberately not below it. The Access exception for `/api/ticket-records` must exist in Cloudflare, like the one for `/api/usage`.
- Stored in D1 (table `ticket_records`, `migrations/0002_ticket_records.sql`, also run on first use). One row per `ticket` (upper-cased). A record with an older `updated_at` than the stored one is ignored; the answer is `{ok, received, stored, ignored}`. Unknown fields are dropped.
- Contract (field names are fixed, the factory sends exactly these): `ticket` (like KV-96, required), `title` (cut to 200), `url`, `project`, `repo`, `status` (required, e.g. Done/Canceled/Duplicate), `created_at` (ISO, required), `completed_at` (ISO or null), `origin` (`human`/`agent`/null), `source` (free text, max 50), `delivery` (`autonomous`/`human_involved`/null), `manual` (bool), `agent_ready_at` (ISO or null), `lead_time_seconds` (whole number or null), `fix_rounds` (whole number >= 0), `limit_hit` (bool), `escalations` (`[{category, count}]`), `failures` (`[{cause, count}]`), `updated_at` (ISO, required).
- `GET /api/insights` (Access login) returns the numbers of the Performance screen, computed by `insights()` in `src/tickets.js` from the last 9 weeks of records. Weeks run Monday to Sunday, UTC. Finished = status Done by `completed_at`; canceled/duplicate by `completed_at` (or `updated_at`); escalations and failures count in the week the ticket closed (or last changed while open); ideas by `created_at`. Sample data: `node scripts/sample.js` sends usage and ticket records.

## Commands
- Install (once): `npm ci` (use `npm ci`, not `npm install`, so `package-lock.json` doesn't change), then `npx playwright install chromium`.
- Test: `npm test`. Starts `wrangler dev` itself on port 8788 with a throwaway local KV store and a test stand-in for Cloudflare Access (no Cloudflare login), then runs the API and Chromium tests in `tests/`. Each test starts with an empty list.
- Syntax check: `npm run check`
- Build: none. Deploy happens automatically on push to `main` (`.github/workflows/deploy.yml`, job `deploy` after the `check` job).
- Run locally: `npm run dev`, then open http://localhost:8787. It uses a local KV store (in `.wrangler/`, gitignored), needs no Cloudflare login and prints a login token (also saved in `.wrangler/dev-token`).

## Checking UI changes in a browser
Locally there is no Cloudflare Access, so every request must send the login token that `npm run dev` printed, or the page shows "Cannot reach the server":

```python
from playwright.sync_api import sync_playwright
token = open(".wrangler/dev-token").read().strip()
with sync_playwright() as p:
    browser = p.chromium.launch()
    page = browser.new_context(extra_http_headers={"Cf-Access-Jwt-Assertion": token}).new_page()
    page.goto("http://localhost:8787")
```
The token is valid for 12 hours; restart `npm run dev` for a new one.

## Conventions
- Keep the page in `public/index.html`; match its compact style. No new libraries or build tools unless a ticket asks.
- Put user text in the page with `textContent`, never `innerHTML`.
- Every new `/api/` route goes through the Access check in `handle()` in `src/worker.js` (it already does for everything below it); add API tests for it, including the response without login.
- Keep the stored data backwards compatible: handle fields that are missing in older saved data.

## Logging
- Workers Logs is on (`[observability]` in `wrangler.toml`). Log with the `log(level, message, route, status, extra)` helper in `src/worker.js`: one JSON line via `console.error`/`warn`/`info`.
- Unexpected errors and 5xx responses are `error` (with `stack`). Expected outcomes are not errors: a missing login is `info`, a rejected save would be `warn`.
- Log events (JSON lines, filter on `event`; none contain user text or emails):
  - `request` (info): every `/api/*` request, with `method`, `path`, `status`, `ms`.
  - Client errors: `level: error` with `source: "client"`. The page reports browser errors (`onerror`, unhandled rejections) with `report()` to `POST /api/log` (same login check, max 4 KB). Send only message, stack, page path and app version, never user data. Max 5 per page load. Bump `APP_VERSION` in the page when releasing notable changes.
- Lines from previews carry `env: "preview"` (from `APP_ENV`), so the log scout ignores them.
- In tests, `wrangler dev` output goes to a file (`APP_TEST_LOG`); use `waitLog()` / `logs()` from `tests/helpers.js` to assert on log lines.

## Previews
- Every same-repo PR gets a preview from the `preview` job in `.github/workflows/deploy.yml` (`wrangler preview --name pr-<number>`), using the `previews` block in `wrangler.toml`: its own KV namespace (never production data) and `APP_ENV=preview`. The workflow posts the URL as a PR comment starting with "**Preview:**" and deletes the preview when the PR closes.
- A preview needs its own Access application and its `ACCESS_TEAM_DOMAIN`/`ACCESS_AUD` in the `previews.vars` block, otherwise its API answers 503. The preview starts empty.

## Off-limits
- `wrangler.toml` (routes, `workers_dev`, KV bindings, `[vars]`, the `previews` block) and the Access check in `src/access.js` and `handle()` in `src/worker.js`. `ACCESS_JWKS` must never be set in `wrangler.toml` or CI: it replaces the real Access keys and is only for tests and local runs.
- `.github/`: change workflow files only when the ticket asks for it. If a ticket can't work without a small workflow change it didn't mention (for example passing an existing secret to a job), the builder makes it in the same PR and lists it under "Workflow changes" in the PR description; bigger changes (new workflows, new triggers, new permissions or secrets) are asked about on the ticket first, never filed as manual work. The reviewer always escalates such a PR and it never auto-merges, so a human approves every workflow change.
- Secrets: never read, create or change `.dev.vars`/`.env` with real values or any GitHub/Worker secret, and never deploy or run wrangler against the real account (only local `wrangler dev` and `--dry-run`).

## Factory review rules
- Escalate any change to `src/access.js` or to the Access check in `src/worker.js` (including a new `/api/` route that skips it).
- Escalate any change to `wrangler.toml` routes, bindings, `[vars]` or the `previews` block, or one that makes the `previews` block differ from the top level in anything but storage and `APP_ENV`.
- Escalate any change to the shape of stored data (the `items` value in KV): it needs a path for existing data.
- Escalate tests that were weakened or deleted so they pass, instead of fixing the code.
