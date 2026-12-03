const { test, expect, login } = require('./helpers');
const { INGEST_SECRET } = require('../scripts/keys');
const { sampleRecords, sampleTicketRecords } = require('../scripts/sample');
const F = require('../public/filters.js');

const auth = { Authorization: 'Bearer ' + INGEST_SECRET };
const NOW = Date.parse('2026-06-17T12:00:00Z'); // a Wednesday
const DAY = 86400000;
const run = (o = {}) => ({ run_url: 'u' + Math.random(), agent: 'builder', ticket: 'KV-1', repo: 'foreman', outcome: 'success', input_tokens: 1, output_tokens: 2,
  cache_read_tokens: 3, cache_write_tokens: 4, cost_usd: 0.5, time: new Date(NOW - DAY).toISOString(), ...o });
const ticket = (o = {}) => ({ ticket: 'KV-1', title: 't', project: 'Foreman', status: 'Done', created_at: new Date(NOW - 5 * DAY).toISOString(), completed_at: new Date(NOW - DAY).toISOString(),
  origin: 'agent', delivery: 'autonomous', lead_time_seconds: 3600, fix_rounds: 0, limit_hit: 0, escalations: '[]', failures: '[]', updated_at: new Date(NOW).toISOString(), ...o });
const f = (o) => ({ ...F.USAGE_DEFAULT, ...o });
const pf = (o) => ({ ...F.PERF_DEFAULT, ...o });

test.describe('filter state in the address', () => {
  test('defaults give an empty query; non-default values round-trip', () => {
    expect(F.buildQuery(F.parseState('', ''))).toBe('');
    const s = F.parseState('?view=performance&range=7d&agent=builder&ticket=KV-9&sort=tokens&dir=asc&p_project=Foreman&p_origin=agent&p_sort=lead', '');
    expect(s.view).toBe('performance');
    expect(s.usage).toMatchObject({ range: '7d', agent: 'builder', ticket: 'KV-9', sort: 'tokens', dir: 'asc' });
    expect(s.perf).toMatchObject({ range: '30d', project: 'Foreman', origin: 'agent', sort: 'lead' });
    expect(F.parseState(F.buildQuery(s), '')).toEqual(s);
  });
  test('ignores unknown ranges, sorts and bad dates; custom range keeps its dates; old #performance link works', () => {
    const s = F.parseState('?range=bogus&sort=evil&from=nope&p_from=2026-01-02&p_to=2026-02-03', '#performance');
    expect(s.view).toBe('performance');
    expect(s.usage).toMatchObject({ range: '30d', sort: 'cost', from: '' });
    expect(s.perf).toMatchObject({ range: 'custom', from: '2026-01-02', to: '2026-02-03' });
    expect(F.buildQuery(s)).toContain('p_range=custom');
    expect(F.parseState(F.buildQuery(s), '').perf).toEqual(s.perf);
  });
  test('dates are dropped from the query unless the range is custom', () => {
    expect(F.buildQuery({ view: 'usage', usage: f({ from: '2026-01-01' }), perf: pf() })).toBe('');
  });
});

test.describe('date ranges', () => {
  test('presets, all, and custom (inclusive, UTC days)', () => {
    expect(F.rangeBounds(f({ range: '7d' }), NOW)).toEqual({ from: NOW - 7 * DAY, to: null });
    expect(F.rangeBounds(f({ range: '90d' }), NOW).from).toBe(NOW - 90 * DAY);
    expect(F.rangeBounds(f({ range: 'all' }), NOW)).toEqual({ from: null, to: null });
    expect(F.rangeBounds(f({ range: 'custom', from: '2026-06-01', to: '2026-06-02' }), NOW)).toEqual({ from: Date.parse('2026-06-01'), to: Date.parse('2026-06-03') });
    expect(F.rangeBounds(f({ range: 'custom', from: '2026-06-01' }), NOW).to).toBeNull();
  });
});

