const { test, expect, login } = require('./helpers');
const { INGEST_SECRET } = require('../scripts/keys');
const { sampleRecords } = require('../scripts/sample');

const auth = { Authorization: 'Bearer ' + INGEST_SECRET };
const rec = (o = {}) => ({ ticket: 'KV-1', agent: 'builder', repo: 'foreman', run_url: 'https://example.com/run/' + Math.random(), outcome: 'success',
  input_tokens: 1, output_tokens: 2, cache_read_tokens: 3, cache_write_tokens: 4, turns: 3, duration_ms: 1000, model: 'm', cost_usd: 0.5, time: new Date().toISOString(), ...o });
const summary = async (request) => (await request.get('/api/summary', { headers: login() })).json();

test.describe('ingest', () => {
  test('accepts one record or a list with the secret', async ({ request }) => {
    expect((await request.post('/api/usage', { headers: auth, data: rec() })).status()).toBe(200);
    const r = await request.post('/api/usage', { headers: auth, data: [rec(), rec()] });
    expect(await r.json()).toEqual({ ok: true, received: 2, inserted: 2, existing: 0 });
  });

  test('reports inserted and existing counts: new batch, repeated batch, mix', async ({ request }) => {
    const tag = 'https://example.com/run/count-' + Math.random() + '/';
    const batch = (a, b) => Array.from({ length: b - a }, (_, i) => rec({ run_url: tag + (a + i) }));
    const send = async (data) => (await request.post('/api/usage', { headers: auth, data })).json();
    expect(await send(batch(0, 3))).toEqual({ ok: true, received: 3, inserted: 3, existing: 0 });
    expect(await send(batch(0, 3))).toEqual({ ok: true, received: 3, inserted: 0, existing: 3 });
    expect(await send(batch(1, 5))).toEqual({ ok: true, received: 4, inserted: 2, existing: 2 });
    // Same run, other agent is a new record; a repeat inside one batch counts once.
    expect(await send([rec({ run_url: tag + 0, agent: 'reviewer' }), rec({ run_url: tag + 9 }), rec({ run_url: tag + 9 })])).toEqual({ ok: true, received: 3, inserted: 2, existing: 1 });
    // More than 45 records (lookups are chunked).
    expect(await send(batch(100, 200))).toEqual({ ok: true, received: 100, inserted: 100, existing: 0 });
    expect(await send(batch(150, 250))).toEqual({ ok: true, received: 100, inserted: 50, existing: 50 });
  });

  test('refuses a wrong or missing secret, without needing an Access login', async ({ playwright, baseURL }) => {
    const anon = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': '' } });
    expect((await anon.post('/api/usage', { data: rec() })).status()).toBe(401);
    expect((await anon.post('/api/usage', { data: rec(), headers: { Authorization: 'Bearer nope' } })).status()).toBe(401);
    expect((await anon.post('/api/usage', { data: rec(), headers: { Authorization: INGEST_SECRET } })).status()).toBe(401);
    expect((await anon.post('/api/usage', { data: rec(), headers: auth })).status()).toBe(200);
    // The summary stays behind Access, the ingest secret does not open it.
    expect((await anon.get('/api/summary', { headers: auth })).status()).toBe(403);
  });

  test('the same run and agent twice counts once', async ({ request }) => {
    const before = (await summary(request)).this_week.runs;
    const r = rec({ run_url: 'https://example.com/run/dup' });
    for (let i = 0; i < 3; i++) expect((await request.post('/api/usage', { headers: auth, data: r })).status()).toBe(200);
    expect((await summary(request)).this_week.runs).toBe(before + 1);
    // Same run, other agent: a separate record.
    await request.post('/api/usage', { headers: auth, data: { ...r, agent: 'reviewer' } });
    expect((await summary(request)).this_week.runs).toBe(before + 2);
  });

  test('refuses requests over 1 MB', async ({ request }) => {
    const big = rec({ model: 'x'.repeat(1024 * 1024) });
    expect((await request.post('/api/usage', { headers: auth, data: big })).status()).toBe(413);
  });

  test('validates records and stores nothing when one is bad', async ({ request }) => {
    const before = (await summary(request)).this_week.runs;
    const bad = [rec(), rec({ time: 'yesterday' })];
    const r = await request.post('/api/usage', { headers: auth, data: bad });
    expect(r.status()).toBe(400);
    expect((await r.json()).error).toContain('record 1');
    for (const o of [{ agent: '' }, { run_url: undefined }, { input_tokens: -1 }, { cost_usd: 'a' }, { plan_week_pct: 200 }])
      expect((await request.post('/api/usage', { headers: auth, data: rec(o) })).status(), JSON.stringify(o)).toBe(400);
    expect((await request.post('/api/usage', { headers: auth, data: 'not json' })).status()).toBe(400);
    expect((await request.post('/api/usage', { headers: auth, data: [] })).status()).toBe(400);
    expect((await request.get('/api/usage', { headers: auth })).status()).toBe(405);
    expect((await summary(request)).this_week.runs).toBe(before);
  });
});

