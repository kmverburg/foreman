// foreman: serves the page (static assets) and a small JSON API backed by KV.
import { checkAccess } from './access.js';
import { parseRecord, summarize } from './usage.js';
import { parseTicketRecord, insights } from './tickets.js';
import usageSchema from '../migrations/0001_usage.sql';
import ticketSchema from '../migrations/0002_ticket_records.sql';

const schema = usageSchema + '\n' + ticketSchema;

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

// Structured log line for Workers Logs. console[level] sets the severity. APP_ENV (set in the previews
// block) tags preview lines with `env`, so the log scout ignores them.
let envTag;
const log = (level, message, route, status, extra = {}) =>
  console[level](JSON.stringify({ level, message, route, status, ...(envTag ? { env: envTag } : {}), ...extra }));

const MAX_REPORT = 4096;
const MAX_ITEMS = 200;
const MAX_INGEST = 1024 * 1024; // 1 MB
const MAX_RECORDS = 1000;
const cut = (v, n) => (typeof v === 'string' ? v.slice(0, n) : undefined);

// POST /api/log: a browser error ({message, stack, path, version}), logged as an error with source "client".
// Only these fields are kept, so no user text can reach the logs.
async function clientLog(req, route) {
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  if (Number(req.headers.get('Content-Length')) > MAX_REPORT) return json({ error: 'too large' }, 413);
  const text = await req.text();
  if (new TextEncoder().encode(text).length > MAX_REPORT) return json({ error: 'too large' }, 413);
  let b;
  try { b = JSON.parse(text); } catch { return json({ error: 'bad json' }, 400); }
  if (!b || typeof b !== 'object') return json({ error: 'bad body' }, 400);
  log('error', cut(b.message, 500) || 'unknown client error', route, 200,
    { source: 'client', stack: cut(b.stack, 2048), path: cut(b.path, 200), version: cut(b.version, 50) });
  return json({ ok: true });
}

// GET /api/items, POST /api/items {text}, DELETE /api/items/<id>. One KV value holds the list.
async function items(req, env, route) {
  const list = JSON.parse((await env.DATA.get('items')) || '[]');
  if (req.method === 'GET' && route === '/api/items') return json({ items: list });
  if (req.method === 'POST' && route === '/api/items') {
    let body;
    try { body = await req.json(); } catch { return json({ error: 'bad json' }, 400); }
    const text = body && typeof body.text === 'string' ? body.text.trim().slice(0, 200) : '';
    if (!text) return json({ error: 'text is required' }, 400);
    if (list.length >= MAX_ITEMS) return json({ error: 'too many items' }, 409);
    const item = { id: crypto.randomUUID(), text, created: new Date().toISOString() };
    await env.DATA.put('items', JSON.stringify([...list, item]));
    return json(item, 201);
  }
  const m = route.match(/^\/api\/items\/([\w-]+)$/);
  if (m && req.method === 'DELETE') {
    await env.DATA.put('items', JSON.stringify(list.filter((i) => i.id !== m[1])));
    return json({ ok: true });
  }
  if (m || route === '/api/items') return new Response('Method not allowed', { status: 405 });
  return json({ error: 'not found' }, 404);
}

// Constant-time string compare.
async function same(a, b) {
  const h = (s) => crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  const [x, y] = (await Promise.all([h(a), h(b)])).map((d) => new Uint8Array(d));
  let d = 0; for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}

// The schema is created on first use, so a fresh (or preview) database works without a separate migration step.
let ready;
const db = (env) => (ready ||= env.DB.exec(schema.split('\n').filter((l) => l.trim() && !l.startsWith('--')).join('\n')).catch((e) => { ready = null; throw e; })).then(() => env.DB);