test.describe('usage filters', () => {
  const rows = [
    run({ agent: 'builder', repo: 'foreman', ticket: 'KV-1', time: new Date(NOW - 2 * DAY).toISOString() }),
    run({ agent: 'reviewer', repo: 'foreman', ticket: 'KV-1', time: new Date(NOW - 10 * DAY).toISOString() }),
    run({ agent: 'builder', repo: null, ticket: 'KV-22', time: new Date(NOW - 40 * DAY).toISOString() }),
    run({ agent: 'scout', repo: 'feast', ticket: null, time: new Date(NOW - 100 * DAY).toISOString() }),
  ];
  const n = (o) => F.filterRuns(rows, f(o), NOW).length;
  test('date range', () => { expect(n({ range: '7d' })).toBe(1); expect(n({ range: '30d' })).toBe(2); expect(n({ range: '90d' })).toBe(3); expect(n({ range: 'all' })).toBe(4); });
  test('custom range', () => {
    const d = (x) => new Date(NOW - x * DAY).toISOString().slice(0, 10);
    expect(n({ range: 'custom', from: d(11), to: d(2) })).toBe(2);
    expect(n({ range: 'custom', to: d(40) })).toBe(2); // open start
  });
  test('agent, app (missing repo is "unknown"), ticket (case-insensitive substring)', () => {
    expect(n({ range: 'all', agent: 'builder' })).toBe(2);
    expect(n({ range: 'all', repo: 'unknown' })).toBe(1);
    expect(n({ range: 'all', repo: 'foreman', agent: 'reviewer' })).toBe(1);
    expect(n({ range: 'all', ticket: 'kv-2' })).toBe(1);
    expect(n({ range: 'all', ticket: 'KV-1' })).toBe(2);
    expect(n({ range: 'all', agent: 'nobody' })).toBe(0);
  });
  test('options come from the data', () => {
    expect(F.distinct(rows, (r) => r.agent)).toEqual(['builder', 'reviewer', 'scout']);
  });
  test('totals, groups, wasted and trend follow the filtered rows', () => {
    const all = [run({ cost_usd: 1 }), run({ cost_usd: 3, outcome: 'failed', agent: 'reviewer', ticket: 'KV-2' }), run({ cost_usd: 2, outcome: 'no_changes', ticket: 'KV-2' })];
    const s = F.summarizeRuns(all, f({ range: '7d' }), NOW);
    expect(s.total).toMatchObject({ runs: 3, tokens: 30, cost: 6 });
    expect(s.wasted).toMatchObject({ runs: 2, tokens: 20, failed: { runs: 1 }, no_change: { runs: 1 } });
    expect(s.by_agent.map((g) => g.name).sort()).toEqual(['builder', 'reviewer']);
    expect(s.tickets[0]).toMatchObject({ name: 'KV-2', cost: 5, url: 'https://linear.app/koenv/issue/KV-2' }); // cost desc by default
    expect(s.trend.daily).toBe(true);
    expect(s.trend.points.reduce((a, p) => a + p.runs, 0)).toBe(3);
    const s2 = F.summarizeRuns(F.filterRuns(all, f({ agent: 'reviewer' }), NOW), f({ agent: 'reviewer' }), NOW);
    expect(s2.total.runs).toBe(1); expect(s2.wasted.share).toBe(1);
  });
  test('empty selection gives zero totals without NaN', () => {
    const s = F.summarizeRuns([], f({ range: '7d' }), NOW);
    expect(s.total).toMatchObject({ runs: 0, tokens: 0, cost: 0 }); expect(s.wasted.share).toBe(0); expect(s.tickets).toEqual([]);
  });
  test('trend uses weeks for long ranges and covers the whole range', () => {
    const s = F.summarizeRuns(F.filterRuns(rows, f({ range: '90d' }), NOW), f({ range: '90d' }), NOW);
    expect(s.trend.daily).toBe(false);
    expect(s.trend.points.reduce((a, p) => a + p.runs, 0)).toBe(3);
    expect(s.trend.points[0].start <= new Date(NOW - 90 * DAY).toISOString().slice(0, 10)).toBe(true);
  });
  test('sorting: by key and direction, missing values last, ties by name', () => {
    const list = [{ name: 'b', cost: 1, tokens: 9 }, { name: 'a', cost: 1, tokens: 1 }, { name: 'c', cost: 5, tokens: 5 }];
    const fields = { cost: (g) => g.cost, tokens: (g) => g.tokens, name: (g) => g.name };
    expect(F.sortList(list, 'cost', 'desc', fields).map((g) => g.name)).toEqual(['c', 'a', 'b']);
    expect(F.sortList(list, 'tokens', 'asc', fields).map((g) => g.name)).toEqual(['a', 'c', 'b']);
    expect(F.sortList(list, 'name', 'asc', fields).map((g) => g.name)).toEqual(['a', 'b', 'c']);
    expect(F.sortList([{ name: 'x', cost: null }, { name: 'y', cost: 1 }], 'cost', 'asc', fields).map((g) => g.name)).toEqual(['y', 'x']);
    expect(F.sortList([{ name: 'x', cost: null }, { name: 'y', cost: 1 }], 'cost', 'desc', fields).map((g) => g.name)).toEqual(['y', 'x']);
  });
  test('latest plan values ignore the filters', () => {
    expect(F.latestPlan([run(), run({ plan_week_pct: 10, time: '2026-01-01T00:00:00Z' }), run({ plan_session_pct: 5, time: '2026-02-01T00:00:00Z' })]))
      .toEqual({ session_pct: 5, week_pct: undefined, at: '2026-02-01T00:00:00Z' });
    expect(F.latestPlan([run()])).toBeNull();
  });
});