test('summary needs an Access login', async ({ playwright, baseURL }) => {
  const anon = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': '' } });
  expect((await anon.get('/api/summary')).status()).toBe(403);
});

test.describe('weekly numbers', () => {
  const NOW = Date.parse('2026-11-25T12:00:00Z'); // a Wednesday; the week starts Monday 23 Nov
  const row = (o) => ({ ...rec(), time: '2026-11-24T10:00:00.000Z', plan_session_pct: null, plan_week_pct: null, ...o });
  let summarize;
  test.beforeAll(async () => { ({ summarize } = await import('../src/usage.js')); });

  test('totals, change from last week, shares, wasted work and trend', () => {
    const rows = [
      row({ agent: 'builder', repo: 'foreman', ticket: 'KV-5', input_tokens: 100, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 1 }),
      row({ agent: 'fix round', repo: 'feast', ticket: 'KV-6', input_tokens: 200, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 3, outcome: 'no_changes' }),
      row({ agent: 'builder', repo: 'feast', ticket: 'KV-6', input_tokens: 100, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 1, outcome: 'failed' }),
      row({ agent: 'log scout', repo: 'factory', ticket: null, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 100, cost_usd: 0, plan_week_pct: 30, time: '2026-11-25T09:00:00.000Z' }),
      // last week (16-22 Nov), and 3 weeks ago
      row({ input_tokens: 400, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 4, time: '2026-11-22T23:59:00.000Z' }),
      row({ input_tokens: 50, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 1, time: '2026-11-03T10:00:00.000Z' }),
      // too old for the 8-week trend, and the future is not this week
      row({ input_tokens: 999, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, time: '2026-08-01T10:00:00.000Z' }),
      row({ input_tokens: 999, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, time: '2026-11-30T10:00:00.000Z' }),
    ];
    const s = summarize(rows, NOW);
    expect(s.week_start).toBe('2026-11-23');
    expect(s.this_week).toMatchObject({ tokens: 500, cost: 5, runs: 4 });
    expect(s.last_week).toMatchObject({ tokens: 400, cost: 4, runs: 1 });
    expect(s.change.tokens).toBeCloseTo(0.25);
    expect(s.change.cost).toBeCloseTo(0.25);
    expect(s.change.runs).toBeCloseTo(3);
    expect(s.by_agent.map((a) => [a.name, a.tokens, Math.round(a.share * 100)])).toEqual([['builder', 200, 40], ['fix round', 200, 40], ['log scout', 100, 20]]);
    expect(s.by_repo.map((a) => a.name)).toEqual(['feast', 'factory', 'foreman']);
    expect(s.tickets.map((t) => [t.name, t.cost, t.url])).toEqual([['KV-6', 4, 'https://linear.app/koenv/issue/KV-6'], ['KV-5', 1, 'https://linear.app/koenv/issue/KV-5']]);
    expect(s.wasted).toMatchObject({ runs: 2, tokens: 300, share: 0.6, runs_share: 0.5, no_change: { runs: 1, tokens: 200 }, failed: { runs: 1, tokens: 100 } });
    expect(s.trend).toHaveLength(8);
    expect(s.trend[7]).toMatchObject({ week_start: '2026-11-23', tokens: 500 });
    expect(s.trend[6]).toMatchObject({ week_start: '2026-11-16', tokens: 400 });
    expect(s.trend[4]).toMatchObject({ week_start: '2026-11-02', tokens: 50 });
    expect(s.trend[0].tokens).toBe(0);
    expect(s.plan).toMatchObject({ week_pct: 30, session_pct: null });
  });

  test('no last week gives no percentage, no data gives an empty summary', () => {
    const s = summarize([row({})], NOW);
    expect(s.change.tokens).toBeNull();
    const e = summarize([], NOW);
    expect(e).toMatchObject({ empty: true, plan: null, wasted: { share: 0 } });
    expect(e.this_week.runs).toBe(0);
  });
});

