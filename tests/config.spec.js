const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');

// Production must have its Cloudflare Access settings, or every /api route answers 503.
test('wrangler.toml top-level [vars] has ACCESS_TEAM_DOMAIN and ACCESS_AUD filled in', () => {
  const toml = fs.readFileSync(path.join(__dirname, '..', 'wrangler.toml'), 'utf8');
  const block = toml.split(/^\[vars\]\s*$/m)[1].split(/^\[/m)[0];
  const get = (k) => (block.match(new RegExp('^' + k + '\\s*=\\s*"([^"]*)"', 'm')) || [])[1];
  expect((get('ACCESS_TEAM_DOMAIN') || '').trim()).not.toBe('');
  expect((get('ACCESS_AUD') || '').trim()).not.toBe('');
});