test.describe('performance filters', () => {
  const rows = [
    ticket({ ticket: 'KV-1' }),
    ticket({ ticket: 'KV-2', project: 'Feast', origin: 'human', delivery: 'human_involved', fix_rounds: 2, lead_time_seconds: 7200, escalations: '[{"category":"manual_task","count":2}]', completed_at: new Date(NOW - 20 * DAY).toISOString() }),
    ticket({ ticket: 'KV-3', status: 'Canceled', origin: null, delivery: null, completed_at: new Date(NOW - 50 * DAY).toISOString(), lead_time_seconds: null, failures: '[{"cause":"timeout","count":3}]' }),
    ticket({ ticket: 'KV-4', status: 'In Progress', completed_at: null, created_at: new Date(NOW - 2 * DAY).toISOString(), limit_hit: 1 }),
  ];
  const n = (o) => F.filterTickets(rows, pf(o), NOW).map((r) => r.ticket).join();
  test('date range uses the completed date, or the created date while open', () => {
    expect(n({ range: '7d' })).toBe('KV-1,KV-4'); expect(n({ range: '30d' })).toBe('KV-1,KV-2,KV-4'); expect(n({ range: 'all' })).toBe('KV-1,KV-2,KV-3,KV-4');
  });
  test('project, origin, delivery and status', () => {
    expect(n({ range: 'all', project: 'Feast' })).toBe('KV-2');
    expect(n({ range: 'all', origin: 'human' })).toBe('KV-2');
    expect(n({ range: 'all', origin: 'none' })).toBe('KV-3');
    expect(n({ range: 'all', delivery: 'autonomous' })).toBe('KV-1,KV-4');
    expect(n({ range: 'all', delivery: 'human_involved' })).toBe('KV-2');
    expect(n({ range: 'all', status: 'done' })).toBe('KV-1,KV-2');
    expect(n({ range: 'all', status: 'Canceled', origin: 'agent' })).toBe('');
  });
  test('summary numbers follow the filtered tickets', () => {
    const all = F.summarizeTickets(rows, pf({ range: 'all' }), NOW);
    expect(all.finished).toMatchObject({ done: 2, other: 1, canceled: 1, duplicate: 0 });
    expect(all.without_koen).toMatchObject({ autonomous: 1, with_delivery: 2, share: 0.5 });
    expect(all.lead_time).toMatchObject({ median_seconds: 5400, slowest: { ticket: 'KV-2', seconds: 7200 } });
    expect(all.fix_rounds).toMatchObject({ average: 1, needed_fix: 1, limit_hit: 0, finished: 2 });
    expect(all.escalations).toEqual([{ name: 'manual_task', count: 2 }]);
    expect(all.failures).toEqual([{ name: 'timeout', count: 3 }]); expect(all.failed_runs).toBe(3);
    expect(all.human_involved.map((t) => t.ticket)).toEqual(['KV-2']);
    const one = F.summarizeTickets(F.filterTickets(rows, pf({ range: 'all', project: 'Feast' }), NOW), pf({ range: 'all' }), NOW);
    expect(one.finished.done).toBe(1); expect(one.without_koen.share).toBe(0); expect(one.escalations).toHaveLength(1);
    expect(one.trend.points.reduce((a, p) => a + p.count, 0)).toBe(1);
  });
  test('empty selection', () => {
    const s = F.summarizeTickets([], pf({ range: '7d' }), NOW);
    expect(s.finished.done).toBe(0); expect(s.without_koen.share).toBeNull(); expect(s.lead_time.median_seconds).toBeNull(); expect(s.fix_rounds.average).toBeNull(); expect(s.list).toEqual([]);
  });
  test('list sorting by lead time, fix rounds and ticket; tickets without a lead time go last', () => {
    const order = (o) => F.summarizeTickets(rows, pf({ range: 'all', ...o }), NOW).list.map((t) => t.ticket).join();
    expect(order({ sort: 'lead', dir: 'desc' })).toBe('KV-2,KV-1,KV-4,KV-3');
    expect(order({ sort: 'lead', dir: 'asc' })).toBe('KV-1,KV-4,KV-2,KV-3');
    expect(order({ sort: 'fix', dir: 'desc' })).toBe('KV-2,KV-1,KV-3,KV-4');
    expect(order({ sort: 'ticket', dir: 'asc' })).toBe('KV-1,KV-2,KV-3,KV-4');
    expect(order({ sort: 'completed', dir: 'desc' })).toBe('KV-1,KV-4,KV-2,KV-3');
  });
});

