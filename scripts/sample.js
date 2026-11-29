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
module.exports = { sampleRecords };

if (require.main === module) {
  const url = (process.argv[2] || 'http://localhost:8787') + '/api/usage';
  fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + INGEST_SECRET, 'Content-Type': 'application/json' }, body: JSON.stringify(sampleRecords()) })
    .then(async (r) => console.log(r.status, await r.text()), (e) => { console.error(e.message); process.exit(1); });
}
