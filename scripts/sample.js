// Sample usage records. `node scripts/sample.js [url]` sends them to a local `npm run dev` (default
// http://localhost:8787) with the dummy ingest secret; tests use sampleRecords() too.
const { INGEST_SECRET } = require('./keys');

const DAY = 86400000;
function sampleRecords(now = Date.now(), tag = 'sample') {
  const agents = [['builder', 'foreman', 'success'], ['reviewer', 'foreman', 'success'], ['fix round', 'backpack', 'no_changes'],
    ['log scout', 'factory', 'success'], ['issue writer', 'feast', 'success'], ['builder', 'feast', 'failed']];
  const out = [];
  for (let d = 0; d < 56; d += 2) {
    agents.forEach(([agent, repo, outcome], i) => {
      const n = (d + 1) * (i + 2);
      out.push({ ticket: 'KV-' + (90 + ((d / 2 + i) % 9)), agent, repo, run_url: `https://github.com/koenv/${repo}/actions/runs/${tag}-${d}-${i}`, outcome,
        input_tokens: 2000 * n, output_tokens: 500 * n, cache_read_tokens: 40000 * n, cache_write_tokens: 3000 * n, turns: 5 + i, duration_ms: 60000 * (i + 1),
        model: 'claude-sonnet-5-5', cost_usd: Math.round(n * 12) / 100, time: new Date(now - d * DAY - i * 3600000).toISOString(),
        ...(d === 0 && i === 0 ? { plan_session_pct: 42, plan_week_pct: 18 } : {}) });
    });
  }
  return out;
}

// Sample ticket records: about 3 per week for 9 weeks, mixed status, delivery, origin and source.
function sampleTicketRecords(now = Date.now(), tag = 0) {
  const origins = ['human', 'agent', 'agent'], sources = ['linear', 'scout', 'health', 'reviewer_follow_up', 'deps'];
  const projects = ['Foreman', 'Backpack', 'Feast'], cats = ['review_escalated', 'workflow_change', 'manual_task'];
  const out = [];
  for (let i = 0; i < 27; i++) {
    const created = now - (i * 2.3 + 0.5) * DAY, done = created + (1 + (i % 4)) * DAY, status = i % 9 === 4 ? 'Canceled' : i % 9 === 7 ? 'Duplicate' : 'Done';
    const human = i % 3 === 0;
    out.push({ ticket: 'KV-' + (200 + i + tag), title: 'Sample ticket ' + i, project: projects[i % 3], repo: 'kmverburg/' + projects[i % 3].toLowerCase(), status,
      created_at: new Date(created).toISOString(), completed_at: done <= now ? new Date(done).toISOString() : null,
      origin: origins[i % 3], source: sources[i % 5], delivery: human ? 'human_involved' : 'autonomous', manual: false,
      agent_ready_at: new Date(created + 3600000).toISOString(), lead_time_seconds: (1 + (i % 4)) * 86400 - 3600, fix_rounds: i % 4 === 3 ? 2 : i % 4 === 1 ? 1 : 0, limit_hit: i % 9 === 8,
      escalations: human ? [{ category: cats[i % 3], count: 1 }] : [], failures: i % 5 === 0 ? [{ cause: 'timeout', count: 1 }, { cause: 'build_failed', count: 2 }] : [],
      updated_at: new Date(Math.min(done, now)).toISOString() });
  }
  return out;
}
module.exports = { sampleRecords, sampleTicketRecords };

if (require.main === module) {
  const base = process.argv[2] || 'http://localhost:8787';
  const send = (path, data) => fetch(base + path, { method: 'POST', headers: { Authorization: 'Bearer ' + INGEST_SECRET, 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
    .then(async (r) => console.log(path, r.status, await r.text()), (e) => { console.error(e.message); process.exit(1); });
  send('/api/usage', sampleRecords()).then(() => send('/api/ticket-records', sampleTicketRecords()));
}