test.describe('raw data routes', () => {
  test('need a login, are read-only, and return rows', async ({ request }) => {
    for (const p of ['/api/runs', '/api/tickets']) {
      expect((await request.get(p, { headers: { 'Cf-Access-Jwt-Assertion': '' } })).status(), p).toBe(403);
      expect((await request.post(p, { headers: login(), data: {} })).status(), p).toBe(405);
    }
    const tag = 'raw' + Date.now();
    await request.post('/api/usage', { headers: auth, data: sampleRecords(Date.now(), tag) });
    await request.post('/api/ticket-records', { headers: auth, data: sampleTicketRecords(Date.now(), 7000) });
    const r = await (await request.get('/api/runs', { headers: login() })).json();
    expect(r.empty).toBe(false); expect(r.truncated).toBe(false);
    expect(r.rows.some((x) => x.run_url.includes(tag) && x.agent && x.time)).toBe(true);
    const t = await (await request.get('/api/tickets', { headers: login() })).json();
    expect(t.rows.some((x) => x.ticket === 'KV-7200' && x.project)).toBe(true);
  });
});

test.describe('filters in the page', () => {
  test('filtering updates the numbers and the address; a reload keeps the view', async ({ page, request }) => {
    await request.post('/api/usage', { headers: auth, data: sampleRecords(Date.now(), 'ui' + Date.now()) });
    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto('/');
    await expect(page.locator('#week-runs')).not.toHaveText('');
    const all = Number(await page.locator('#week-runs').textContent());
    await page.locator('#u-agent').selectOption('reviewer');
    await expect(page).toHaveURL(/agent=reviewer/);
    await expect(page.locator('#week-runs')).not.toHaveText(String(all));
    await expect(page.locator('#by-agent li')).toHaveCount(1);
    await page.getByRole('button', { name: '7 days' }).click();
    await expect(page).toHaveURL(/range=7d/);
    await page.reload();
    await expect(page.locator('#u-agent')).toHaveValue('reviewer');
    await expect(page.getByRole('button', { name: '7 days' })).toHaveAttribute('aria-pressed', 'true');
    await page.locator('#u-ticket').fill('NOPE-1');
    await expect(page.locator('#u-nomatch')).toBeVisible();
    await expect(page.locator('#u-body')).toBeHidden();
    await page.locator('#u-reset').click();
    await expect(page.locator('#u-nomatch')).toBeHidden();
    await expect(page).not.toHaveURL(/agent=/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  });
  test('performance filters and sorting', async ({ page, request }) => {
    await request.post('/api/ticket-records', { headers: auth, data: sampleTicketRecords(Date.now(), 8000) });
    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto('/?view=performance&p_range=all&p_sort=lead');
    await expect(page.locator('#p-list table')).toBeVisible();
    const total = Number(((await page.locator('#p-fin').textContent()) || '0'));
    await page.locator('#p-origin-f').selectOption('human');
    await expect(page).toHaveURL(/p_origin=human/);
    await expect(page.locator('#p-origin')).not.toContainText('agent');
    expect(Number(await page.locator('#p-fin').textContent())).toBeLessThan(total);
    await page.getByRole('button', { name: /^Fix rounds/ }).click();
    await expect(page).toHaveURL(/p_sort=fix/);
    await page.locator('#p-status').selectOption('Done');
    await expect(page).toHaveURL(/p_status=Done/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  });
});
