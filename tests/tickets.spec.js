const { test, expect, login } = require('./helpers');
const { INGEST_SECRET } = require('../scripts/keys');
const { sampleTicketRecords } = require('../scripts/sample');

const auth = { Authorization: 'Bearer ' + INGEST_SECRET };
let n = 1000;
const rec = (o = {}) => ({ ticket: 'KV-' + n++, title: 't', status: 'Done', created_at: new Date().toISOString(), completed_at: new Date().toISOString(),
  updated_at: '2026-01-01T00:00:00Z', origin: 'agent', source: 'scout', delivery: 'autonomous', ...o });
const insights = async (request) => (await request.get('/api/insights', { headers: login() })).json();
const anonCtx = (playwright, baseURL) => playwright.request.newContext({ baseURL, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': '' } });

test.describe('ticket record ingest', () => {
  test('accepts one record or a list and drops unknown fields', async ({ request }) => {
    const r = await request.post('/api/ticket-records', { headers: auth, data: rec({ secret_field: 'x' }) });
    expect(await r.json()).toEqual({ ok: true, received: 1, stored: 1, ignored: 0 });
    expect(await (await request.post('/api/ticket-records', { headers: auth, data: [rec(), rec()] })).json()).toMatchObject({ received: 2, stored: 2 });
  });

  test('refuses a wrong or missing secret, without needing an Access login', async ({ playwright, baseURL }) => {
    const anon = await anonCtx(playwright, baseURL);
    expect((await anon.post('/api/ticket-records', { data: rec() })).status()).toBe(401);
    expect((await anon.post('/api/ticket-records', { data: rec(), headers: { Authorization: 'Bearer nope' } })).status()).toBe(401);
    expect((await anon.post('/api/ticket-records', { data: rec(), headers: auth })).status()).toBe(200);
    expect((await anon.get('/api/insights', { headers: auth })).status()).toBe(403);
  });

  test('a repeated record updates, an older updated_at is ignored', async ({ request }) => {
    const t = 'KV-' + n++;
    const post = (o) => request.post('/api/ticket-records', { headers: auth, data: rec({ ticket: t, ...o }) }).then((r) => r.json());
    expect(await post({ updated_at: '2026-02-01T00:00:00Z', title: 'new' })).toMatchObject({ stored: 1, ignored: 0 });
    expect(await post({ updated_at: '2026-01-01T00:00:00Z', title: 'old' })).toMatchObject({ stored: 0, ignored: 1 });
    expect(await post({ updated_at: '2026-02-01T00:00:00Z', title: 'same' })).toMatchObject({ stored: 1, ignored: 0 });
    const mixed = await request.post('/api/ticket-records', { headers: auth, data: [rec({ ticket: t, updated_at: '2025-01-01T00:00:00Z' }), rec()] });
    expect(await mixed.json()).toMatchObject({ received: 2, stored: 1, ignored: 1 });
  });

  test('refuses requests over 1 MB and more than 1000 records', async ({ request }) => {
    expect((await request.post('/api/ticket-records', { headers: auth, data: rec({ title: 'x'.repeat(1024 * 1024) }) })).status()).toBe(413);
    expect((await request.post('/api/ticket-records', { headers: auth, data: Array.from({ length: 1001 }, () => ({})) })).status()).toBe(400);
  });

  test('validates records and stores nothing when one is bad', async ({ request }) => {
    const before = (await insights(request)).finished.this_week;
    const r = await request.post('/api/ticket-records', { headers: auth, data: [rec(), rec({ status: '' })] });
    expect(r.status()).toBe(400);
    expect((await r.json()).error).toContain('record 1');
    for (const o of [{ ticket: 'nope' }, { ticket: undefined }, { created_at: 'x' }, { updated_at: undefined }, { completed_at: 'x' }, { origin: 'robot' }, { delivery: 'maybe' },
      { manual: 'yes' }, { fix_rounds: -1 }, { lead_time_seconds: -5 }, { escalations: [{ category: 'a' }] }, { failures: 'x' }, { source: 5 }])
      expect((await request.post('/api/ticket-records', { headers: auth, data: rec(o) })).status(), JSON.stringify(o)).toBe(400);
    expect((await request.post('/api/ticket-records', { headers: auth, data: 'not json' })).status()).toBe(400);
    expect((await request.post('/api/ticket-records', { headers: auth, data: [] })).status()).toBe(400);
    expect((await request.get('/api/ticket-records', { headers: auth })).status()).toBe(405);
    expect((await insights(request)).finished.this_week).toBe(before);
  });

  test('cuts long text', async ({ request }) => {
    const t = 'KV-' + n++;
    await request.post('/api/ticket-records', { headers: auth, data: rec({ ticket: t, title: 'x'.repeat(500), source: 'y'.repeat(80), updated_at: new Date().toISOString() }) });
    const s = await insights(request);
    expect(s.ideas.by_source.find((x) => x.name === 'y'.repeat(50))).toBeTruthy();
  });
});

test('insights needs an Access login', async ({ playwright, baseURL }) => {
  expect((await (await anonCtx(playwright, baseURL)).get('/api/insights')).status()).toBe(403);
});

test.describe('public ticket-records prefix', () => {
  test('nothing below /api/ticket-records is served: 404, even with a login or the secret', async ({ request }) => {
    for (const p of ['/api/ticket-records/insights', '/api/ticket-records/', '/api/ticket-records/x/y']) {
      expect((await request.get(p, { headers: login() })).status(), p).toBe(404);
      expect((await request.post(p, { headers: auth, data: rec() })).status(), p).toBe(404);
    }
    expect((await request.get('/api/insights', { headers: login() })).status()).toBe(200);
  });
  test('no route other than /api/ticket-records itself starts with /api/ticket-records', async () => {
    const fs = require('node:fs'), path = require('node:path');
    const src = fs.readFileSync(path.join(__dirname, '../src/worker.js'), 'utf8');
    const bad = [...src.matchAll(/['"`](\/api\/ticket-records[^'"`]+)['"`]/g)].map((m) => m[1]).filter((r) => r !== '/api/ticket-records/');
    expect(bad).toEqual([]);
    const page = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
    expect([...page.matchAll(/\/api\/ticket-records[\w/-]*/g)].map((m) => m[0])).toEqual([]);
  });
});

test.describe('performance numbers', () => {
  const NOW = Date.parse('2026-11-25T12:00:00Z'); // Wednesday; the week starts Monday 23 Nov
  let insightsFn;
  test.beforeAll(async () => { ({ insights: insightsFn } = await import('../src/tickets.js')); });
  const row = (o) => ({ ticket: 'KV-' + n++, title: 't', url: null, project: null, repo: null, status: 'Done', created_at: '2026-11-20T10:00:00.000Z', completed_at: '2026-11-24T10:00:00.000Z',
    origin: null, source: null, delivery: null, manual: 0, agent_ready_at: null, lead_time_seconds: null, fix_rounds: 0, limit_hit: 0, escalations: '[]', failures: '[]', updated_at: '2026-11-24T10:00:00.000Z', ...o });

  test('finished, canceled, shares, lead time, fix rounds, top lists and trends', () => {
    const rows = [
      row({ ticket: 'KV-1', delivery: 'autonomous', lead_time_seconds: 100, project: 'Backpack', fix_rounds: 0 }),
      row({ ticket: 'KV-2', delivery: 'autonomous', lead_time_seconds: 300, project: 'Backpack', fix_rounds: 2, limit_hit: 1, failures: '[{"cause":"timeout","count":2}]' }),
      row({ ticket: 'KV-3', delivery: 'human_involved', lead_time_seconds: 900, project: 'Foreman', fix_rounds: 1, completed_at: '2026-11-25T09:00:00.000Z',
        escalations: '[{"category":"review","count":2},{"category":"workflow","count":1}]', failures: '[{"cause":"timeout","count":1},{"cause":"build","count":1}]' }),
      row({ ticket: 'KV-4', delivery: null }), // finished, no delivery value: not in the share
      row({ ticket: 'KV-5', status: 'Canceled' }), row({ ticket: 'KV-6', status: 'Duplicate', completed_at: null }), row({ ticket: 'KV-7', status: 'In Progress', completed_at: null, updated_at: '2026-11-20T00:00:00.000Z' }),
      // last week: 1 done, autonomous
      row({ ticket: 'KV-8', delivery: 'autonomous', lead_time_seconds: 50, completed_at: '2026-11-22T23:59:00.000Z', updated_at: '2026-11-22T23:59:00.000Z' }),
      // created this week by origin/source
      row({ ticket: 'KV-9', status: 'Todo', completed_at: null, created_at: '2026-11-24T08:00:00.000Z', origin: 'human', source: 'linear', updated_at: '2026-11-24T08:00:00.000Z' }),
      row({ ticket: 'KV-10', status: 'Todo', completed_at: null, created_at: '2026-11-25T08:00:00.000Z', origin: 'agent', source: 'scout', updated_at: '2026-11-25T08:00:00.000Z' }),
    ];
    const s = insightsFn(rows, NOW);
    expect(s.week_start).toBe('2026-11-23');
    expect(s.finished).toMatchObject({ this_week: 4, last_week: 1, canceled: 1, duplicate: 1 });
    expect(s.finished.change).toBeCloseTo(3);
    expect(s.finished.trend).toHaveLength(8);
    expect(s.finished.trend[7].count).toBe(4); expect(s.finished.trend[6].count).toBe(1); expect(s.finished.trend[0].count).toBe(0);
    expect(s.without_koen).toMatchObject({ autonomous: 2, with_delivery: 3 });
    expect(s.without_koen.share).toBeCloseTo(2 / 3);
    expect(s.without_koen.trend[6]).toMatchObject({ share: 1, with_delivery: 1 });
    expect(s.without_koen.trend[5].share).toBeNull();
    expect(s.without_koen.human_involved).toEqual([{ ticket: 'KV-3', title: 't', url: 'https://linear.app/koenv/issue/KV-3', completed_at: '2026-11-25T09:00:00.000Z', categories: ['review', 'workflow'] }]);
    expect(s.ideas.created).toBe(2);
    expect(s.ideas.by_origin.map((x) => x.name).sort()).toEqual(['agent', 'human']);
    expect(s.ideas.by_source.map((x) => x.name).sort()).toEqual(['linear', 'scout']);
    expect(s.lead_time.median_seconds).toBe(300);
    expect(s.lead_time.slowest).toEqual({ ticket: 'KV-3', url: 'https://linear.app/koenv/issue/KV-3', seconds: 900 });
    expect(s.lead_time.trend[6]).toMatchObject({ median_seconds: 50, slowest_seconds: 50 });
    expect(s.fix_rounds).toMatchObject({ finished: 4, needed_fix: 2, limit_hit: 1 });
    expect(s.fix_rounds.average).toBeCloseTo(0.75);
    expect(s.escalations).toEqual([{ name: 'review', count: 2 }, { name: 'workflow', count: 1 }]);
    expect(s.failures.runs).toBe(4);
    expect(s.failures.top).toEqual([{ name: 'timeout', count: 3 }, { name: 'build', count: 1 }]);
    expect(s.by_project).toEqual([{ name: 'Backpack', count: 2 }, { name: 'Foreman', count: 1 }, { name: 'none', count: 1 }]);
  });

  test('limits top lists to five', () => {
    const esc = JSON.stringify(Array.from({ length: 8 }, (_, i) => ({ category: 'c' + i, count: i + 1 })));
    const s = insightsFn([row({ escalations: esc })], NOW);
    expect(s.escalations.map((x) => x.name)).toEqual(['c7', 'c6', 'c5', 'c4', 'c3']);
    const many = Array.from({ length: 7 }, (_, i) => row({ delivery: 'human_involved', completed_at: `2026-11-2${i % 5}T0${i}:00:00.000Z` }));
    expect(insightsFn(many, NOW).without_koen.human_involved).toHaveLength(5);
  });

  test('an empty week and no data give empty numbers, not errors', () => {
    const e = insightsFn([], NOW);
    expect(e).toMatchObject({ empty: true, finished: { this_week: 0, change: null }, without_koen: { share: null }, lead_time: { median_seconds: null, slowest: null },
      fix_rounds: { average: null }, escalations: [], failures: { runs: 0, top: [] }, by_project: [] });
    const old = insightsFn([row({ completed_at: '2026-10-01T00:00:00.000Z', created_at: '2026-09-30T00:00:00.000Z', updated_at: '2026-10-01T00:00:00.000Z' })], NOW);
    expect(old.finished.this_week).toBe(0);
    expect(old.without_koen.share).toBeNull();
  });
});

test.describe('performance screen', () => {
  test('shows the sample data and switches between the screens', async ({ page, request }) => {
    expect((await request.post('/api/ticket-records', { headers: auth, data: sampleTicketRecords(Date.now(), 5000) })).status()).toBe(200);
    await page.setViewportSize({ width: 375, height: 700 });
    await page.goto('/');
    await expect(page.locator('#view-perf')).toBeHidden();
    await page.getByRole('button', { name: 'Performance' }).click();
    await expect(page.locator('#view-usage')).toBeHidden();
    await expect(page.locator('#perf')).toBeVisible();
    await expect(page.locator('#perf-empty')).toBeHidden();
    await expect(page.locator('#p-fin')).not.toHaveText('');
    await expect(page.locator('#p-fin-trend .bar')).toHaveCount(8);
    await expect(page.locator('#p-auto')).toHaveText(/%$/);
    await expect(page.locator('#p-human a').first()).toHaveAttribute('href', /^https:\/\/linear\.app\/koenv\/issue\/KV-\d+$/);
    await expect(page.locator('#p-origin')).toContainText('agent');
    await expect(page.locator('#p-source')).toBeVisible();
    await expect(page.locator('#p-lead-med')).not.toHaveText('–');
    await expect(page.locator('#p-fix-avg')).not.toHaveText('');
    await expect(page.locator('#p-proj li').first()).toBeVisible(); // which project has finished tickets this week depends on the weekday
    await expect(page.locator('#err')).toHaveText('');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
    await page.getByRole('button', { name: 'Usage' }).click();
    await expect(page.locator('#view-perf')).toBeHidden();
    await expect(page.locator('#view-usage')).toBeVisible();
  });

  test('explains that no records have arrived yet', async ({ page }) => {
    const { insights } = await import('../src/tickets.js');
    await page.route('**/api/insights', (r) => r.fulfill({ json: { ...insights([]), empty: true } }));
    await page.goto('/#performance');
    await expect(page.locator('#perf-empty')).toBeVisible();
    await expect(page.locator('#perf-empty')).toContainText('once a day');
    await expect(page.locator('#perf')).toBeHidden();
  });
});
