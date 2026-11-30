// Ticket records: validation of what the factory pushes, and the numbers for the performance screens (pure functions).
import { weekStart } from './usage.js';

const DAY = 86400000;
const str = (v, n) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);
const int = (v) => (Number.isFinite(v) && v >= 0 ? Math.round(v) : null);
const date = (v) => { const t = typeof v === 'string' ? Date.parse(v) : NaN; return Number.isFinite(t) ? new Date(t).toISOString() : null; };

// A list of {key, count} -> a clean list, or null when it is malformed.
function counts(v, key) {
  if (v == null) return [];
  if (!Array.isArray(v) || v.length > 100) return null;
  const out = [];
  for (const e of v) {
    const name = e && typeof e === 'object' ? str(e[key], 100) : null, n = e && typeof e === 'object' ? int(e.count) : null;
    if (!name || n === null) return null;
    out.push({ [key]: name, count: n });
  }
  return out;
}

// One record -> a row, or an error text. Only the contract fields are kept; unknown fields are dropped.
export function parseTicketRecord(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return { error: 'record must be an object' };
  const ticket = str(r.ticket, 50), status = str(r.status, 50);
  if (!ticket || !/^[A-Za-z]+-\d+$/.test(ticket)) return { error: 'ticket is required (like KV-96)' };
  if (!status) return { error: 'status is required' };
  const created_at = date(r.created_at), updated_at = date(r.updated_at);
  if (!created_at) return { error: 'created_at must be an ISO date' };
  if (!updated_at) return { error: 'updated_at must be an ISO date' };
  const row = { ticket: ticket.toUpperCase(), title: str(r.title, 200), url: str(r.url, 500), project: str(r.project, 100), repo: str(r.repo, 100), status, created_at, updated_at };
  for (const k of ['completed_at', 'agent_ready_at']) {
    row[k] = r[k] == null ? null : date(r[k]);
    if (r[k] != null && !row[k]) return { error: k + ' must be an ISO date or null' };
  }
  row.origin = r.origin == null ? null : r.origin;
  if (row.origin !== null && row.origin !== 'human' && row.origin !== 'agent') return { error: 'origin must be human, agent or null' };
  row.delivery = r.delivery == null ? null : r.delivery;
  if (row.delivery !== null && row.delivery !== 'autonomous' && row.delivery !== 'human_involved') return { error: 'delivery must be autonomous, human_involved or null' };
  row.source = r.source == null ? null : str(r.source, 50);
  if (r.source != null && typeof r.source !== 'string') return { error: 'source must be text' };
  for (const k of ['manual', 'limit_hit']) {
    if (r[k] != null && typeof r[k] !== 'boolean') return { error: k + ' must be true or false' };
    row[k] = r[k] ? 1 : 0;
  }
  row.lead_time_seconds = r.lead_time_seconds == null ? null : int(r.lead_time_seconds);
  if (r.lead_time_seconds != null && row.lead_time_seconds === null) return { error: 'lead_time_seconds must be a number >= 0 or null' };
  row.fix_rounds = r.fix_rounds == null ? 0 : int(r.fix_rounds);
  if (row.fix_rounds === null) return { error: 'fix_rounds must be a number >= 0' };
  const esc = counts(r.escalations, 'category'), fail = counts(r.failures, 'cause');
  if (!esc) return { error: 'escalations must be a list of {category, count}' };
  if (!fail) return { error: 'failures must be a list of {cause, count}' };
  row.escalations = JSON.stringify(esc); row.failures = JSON.stringify(fail);
  return { row };
}

const list = (s) => { try { const v = JSON.parse(s || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };
const time = (s) => (s ? Date.parse(s) : NaN);
const norm = (s) => String(s || '').toLowerCase();
const url = (t) => 'https://linear.app/koenv/issue/' + t;
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const change = (a, b) => (b ? (a - b) / b : null);
const top = (map, n = 5) => [...map].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)).slice(0, n);
const tally = (m, k, n = 1) => m.set(k, (m.get(k) || 0) + n);