// Shared by the two public ingest routes: bearer secret, size limit, JSON body. Returns {list} or {res}.
async function readIngest(req, env, route) {
  if (!env.FOREMAN_INGEST_SECRET) { log('error', 'FOREMAN_INGEST_SECRET is not set', route, 503); return { res: new Response('Service unavailable', { status: 503 }) }; }
  const m = /^Bearer (.+)$/.exec(req.headers.get('Authorization') || '');
  if (!m || !(await same(m[1], env.FOREMAN_INGEST_SECRET))) { log('info', 'wrong or missing ingest secret', route, 401); return { res: new Response('Unauthorized', { status: 401 }) }; }
  if (req.method !== 'POST') return { res: new Response('Method not allowed', { status: 405 }) };
  if (Number(req.headers.get('Content-Length')) > MAX_INGEST) return { res: json({ error: 'too large' }, 413) };
  const text = await req.text();
  if (new TextEncoder().encode(text).length > MAX_INGEST) return { res: json({ error: 'too large' }, 413) };
  let body;
  try { body = JSON.parse(text); } catch { return { res: json({ error: 'bad json' }, 400) }; }
  const list = Array.isArray(body) ? body : [body];
  if (!list.length || list.length > MAX_RECORDS) return { res: json({ error: 'send 1 to ' + MAX_RECORDS + ' records' }, 400) };
  return { list };
}

// POST /api/usage: usage records from the factory (one object or a list). Outside Cloudflare Access:
// it needs the bearer token FOREMAN_INGEST_SECRET instead. All records are checked before any is stored.
async function ingest(req, env, route) {
  const { list, res } = await readIngest(req, env, route);
  if (res) return res;
  const rows = [];
  for (const [i, r] of list.entries()) {
    const p = parseRecord(r);
    if (p.error) { log('warn', 'rejected usage record', route, 400); return json({ error: `record ${i}: ${p.error}` }, 400); }
    rows.push(p.row);
  }
  const d = await db(env);
  const cols = Object.keys(rows[0]);
  const stmt = d.prepare(`INSERT INTO usage (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')}) ON CONFLICT (run_url, agent) DO UPDATE SET ` +
    cols.filter((c) => c !== 'run_url' && c !== 'agent').map((c) => `${c}=excluded.${c}`).join(','));
  // The upsert doesn't say which rows existed, so look the keys up first (D1 allows 100 bound values per query: 2 per key).
  const key = (r) => JSON.stringify([r.run_url, r.agent]);
  const known = new Set();
  const lookups = [];
  for (let i = 0; i < rows.length; i += 45) {
    const part = rows.slice(i, i + 45);
    lookups.push(d.prepare(`SELECT run_url, agent FROM usage WHERE (run_url, agent) IN (VALUES ${part.map(() => '(?,?)').join(',')})`).bind(...part.flatMap((r) => [r.run_url, r.agent])));
  }
  for (const o of await d.batch(lookups)) for (const r of o.results) known.add(key(r));
  // A key repeated inside the batch counts once as inserted, the repeats as existing.
  let inserted = 0;
  for (const r of rows) if (!known.has(key(r))) { known.add(key(r)); inserted++; }
  await d.batch(rows.map((r) => stmt.bind(...cols.map((c) => r[c]))));
  return json({ ok: true, received: rows.length, inserted, existing: rows.length - inserted });
}

// POST /api/ticket-records: one record per ticket from the factory, same secret and limits as /api/usage.
// A record older (updated_at) than the stored one is ignored and counted as "ignored".
async function ingestTickets(req, env, route) {
  const { list, res } = await readIngest(req, env, route);
  if (res) return res;
  const rows = [];
  for (const [i, r] of list.entries()) {
    const p = parseTicketRecord(r);
    if (p.error) { log('warn', 'rejected ticket record', route, 400); return json({ error: `record ${i}: ${p.error}` }, 400); }
    rows.push(p.row);
  }
  const d = await db(env);
  const cols = Object.keys(rows[0]);
  const stmt = d.prepare(`INSERT INTO ticket_records (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')}) ON CONFLICT (ticket) DO UPDATE SET ` +
    cols.filter((c) => c !== 'ticket').map((c) => `${c}=excluded.${c}`).join(',') + ' WHERE excluded.updated_at >= ticket_records.updated_at');
  const out = await d.batch(rows.map((r) => stmt.bind(...cols.map((c) => r[c]))));
  const stored = out.filter((o) => o.meta && o.meta.changes > 0).length;
  return json({ ok: true, received: rows.length, stored, ignored: rows.length - stored });
}