test.describe('start page', () => {
  test('shows the sample data on every screen', async ({ page, request }) => {
    const tag = 'e2e' + Date.now();
    expect((await request.post('/api/usage', { headers: auth, data: sampleRecords(Date.now(), tag) })).status()).toBe(200);
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'foreman' })).toBeVisible();
    await expect(page.locator('#empty')).toBeHidden();
    await expect(page.locator('#week-tokens')).not.toHaveText('');
    await expect(page.locator('#week-cost-note')).toContainText('API-equivalent estimate');
    await expect(page.locator('#week-runs')).not.toHaveText('');
    for (const id of ['by-agent', 'by-repo', 'tickets', 'wasted', 'trend']) await expect(page.locator('#' + id)).toBeVisible();
    await expect(page.locator('#by-agent')).toContainText('builder');
    await expect(page.locator('#by-repo')).toContainText('foreman');
    await expect(page.locator('#trend .bar')).toHaveCount(8);
    await expect(page.locator('#tickets a').first()).toHaveAttribute('href', /^https:\/\/linear\.app\/koenv\/issue\/KV-\d+$/);
    await expect(page.locator('#plan')).toBeVisible();
    await expect(page.locator('#err')).toHaveText('');
  });

  test('explains that no data has arrived yet', async ({ page }) => {
    const empty = await (async () => { const { summarize } = await import('../src/usage.js'); return { ...summarize([]), empty: true }; })();
    await page.route('**/api/summary', (r) => r.fulfill({ json: empty }));
    await page.goto('/');
    await expect(page.locator('#empty')).toBeVisible();
    await expect(page.locator('#empty')).toContainText('No usage has arrived yet');
    await expect(page.locator('#plan a')).toHaveAttribute('href', /claude\.ai\/settings\/usage/);
  });

  test('stays inside a phone screen', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 700 });
    await page.goto('/');
    await expect(page.locator('#week-tokens')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  });
});

test.describe('public ingest prefix', () => {
  test('nothing below /api/usage is served: 404, even with a login or the secret', async ({ request }) => {
    for (const p of ['/api/usage/summary', '/api/usage/', '/api/usage/x/y']) {
      expect((await request.get(p, { headers: login() })).status(), p).toBe(404);
      expect((await request.post(p, { headers: auth, data: rec() })).status(), p).toBe(404);
    }
  });
  test('no route other than /api/usage itself starts with /api/usage', async () => {
    const fs = require('node:fs'), path = require('node:path');
    const src = fs.readFileSync(path.join(__dirname, '../src/worker.js'), 'utf8');
    const bad = [...src.matchAll(/['"`](\/api\/usage[^'"`]+)['"`]/g)].map((m) => m[1]).filter((r) => r !== '/api/usage/');
    expect(bad).toEqual([]);
    const page = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
    expect([...page.matchAll(/\/api\/usage\/[\w/-]+/g)].map((m) => m[0])).toEqual([]);
  });
});
