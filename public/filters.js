// Filter, sort and summary logic for both screens. Pure functions, no DOM: the page (index.html) loads this as a
// plain script (global `Filters`) and tests/filters.spec.js loads it with require().
(function (root) {
  const DAY = 86400000;
  const FAILED = new Set(['failed', 'failure', 'error', 'timeout', 'cancelled']);
  const NO_CHANGE = new Set(['no_change', 'no_changes', 'nothing_changed', 'unchanged']);
  const normOutcome = (o) => String(o || '').toLowerCase().replace(/[\s-]+/g, '_');
  const lower = (s) => String(s || '').toLowerCase();
  const tokens = (r) => (r.input_tokens || 0) + (r.output_tokens || 0) + (r.cache_read_tokens || 0) + (r.cache_write_tokens || 0);
  const ms = (s) => (s ? Date.parse(s) : NaN);
  const day = (t) => new Date(t).toISOString().slice(0, 10);
  const weekStart = (t) => { const d = new Date(t); d.setUTCHours(0, 0, 0, 0); return d.getTime() - ((d.getUTCDay() + 6) % 7) * DAY; };
  const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

  const RANGES = ['7d', '30d', '90d', 'all', 'custom'];
  const USAGE_DEFAULT = { range: '30d', from: '', to: '', agent: '', repo: '', ticket: '', sort: 'cost', dir: 'desc' };
  const PERF_DEFAULT = { range: '30d', from: '', to: '', project: '', origin: '', delivery: '', status: '', sort: 'completed', dir: 'desc' };
  const USAGE_SORTS = ['cost', 'tokens', 'runs', 'name'];
  const PERF_SORTS = ['completed', 'lead', 'fix', 'ticket'];

  // ---- URL state: ?view=performance&range=7d&agent=builder&p_project=foreman ... (only non-default values) ----
  const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s));
  function readFilters(q, prefix, def, sorts) {
    const f = { ...def }, get = (k) => (q.get(prefix + k) || '').slice(0, 100);
    for (const k of Object.keys(def)) if (k !== 'range' && k !== 'from' && k !== 'to' && k !== 'sort' && k !== 'dir') f[k] = get(k);
    const r = get('range'); if (RANGES.includes(r)) f.range = r;
    for (const k of ['from', 'to']) { const v = get(k); if (isDate(v)) f[k] = v; }
    if (f.range !== 'custom' && (f.from || f.to)) f.range = 'custom'; // dates in the address mean a custom range
    const s = get('sort'); if (sorts.includes(s)) f.sort = s;
    const d = get('dir'); if (d === 'asc' || d === 'desc') f.dir = d;
    return f;
  }
  function parseState(search, hash) {
    const q = new URLSearchParams(search || '');
    const view = q.get('view') === 'performance' || hash === '#performance' ? 'performance' : 'usage';
    return { view, usage: readFilters(q, '', USAGE_DEFAULT, USAGE_SORTS), perf: readFilters(q, 'p_', PERF_DEFAULT, PERF_SORTS) };
  }
  function buildQuery(state) {
    const q = new URLSearchParams();
    if (state.view === 'performance') q.set('view', 'performance');
    for (const [f, def, prefix] of [[state.usage, USAGE_DEFAULT, ''], [state.perf, PERF_DEFAULT, 'p_']]) {
      for (const k of Object.keys(def)) {
        if ((k === 'from' || k === 'to') && f.range !== 'custom') continue;
        if (f[k] !== def[k] && f[k] !== '') q.set(prefix + k, f[k]);
      }
    }
    const s = q.toString();
    return s ? '?' + s : '';
  }

  // ---- date range ----
  // {from, to} in ms; null = open. Custom dates are whole UTC days, `to` inclusive.
  function rangeBounds(f, now) {
    if (f.range === 'all') return { from: null, to: null };
    if (f.range === 'custom') {
      const a = isDate(f.from) ? Date.parse(f.from) : null, b = isDate(f.to) ? Date.parse(f.to) + DAY : null;
      return { from: a, to: b };
    }
    const n = parseInt(f.range, 10) || 30;
    return { from: now - n * DAY, to: null };
  }
  const inRange = (t, b) => Number.isFinite(t) && (b.from == null || t >= b.from) && (b.to == null || t < b.to);

  // ---- usage ----
  function filterRuns(rows, f, now = Date.now()) {
    const b = rangeBounds(f, now), tk = lower(f.ticket).trim();
    return rows.filter((r) => inRange(ms(r.time), b)
      && (!f.agent || r.agent === f.agent)
      && (!f.repo || (r.repo || 'unknown') === f.repo)
      && (!tk || lower(r.ticket).includes(tk)));
  }
  const sumRuns = (rs) => rs.reduce((a, r) => {
    a.tokens += tokens(r); a.cost += r.cost_usd || 0; a.runs++;
    a.input += r.input_tokens || 0; a.output += r.output_tokens || 0; a.cache_read += r.cache_read_tokens || 0; a.cache_write += r.cache_write_tokens || 0;
    return a;
  }, { tokens: 0, cost: 0, runs: 0, input: 0, output: 0, cache_read: 0, cache_write: 0 });
  const share = (a, b) => (b ? a / b : 0);
  function group(rows, key, total) {
    const m = new Map();
    for (const r of rows) { const k = key(r); if (!m.has(k)) m.set(k, []); m.get(k).push(r); }
    return [...m].map(([name, rs]) => { const s = sumRuns(rs); return { name, tokens: s.tokens, cost: s.cost, runs: s.runs, share: share(s.tokens, total) }; });
  }
  function sortList(list, key, dir, fields) {
    const get = fields[key] || fields[Object.keys(fields)[0]], sign = dir === 'asc' ? 1 : -1;
    return [...list].sort((a, b) => {
      const x = get(a), y = get(b);
      if (x == null && y == null) return 0;
      if (x == null) return 1; // missing values always last
      if (y == null) return -1;
      return (typeof x === 'string' ? x.localeCompare(y) : x - y) * sign || String(a.name || a.ticket).localeCompare(String(b.name || b.ticket));
    });
  }
  const USAGE_FIELDS = { cost: (g) => g.cost, tokens: (g) => g.tokens, runs: (g) => g.runs, name: (g) => g.name };
  // Buckets for the trend chart: days up to 35 days, otherwise weeks (Monday). Empty buckets are kept.
  function buckets(from, to) {
    const daily = to - from <= 35 * DAY, out = [];
    let t = daily ? Math.floor(from / DAY) * DAY : weekStart(from);
    for (; t <= to && out.length < 400; t += daily ? DAY : 7 * DAY) out.push(t);
    return { daily, starts: out };
  }
  function trendOf(rows, from, to, valueOf, now) {
    if (!rows.length && from == null) return { daily: false, points: [] };
    const lo = from != null ? from : Math.min(...rows.map((r) => valueOf.time(r)).filter(Number.isFinite));
    const hi = to != null ? Math.min(to - 1, now + DAY) : now;
    const { daily, starts } = buckets(lo, hi), step = daily ? DAY : 7 * DAY;
    return { daily, points: starts.map((s) => ({ start: day(s), rows: rows.filter((r) => { const t = valueOf.time(r); return t >= s && t < s + step; }) })) };
  }
  // rows: already filtered runs. f: the filters (for sort and the chart range).
  function summarizeRuns(rows, f, now = Date.now()) {
    const total = sumRuns(rows), b = rangeBounds(f, now);
    const wasted = (set) => sumRuns(rows.filter((r) => set.has(normOutcome(r.outcome))));
    const wf = wasted(FAILED), wn = wasted(NO_CHANGE);
    const tickets = group(rows.filter((r) => /^[A-Za-z]+-\d+$/.test(r.ticket || '')), (r) => r.ticket.toUpperCase(), total.tokens)
      .map((t) => ({ ...t, url: 'https://linear.app/koenv/issue/' + t.name }));
    const tr = trendOf(rows, b.from, b.to, { time: (r) => ms(r.time) }, now);
    return {
      total,
      by_agent: sortList(group(rows, (r) => r.agent, total.tokens), f.sort, f.dir, USAGE_FIELDS),
      by_repo: sortList(group(rows, (r) => r.repo || 'unknown', total.tokens), f.sort, f.dir, USAGE_FIELDS),
      tickets: sortList(tickets, f.sort, f.dir, USAGE_FIELDS),
      wasted: { failed: { runs: wf.runs, tokens: wf.tokens }, no_change: { runs: wn.runs, tokens: wn.tokens },
        tokens: wf.tokens + wn.tokens, cost: wf.cost + wn.cost, runs: wf.runs + wn.runs, share: share(wf.tokens + wn.tokens, total.tokens), runs_share: share(wf.runs + wn.runs, total.runs) },
      trend: { daily: tr.daily, points: tr.points.map((p) => { const s = sumRuns(p.rows); return { start: p.start, tokens: s.tokens, cost: s.cost, runs: s.runs }; }) },
    };
  }
  // Latest plan percentages reported in any run (not affected by the filters).
  function latestPlan(rows) {
    let best = null;
    for (const r of rows) if ((r.plan_session_pct != null || r.plan_week_pct != null) && (!best || r.time > best.time)) best = r;
    return best ? { session_pct: best.plan_session_pct, week_pct: best.plan_week_pct, at: best.time } : null;
  }
  const distinct = (rows, get) => [...new Set(rows.map(get).filter(Boolean))].sort((a, b) => a.localeCompare(b));

  // ---- tickets (performance) ----
  const list = (v) => { if (Array.isArray(v)) return v; try { const x = JSON.parse(v || '[]'); return Array.isArray(x) ? x : []; } catch { return []; } };
  // The date a ticket is placed on for the range: when it closed, otherwise when it was created.
  const ticketTime = (r) => { const c = ms(r.completed_at); return Number.isFinite(c) ? c : ms(r.created_at); };
  const statusOf = (r) => lower(r.status);
  function filterTickets(rows, f, now = Date.now()) {
    const b = rangeBounds(f, now);
    return rows.filter((r) => inRange(ticketTime(r), b)
      && (!f.project || (r.project || 'unknown') === f.project)
      && (!f.origin || (f.origin === 'none' ? !r.origin : r.origin === f.origin))
      && (!f.delivery || (f.delivery === 'none' ? !r.delivery : r.delivery === f.delivery))
      && (!f.status || statusOf(r) === lower(f.status)));
  }
  const TICKET_FIELDS = { completed: (r) => ticketTime(r), lead: (r) => (r.lead_time_seconds == null ? null : r.lead_time_seconds), fix: (r) => r.fix_rounds || 0, ticket: (r) => r.ticket };
  const tally = (rows, get) => {
    const m = new Map();
    for (const r of rows) for (const [k, n] of get(r)) m.set(k, (m.get(k) || 0) + n);
    return [...m].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  };
  const countsOf = (field, key) => (r) => list(r[field]).map((e) => [String(e[key] || 'unknown'), Number(e.count) || 0]).filter((e) => e[1] > 0);
  function summarizeTickets(rows, f, now = Date.now()) {
    const b = rangeBounds(f, now);
    const done = rows.filter((r) => statusOf(r) === 'done' && Number.isFinite(ms(r.completed_at)));
    const other = rows.filter((r) => ['canceled', 'cancelled', 'duplicate'].includes(statusOf(r)));
    const withDelivery = done.filter((r) => r.delivery);
    const auto = withDelivery.filter((r) => r.delivery === 'autonomous');
    const leads = done.map((r) => r.lead_time_seconds).filter((x) => x != null);
    const tr = trendOf(done, b.from, b.to, { time: (r) => ms(r.completed_at) }, now);
    const slow = done.filter((r) => r.lead_time_seconds != null).sort((a, c) => c.lead_time_seconds - a.lead_time_seconds)[0];
    const row = (r) => ({ ticket: r.ticket, title: r.title, url: r.url || 'https://linear.app/koenv/issue/' + r.ticket, project: r.project, status: r.status, origin: r.origin, delivery: r.delivery,
      lead_time_seconds: r.lead_time_seconds, fix_rounds: r.fix_rounds || 0, limit_hit: !!r.limit_hit, completed_at: r.completed_at, created_at: r.created_at,
      categories: list(r.escalations).map((e) => e.category) });
    return {
      total: rows.length,
      finished: { done: done.length, other: other.length, canceled: other.filter((r) => statusOf(r) !== 'duplicate').length, duplicate: other.filter((r) => statusOf(r) === 'duplicate').length },
      trend: { daily: tr.daily, points: tr.points.map((p) => ({ start: p.start, count: p.rows.length,
        share: p.rows.filter((r) => r.delivery).length ? p.rows.filter((r) => r.delivery === 'autonomous').length / p.rows.filter((r) => r.delivery).length : null,
        median_seconds: median(p.rows.map((r) => r.lead_time_seconds).filter((x) => x != null)) })) },
      without_koen: { share: withDelivery.length ? auto.length / withDelivery.length : null, autonomous: auto.length, with_delivery: withDelivery.length },
      lead_time: { median_seconds: median(leads), slowest: slow ? { ticket: slow.ticket, seconds: slow.lead_time_seconds } : null },
      fix_rounds: { average: done.length ? done.reduce((a, r) => a + (r.fix_rounds || 0), 0) / done.length : null, needed_fix: done.filter((r) => r.fix_rounds > 0).length,
        limit_hit: done.filter((r) => r.limit_hit).length, finished: done.length },
      by_origin: tally(rows, (r) => [[r.origin || 'unknown', 1]]), by_source: tally(rows, (r) => [[r.source || 'unknown', 1]]).slice(0, 5),
      by_project: tally(rows, (r) => [[r.project || 'unknown', 1]]),
      escalations: tally(rows, countsOf('escalations', 'category')).slice(0, 5), failures: tally(rows, countsOf('failures', 'cause')).slice(0, 5),
      failed_runs: tally(rows, countsOf('failures', 'cause')).reduce((a, x) => a + x.count, 0),
      human_involved: sortList(rows.filter((r) => r.delivery === 'human_involved').map(row), 'completed', 'desc', TICKET_FIELDS).slice(0, 10),
      list: sortList(rows.map(row), f.sort, f.dir, { completed: (r) => ticketTime({ completed_at: r.completed_at, created_at: r.created_at }), lead: (r) => r.lead_time_seconds, fix: (r) => r.fix_rounds, ticket: (r) => r.ticket }),
    };
  }

  root.Filters = { DAY, RANGES, USAGE_DEFAULT, PERF_DEFAULT, USAGE_SORTS, PERF_SORTS, parseState, buildQuery, rangeBounds, filterRuns, summarizeRuns, latestPlan,
    filterTickets, summarizeTickets, distinct, sortList };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.Filters;
})(typeof globalThis !== 'undefined' ? globalThis : this);