// rows: ticket_records rows (parseTicketRecord output shape) from the last 9 weeks. now: ms.
export function insights(rows, now = Date.now()) {
  const ws = weekStart(now), lw = ws - 7 * DAY;
  const inWeek = (t, s) => t >= s && t < s + 7 * DAY;
  const done = rows.filter((r) => norm(r.status) === 'done' && Number.isFinite(time(r.completed_at)));
  const finishedIn = (s) => done.filter((r) => inWeek(time(r.completed_at), s));
  const weeks = []; // oldest first, 8 weeks ending with this one
  for (let i = 7; i >= 0; i--) weeks.push(ws - i * 7 * DAY);
  const label = (s) => new Date(s).toISOString().slice(0, 10);
  const cur = finishedIn(ws), prev = finishedIn(lw);
  // Closed without being done: counted by the day it closed (or last changed).
  const closedAt = (r) => time(r.completed_at || r.updated_at);
  const closed = (names) => rows.filter((r) => names.includes(norm(r.status)) && inWeek(closedAt(r), ws)).length;

  const delivered = (rs) => rs.filter((r) => r.delivery === 'autonomous' || r.delivery === 'human_involved');
  const shareOf = (rs) => { const d = delivered(rs); return { autonomous: d.filter((r) => r.delivery === 'autonomous').length, total: d.length }; };
  const wk = shareOf(cur);
  const human = done.filter((r) => r.delivery === 'human_involved').sort((a, b) => time(b.completed_at) - time(a.completed_at)).slice(0, 5)
    .map((r) => ({ ticket: r.ticket, title: r.title || null, url: url(r.ticket), completed_at: r.completed_at, categories: list(r.escalations).map((e) => e.category) }));

  const created = rows.filter((r) => inWeek(time(r.created_at), ws));
  const byField = (f) => { const m = new Map(); for (const r of created) tally(m, r[f] || 'unknown'); return top(m, 20); };

  const leads = (rs) => rs.filter((r) => r.lead_time_seconds != null);
  const lc = leads(cur);
  const slowest = lc.reduce((a, r) => (!a || r.lead_time_seconds > a.lead_time_seconds ? r : a), null);

  // Escalations and failures belong to the week the ticket closed (or last changed while open).
  const active = rows.filter((r) => inWeek(closedAt(r), ws));
  const esc = new Map(), fail = new Map();
  let failedRuns = 0;
  for (const r of active) {
    for (const e of list(r.escalations)) tally(esc, e.category, e.count);
    for (const f of list(r.failures)) { tally(fail, f.cause, f.count); failedRuns += f.count; }
  }
  const proj = new Map();
  for (const r of cur) tally(proj, r.project || 'none');

  return {
    empty: rows.length === 0,
    week_start: label(ws),
    finished: {
      this_week: cur.length, last_week: prev.length, change: change(cur.length, prev.length),
      canceled: closed(['canceled', 'cancelled']), duplicate: closed(['duplicate']),
      trend: weeks.map((s) => ({ week_start: label(s), count: finishedIn(s).length })),
    },
    without_koen: {
      autonomous: wk.autonomous, with_delivery: wk.total, share: wk.total ? wk.autonomous / wk.total : null,
      trend: weeks.map((s) => { const x = shareOf(finishedIn(s)); return { week_start: label(s), autonomous: x.autonomous, with_delivery: x.total, share: x.total ? x.autonomous / x.total : null }; }),
      human_involved: human,
    },
    ideas: { created: created.length, by_origin: byField('origin'), by_source: byField('source') },
    lead_time: {
      count: lc.length, median_seconds: median(lc.map((r) => r.lead_time_seconds)),
      slowest: slowest ? { ticket: slowest.ticket, url: url(slowest.ticket), seconds: slowest.lead_time_seconds } : null,
      trend: weeks.map((s) => { const l = leads(finishedIn(s)); return { week_start: label(s), median_seconds: median(l.map((r) => r.lead_time_seconds)), slowest_seconds: l.length ? Math.max(...l.map((r) => r.lead_time_seconds)) : null }; }),
    },
    fix_rounds: {
      finished: cur.length, average: cur.length ? cur.reduce((a, r) => a + r.fix_rounds, 0) / cur.length : null,
      needed_fix: cur.filter((r) => r.fix_rounds > 0).length, limit_hit: cur.filter((r) => r.limit_hit).length,
    },
    escalations: top(esc),
    failures: { runs: failedRuns, top: top(fail) },
    by_project: top(proj, 20),
  };
}
