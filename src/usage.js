// Usage records: validation of what the factory pushes, and the numbers for the screens (pure functions).

const str = (v, n) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);
const int = (v) => (Number.isFinite(v) && v >= 0 ? Math.round(v) : null);
const pct = (v) => (v == null ? null : Number.isFinite(v) && v >= 0 && v <= 100 ? v : undefined);
const norm = (o) => String(o || '').toLowerCase().replace(/[\s-]+/g, '_');
// Outcomes that count as wasted work: runs that failed, and rounds that changed nothing.
const FAILED = new Set(['failed', 'failure', 'error', 'timeout', 'cancelled']);
const NO_CHANGE = new Set(['no_change', 'no_changes', 'nothing_changed', 'unchanged']);

// One record -> a row, or an error text. Required: agent, run_url, time. Token counts and cost default to 0.
export function parseRecord(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return { error: 'record must be an object' };
  const agent = str(r.agent, 100), run_url = str(r.run_url, 500);
  const t = typeof r.time === 'string' ? Date.parse(r.time) : NaN;
  if (!agent) return { error: 'agent is required' };
  if (!run_url) return { error: 'run_url is required' };
  if (!Number.isFinite(t)) return { error: 'time must be an ISO date' };
  const row = { run_url, agent, ticket: str(r.ticket, 50), repo: str(r.repo, 100), outcome: str(r.outcome, 50), model: str(r.model, 100), time: new Date(t).toISOString() };
  for (const k of ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens']) {
    row[k] = r[k] == null ? 0 : int(r[k]);
    if (row[k] === null) return { error: k + ' must be a number >= 0' };
  }
  for (const k of ['turns', 'duration_ms']) {
    row[k] = r[k] == null ? null : int(r[k]);
    if (r[k] != null && row[k] === null) return { error: k + ' must be a number >= 0' };
  }
  row.cost_usd = r.cost_usd == null ? 0 : r.cost_usd;
  if (!(Number.isFinite(row.cost_usd) && row.cost_usd >= 0)) return { error: 'cost_usd must be a number >= 0' };
  for (const k of ['plan_session_pct', 'plan_week_pct']) {
    row[k] = pct(r[k]);
    if (row[k] === undefined) return { error: k + ' must be 0-100' };
  }
  return { row };
}

const tokens = (r) => r.input_tokens + r.output_tokens + r.cache_read_tokens + r.cache_write_tokens;
const DAY = 86400000;

// Monday 00:00 UTC of the week that contains `ms`.
export const weekStart = (ms) => { const d = new Date(ms); d.setUTCHours(0, 0, 0, 0); return d.getTime() - ((d.getUTCDay() + 6) % 7) * DAY; };

const sum = (rows) => rows.reduce((a, r) => ({ tokens: a.tokens + tokens(r), cost: a.cost + r.cost_usd, runs: a.runs + 1,
  input: a.input + r.input_tokens, output: a.output + r.output_tokens, cache_read: a.cache_read + r.cache_read_tokens, cache_write: a.cache_write + r.cache_write_tokens }),
  { tokens: 0, cost: 0, runs: 0, input: 0, output: 0, cache_read: 0, cache_write: 0 });
const change = (a, b) => (b ? (a - b) / b : null); // null when there is no last week to compare with
const share = (a, b) => (b ? a / b : 0);

function groupBy(rows, key, total) {
  const m = new Map();
  for (const r of rows) { const k = key(r); if (!m.has(k)) m.set(k, []); m.get(k).push(r); }
  return [...m].map(([name, rs]) => { const s = sum(rs); return { name, tokens: s.tokens, cost: s.cost, runs: s.runs, share: share(s.tokens, total) }; })
    .sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name));
}

// rows: usage rows (parseRecord output shape) from at least the last 8 weeks. now: ms.
export function summarize(rows, now = Date.now()) {
  const ws = weekStart(now), lw = ws - 7 * DAY;
  const wk = (r) => Date.parse(r.time);
  const cur = rows.filter((r) => wk(r) >= ws && wk(r) < ws + 7 * DAY);
  const prev = rows.filter((r) => wk(r) >= lw && wk(r) < ws);
  const c = sum(cur), p = sum(prev);
  const wasted = (set) => sum(cur.filter((r) => set.has(norm(r.outcome))));
  const wf = wasted(FAILED), wn = wasted(NO_CHANGE);
  const tickets = groupBy(cur.filter((r) => /^[A-Za-z]+-\d+$/.test(r.ticket || '')), (r) => r.ticket.toUpperCase(), c.tokens)
    .sort((a, b) => b.cost - a.cost || b.tokens - a.tokens).slice(0, 5)
    .map((t) => ({ ...t, url: 'https://linear.app/koenv/issue/' + t.name }));
  const trend = [];
  for (let i = 7; i >= 0; i--) {
    const s = ws - i * 7 * DAY;
    const t = sum(rows.filter((r) => wk(r) >= s && wk(r) < s + 7 * DAY));
    trend.push({ week_start: new Date(s).toISOString().slice(0, 10), tokens: t.tokens, cost: t.cost, runs: t.runs });
  }
  const withPlan = rows.filter((r) => r.plan_session_pct != null || r.plan_week_pct != null).sort((a, b) => b.time.localeCompare(a.time))[0];
  return {
    empty: rows.length === 0,
    week_start: new Date(ws).toISOString().slice(0, 10),
    this_week: c, last_week: p,
    change: { tokens: change(c.tokens, p.tokens), cost: change(c.cost, p.cost), runs: change(c.runs, p.runs) },
    by_agent: groupBy(cur, (r) => r.agent, c.tokens),
    by_repo: groupBy(cur, (r) => r.repo || 'unknown', c.tokens),
    tickets,
    wasted: {
      failed: { runs: wf.runs, tokens: wf.tokens, cost: wf.cost }, no_change: { runs: wn.runs, tokens: wn.tokens, cost: wn.cost },
      tokens: wf.tokens + wn.tokens, cost: wf.cost + wn.cost, runs: wf.runs + wn.runs,
      share: share(wf.tokens + wn.tokens, c.tokens), runs_share: share(wf.runs + wn.runs, c.runs),
    },
    trend,
    plan: withPlan ? { session_pct: withPlan.plan_session_pct, week_pct: withPlan.plan_week_pct, at: withPlan.time } : null,
  };
}
