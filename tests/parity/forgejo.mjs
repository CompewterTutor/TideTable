// Driven by tests/parity/forgejo.py. Only the identity provider is simulated.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createDashboard } from '../../web/src/lib/server/dashboard.js';

const fixture = JSON.parse(readFileSync(0, 'utf8'));
const origin = 'https://dashboard.example';
const pool = 'https://pool.example';
const forge = 'https://forge.example';
const raw = global.fetch;
global.fetch = async (input, init) => {
  const req = new Request(input, init);
  if (req.url.startsWith(pool + '/'))
    return Response.json({
      token: 'fixture',
      organization: { id: 'org' },
      must_change_password: false,
      user: { id: 'one', password_change_required: false, display_name: 'Fixture' },
    });
  if (req.url.startsWith(forge + '/api/v1/'))
    return raw(req.url.replace(forge, fixture.forge), init);
  if (req.url.startsWith(fixture.hub + '/api/')) return raw(req);
  throw Error('Unexpected network target');
};

const handle = await createDashboard({
  ORIGIN: origin,
  TK_TIDEPOOL_URL: pool,
  TK_CORE_URL: fixture.hub,
  TK_DASHBOARD_KEY: fixture.key,
  TK_FORGEJO_CONFIG: fixture.file,
  TK_AUTH_DB: ':memory:',
  BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
});
let cookie = '';
async function invoke(path, body, status = 200) {
  const url = new URL(path, origin);
  const headers = { origin, cookie };
  if (body) headers['content-type'] = 'application/json';
  const form = path === '/login/tidepool';
  if (form) headers['content-type'] = 'application/x-www-form-urlencoded';
  const request = new Request(url, {
    headers,
    method: body ? 'POST' : 'GET',
    body: form ? new URLSearchParams(body) : JSON.stringify(body),
  });
  const response = await handle({ event: { url, request, locals: {} } });
  assert.equal(response.status, status, path);
  return response;
}
const task = '1.0.2';
const links = '/api/demo/links?task=' + task;
await invoke(links, undefined, 401);
const login = await invoke(
  '/login/tidepool',
  { email: 'fixture@example.org', password: 'fixture' },
  303,
);
cookie = login.headers
  .getSetCookie()
  .map((c) => c.split(';')[0])
  .join('; ');
const graph = async () => (await invoke('/api/demo/graph')).json();
const original = await graph();
assert.ok(original.phases[0].tasks[1].blocked_by.includes('task 1.0.1'));
const change = (action) =>
  invoke('/api/demo/links', { action, task, repository: 'pilot', number: '1' });
await change('link');
const linked = await (await invoke(links)).json();
assert.equal(linked.issues.length, 1);
assert.equal(linked.issues[0].title, 'Private pilot');
assert.ok(!JSON.stringify(linked).includes('body-marker'));
await change('unlink');
assert.deepEqual(await (await invoke(links)).json(), { issues: [] });
assert.deepEqual(await graph(), original);
await invoke('/api/admin/access', { action: 'revoke', target: fixture.principal, project: 'demo' });
await invoke('/api/demo/graph', undefined, 403);
await invoke(links, undefined, 403);
console.log('PASS signed graph, private link, unlink, unchanged task state and revocation');