// GET /api/insights: the numbers for the performance screens, from the last 9 weeks of ticket records.
async function insightsRoute(req, env) {
  if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 });
  const since = new Date(Date.now() - 63 * 86400000).toISOString();
  const d = await db(env);
  const { results } = await d.prepare('SELECT * FROM ticket_records WHERE created_at >= ?1 OR COALESCE(completed_at, updated_at) >= ?1').bind(since).all();
  const any = await d.prepare('SELECT 1 AS x FROM ticket_records LIMIT 1').first();
  const s = insights(results);
  s.empty = !any;
  return json(s);
}

// GET /api/summary: the numbers for the screens, from the last 9 weeks of records.
async function summary(req, env) {
  if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 });
  const since = new Date(Date.now() - 70 * 86400000).toISOString();
  const { results } = await (await db(env)).prepare('SELECT * FROM usage WHERE time >= ?').bind(since).all();
  const any = await (await db(env)).prepare('SELECT 1 AS x FROM usage LIMIT 1').first();
  const s = summarize(results);
  s.empty = !any;
  return json(s);
}

// GET /api/runs and GET /api/tickets: the raw rows the page filters in the browser (behind Access, read-only).
// Deliberately not below /api/usage or /api/ticket-records (those prefixes are public).
const MAX_ROWS = 20000;
async function rowsRoute(req, env, sql) {
  if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 });
  const { results } = await (await db(env)).prepare(sql + ' LIMIT ' + (MAX_ROWS + 1)).all();
  const truncated = results.length > MAX_ROWS;
  return json({ rows: truncated ? results.slice(0, MAX_ROWS) : results, truncated, empty: results.length === 0 });
}

async function handle(req, env, route) {
  // The public Access exception for /api/usage also covers everything below it, so nothing may be served there.
  if (route.startsWith('/api/usage/')) return new Response('Not found', { status: 404 });
  if (route === '/api/usage') return ingest(req, env, route);
  // Same for /api/ticket-records: public (secret only), so nothing below it may exist. /api/insights is not below it.
  if (route.startsWith('/api/ticket-records/')) return new Response('Not found', { status: 404 });
  if (route === '/api/ticket-records') return ingestTickets(req, env, route);
  // Every /api route needs a valid Cloudflare Access login (see src/access.js).
  const access = await checkAccess(req, env);
  if (!access.ok) {
    // A missing login is expected (info); a Worker that isn't set up for Access is a real problem (error).
    log(access.status === 503 ? 'error' : 'info', access.reason, route, access.status);
    return new Response(access.status === 503 ? 'Service unavailable' : 'Forbidden', { status: access.status });
  }
  if (route === '/api/me') return json({ email: access.email });
  if (route === '/api/log') return clientLog(req, route);
  if (route === '/api/summary') return summary(req, env);
  if (route === '/api/insights') return insightsRoute(req, env);
  if (route === '/api/runs') return rowsRoute(req, env, 'SELECT run_url, agent, ticket, repo, outcome, model, time, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, plan_session_pct, plan_week_pct FROM usage ORDER BY time DESC');
  if (route === '/api/tickets') return rowsRoute(req, env, 'SELECT * FROM ticket_records ORDER BY updated_at DESC');
  return items(req, env, route);
}

export default {
  async fetch(req, env) {
    envTag = env.APP_ENV;
    const route = new URL(req.url).pathname;
    if (!route.startsWith('/api/')) return env.ASSETS.fetch(req);
    const t0 = Date.now();
    let res;
    try {
      res = await handle(req, env, route);
      if (res.status >= 500 && res.status !== 503) log('error', 'server error response', route, res.status);
    } catch (e) {
      log('error', String((e && e.message) || e), route, 500, { stack: e && e.stack });
      res = json({ error: 'server error' }, 500);
    }
    // No user text and no email in request logs.
    log('info', 'request', route, res.status, { event: 'request', method: req.method, path: route, ms: Date.now() - t0 });
    return res;
  },
};
