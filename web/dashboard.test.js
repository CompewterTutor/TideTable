import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { forgejoSync } from './src/lib/server/reconcile.js';
import { forgejoRepository } from './src/lib/server/forgejo.js';
import { issueLinks } from './src/lib/server/links.js';
import { indexGraph } from './src/lib/graph.js';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, randomBytes, createHash, createHmac } from 'node:crypto';
import { createDashboard } from './src/lib/server/dashboard.js';

const issuer = 'https://id.example/application/o/tidetable/';
const origin = 'https://dashboard.example';
const random = () => randomBytes(32).toString('hex');
const env = {
  TK_TIDEPOOL_URL: 'https://pool.example', ORIGIN: origin, AUTHENTIK_ISSUER: issuer, AUTHENTIK_CLIENT_ID: 'dashboard',
  AUTHENTIK_CLIENT_SECRET: random(), BETTER_AUTH_SECRET: random(),
  TK_CORE_URL: 'https://core.example', TK_DASHBOARD_KEY: random(), TK_AUTH_DB: ':memory:'
};

test('OIDC callback, session, proxy and logout', async t => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const encode = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
  let nonce, claims, principal, revoked = false, logouts = 0;
  const operator = { id: 'op-1', display_name: 'Sam', password_change_required: false, role: 'owner' };
  const poolToken = random();
  const password = random();
  const browserFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const req = new Request(input, init);
    const url = req.url;
    if (url === issuer + '.well-known/openid-configuration') return Response.json({
      issuer, authorization_endpoint: issuer + 'authorize', token_endpoint: issuer + 'token',
      jwks_uri: issuer + 'keys', id_token_signing_alg_values_supported: ['RS256']
    });
    if (url === issuer + 'keys') return Response.json({
      keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test', alg: 'RS256' }]
    });
    if (url === issuer + 'token') {
      const now = Math.floor(Date.now() / 1000);
      const content = encode({ alg: 'RS256', kid: 'test' }) + '.' + encode({
        iss: issuer, aud: 'dashboard', sub: 'sam', iat: now, exp: now + 600, nonce, ...claims
      });
      const signature = sign('sha256', Buffer.from(content), privateKey).toString('base64url');
      return Response.json({ access_token: 'access', token_type: 'Bearer', id_token: content + '.' + signature });
    }
    if (url.startsWith(env.TK_TIDEPOOL_URL + '/v1/pool/')) {
      if (url.endsWith('/login')) {
        const credentials = await req.json();
        if (credentials.password !== password) return new Response(null, { status: 401 });
        return Response.json({ token: poolToken, user: operator, must_change_password: false });
      }
      assert.equal(req.headers.get('authorization'), 'Bearer ' + poolToken);
      if (url.endsWith('/logout')) { logouts++; return new Response(null, { status: 204 }); }
      assert.ok(url.endsWith('/me'));
      if (revoked) return new Response(null, { status: 401 });
      return Response.json({ user: operator, organization: { id: 'org-1' } });
    }
    assert.ok(url.startsWith(env.TK_CORE_URL + '/api/'));
    assert.equal(req.headers.get('authorization'), null);
    assert.equal(req.headers.get('cookie'), null);
    const [payload, proof] = req.headers.get('x-tidetable-proof').split('.');
    const message = [req.method, url.slice(env.TK_CORE_URL.length), payload];
    if (req.method === 'POST') {
      assert.ok(['/api/admin/access', '/api/credentials'].includes(new URL(url).pathname));
      assert.ok(JSON.parse(Buffer.from(payload, 'base64url')).nonce);
      message.push(createHash('sha256').update(await req.text()).digest('hex'));
    }
    assert.equal(proof, createHmac('sha256', env.TK_DASHBOARD_KEY)
      .update(message.join('\n')).digest('hex'));
    principal = JSON.parse(Buffer.from(payload, 'base64url')).sub;
    return Response.json({ projects: [] });
  });
  let handle;
  if (process.env.TEST_DASHBOARD_BUILD === '1') {
    Object.assign(process.env, env);
    const { handler } = await import('./build/handler.js');
    const server = createServer(handler);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    handle = async ({ event: { url, request } }) => browserFetch(
      'http://127.0.0.1:' + server.address().port + url.pathname + url.search,
      { method: request.method, headers: request.headers, redirect: 'manual',
        body: request.body ? await request.text() : undefined }
    );
  } else {
    handle = await createDashboard(env);
  }
  const jar = new Map();
  async function send(path, method = 'GET', from = origin, body) {
    const url = new URL(path, origin);
    const cookie = [...jar].map(([k, v]) => k + '=' + v).join('; ');
    const request = new Request(url, { method, body, headers: { origin: from, cookie,
      ...(typeof body === 'string' ? { 'content-type': 'application/json' } : {}),
      'X-TideTable-Proof': 'forged', Authorization: 'Bearer bogus' } });
    const res = await handle({ event: { url, request, locals: {} }, resolve: () => new Response('page') });
    for (const item of res.headers.getSetCookie()) {
      const [k, v] = item.split(';')[0].split('=');
      if (v) jar.set(k, v);
      else jar.delete(k);
    }
    for (const secret of [password, poolToken, env.AUTHENTIK_CLIENT_SECRET])
      assert.ok(!JSON.stringify([...res.headers]).includes(secret));
    return res;
  }
  async function login(overrides) {
    claims = overrides;
    const start = await send('/login', 'POST');
    assert.equal(start.status, 303);
    const auth = new URL(start.headers.get('location'));
    nonce = auth.searchParams.get('nonce');
    assert.ok(nonce && auth.searchParams.get('code_challenge'));
    assert.equal(auth.searchParams.get('redirect_uri'), origin + '/api/auth/callback/authentik');
    await send('/api/auth/callback/authentik?code=abc&state=' + auth.searchParams.get('state'));
    return (await send('/api/projects')).status;
  }
  assert.equal((await send('/api/projects')).status, 401);
  assert.equal((await send('/login', 'POST', 'https://other.example')).status, 403);
  assert.equal((await send('/api/auth/callback/authentik?code=test&state=invalid')).status, 303);
  assert.equal((await send('/api/projects')).status, 401);
  assert.equal(await login({ email: 'sam@example.org' }), 200);
  assert.equal(principal, createHash('sha256').update(JSON.stringify([issuer, 'sam'])).digest('hex'));
  const first = principal;
  assert.equal((await send('/api/demo/graph')).status, 200);
  assert.equal((await send('/api/demo/graph', 'POST')).status, 405);
  assert.equal((await send('/api/demo/graph/raw')).status, 404);
  assert.equal((await send('/api/credentials', 'POST', 'https://foreign.example', '{}')).status, 403);
  const inventory = await send('/api/credentials', 'POST', origin, '{"action":"list"}');
  assert.equal(inventory.status, 200);
  assert.equal(inventory.headers.get('cache-control'), 'private, no-store');
  assert.equal((await send('/api/credentials')).status, 404);
  if (process.env.TEST_DASHBOARD_BUILD === '1') {
    const signin = await (await send('/login')).text();
    assert.ok(signin.includes('Sign in with Tidepool') && signin.includes('Sign in with Authentik'));
    const html = await (await send('/')).text();
    assert.ok(html.includes(first) && html.includes('Sign out'));
    for (const secret of [env.TK_DASHBOARD_KEY, env.BETTER_AUTH_SECRET, env.AUTHENTIK_CLIENT_SECRET])
      assert.ok(!html.includes(secret));
  }
  assert.equal((await send('/logout', 'POST', 'https://other.example')).status, 403);
  assert.equal((await send('/api/stream?slugs=a')).status, 200);
  assert.equal((await send('/api/a/start', 'POST')).status, 405);
  const previous = new Map(jar);
  assert.equal((await send('/logout', 'POST')).status, 303);
  for (const [k, v] of previous) jar.set(k, v);
  assert.equal((await send('/api/projects')).status, 401);
  const tideLogin = pass => send('/login/tidepool', 'POST', origin,
    new URLSearchParams({ email: 'sam@example.org', password: pass }));
  assert.equal((await tideLogin('bad')).headers.get('location'), '/login?error=1');
  assert.equal((await tideLogin(password)).headers.get('location'), '/');
  assert.equal((await send('/api/projects')).status, 200);
  assert.equal(principal, createHash('sha256').update(JSON.stringify([
    'tidepool:' + env.TK_TIDEPOOL_URL, 'org-1', 'op-1'
  ])).digest('hex'));
  assert.notEqual(principal, first);
  assert.equal((await send('/api/admin/access', 'POST', 'https://other.example', '{}')).status, 403);
  assert.equal((await send('/api/admin/access', 'POST', origin, '{"action":"accept"}')).status, 200);
  assert.equal((await send('/logout', 'POST')).status, 303);
  assert.equal(logouts, 1);
  assert.equal((await send('/api/projects')).status, 401);
  assert.equal((await tideLogin(password)).headers.get('location'), '/');
  revoked = true;
  assert.equal((await send('/api/projects')).status, 401);
  await send('/logout', 'POST');
  assert.equal(await login({ iss: 'https://wrong.example/' }), 401);
  assert.equal(await login({ aud: 'wrong-client' }), 401);
  assert.equal(await login({ nonce: 'wrong' }), 401);
  assert.equal(await login({ exp: 1 }), 401);
  assert.equal(await login({ email: 'changed@example.org' }), 200);
  assert.equal(principal, first);
  assert.equal((await send('/logout', 'POST')).status, 303);
  assert.equal(await login({ sub: 'another', email: 'changed@example.org' }), 200);
  assert.notEqual(principal, first);
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: now + 3600000 });
  const renewed = await send('/api/projects');
  assert.equal(renewed.status, 200);
  assert.ok(renewed.headers.getSetCookie().length);
  t.mock.timers.tick(9 * 3600000);
  assert.equal((await send('/api/projects')).status, 401);
});

test('Tidepool can run independently and is absent when disabled', async t => {
  const config = { ...env, AUTHENTIK_ISSUER: '', AUTHENTIK_CLIENT_ID: '', AUTHENTIK_CLIENT_SECRET: '' };
  const handle = await createDashboard(config);
  const url = new URL('/login', origin);
  const event = { url, request: new Request(url), locals: {} };
  await handle({ event, resolve: () => new Response(null) });
  assert.deepEqual(event.locals.providers, { oidc: false, poolUrl: env.TK_TIDEPOOL_URL });
  await assert.rejects(createDashboard({ ...config, TK_TIDEPOOL_URL: 'http://pool.example' }));
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    issuer, authorization_endpoint: issuer + 'authorize', token_endpoint: issuer + 'token',
    jwks_uri: issuer + 'keys', id_token_signing_alg_values_supported: ['RS256']
  }));
  const disabled = await createDashboard({ ...env, TK_TIDEPOOL_URL: '' });
  event.url = new URL('/login/tidepool', origin);
  event.request = new Request(event.url, { method: 'POST', headers: { origin } });
  assert.equal((await disabled({ event })).status, 405);
});

test('graph distinguishes phase and task edges and replaces stale indexes', () => {
  const a = { id: '1', prerequisites: [], tasks: [
    { id: '1.1', prerequisites: [], ready: false, parallel_group: 'a' },
    { id: '1.2', prerequisites: ['1.1'], ready: true, parallel_group: 'a' },
    { id: '1.3', prerequisites: [], parallel_group: 'a' }
  ] };
  const b = { id: '2', prerequisites: ['1'], tasks: [
    { id: '2.1', prerequisites: ['1.1'] }
  ] };
  const index = indexGraph([a, b]);
  assert.deepEqual(index.dependents.get('1.1').map(t => t.id), ['1.2', '2.1']);
  assert.deepEqual(index.following.get('1'), [b]);
  assert.equal(index.byId.get('1.2').ready, true);
  assert.equal(index.byId.get('2.1').phase.id, '2');
  assert.equal(indexGraph([a]).byId.has('2.1'), false);
  assert.equal(indexGraph([]).tasks.length, 0);
});

test('links require both grants, stable issue identity and a current task', async () => {
  const db = new DatabaseSync(':memory:');
  let role = 'Maintainer', visible = true, transferred = false, renamed = false;
  const repo = id => ({
    project: 'demo', provider: 'fixture', instance: 'https://code.example', id, name: 'repo-' + id,
    async read(principal, { number }) {
      assert.equal(principal, 'sam');
      if (!visible) return null;
      return { kind: 'issue', id: 'issue-' + number, number,
        repository: transferred ? 'other' : id, title: 'private', state: 'open',
        url: 'https://code.example/' + (renamed ? 'new' : 'old') + '/' + number };
    }
  });
  const args = { project: 'demo', task: '1', principal: 'sam',
    readProject: async () => Response.json({ access: { principal: 'sam', roles: [role] },
      phases: [{ tasks: [{ id: '1' }, { id: '2' }] }] }) };
  const repos = [repo('a'), repo('b')];
  const handle = issueLinks(db, repos);
  const link = { action: 'link', repository: 'repo-a', number: '3' };
  const post = async (change, task = '1') => (await handle({ ...args, change, task })).status;
  const read = async () => (await (await handle(args)).json()).issues;
  assert.equal(await post(link, 'missing'), 403);
  assert.equal(await post(link), 200);
  assert.equal(await post(link), 200);
  assert.equal(await post(link, '2'), 409);
  assert.equal(await post({ ...link, repository: 'repo-b' }), 200);
  assert.equal((await read()).length, 2);
  assert.equal((await issueLinks(db, repos)(args)).status, 200);
  role = 'Viewer';
  assert.equal(await post(link), 403);
  assert.equal(await post({ ...link, action: 'unlink' }), 403);
  renamed = true;
  assert.equal((await read())[0].url, 'https://code.example/new/3');
  visible = false;
  assert.deepEqual(await read(), []);
  visible = true;
  role = 'Maintainer';
  assert.equal(await post({ ...link, action: 'unlink' }), 200);
  assert.equal((await read()).length, 1);
  transferred = true;
  assert.deepEqual(await read(), []);
  assert.equal(db.prepare('SELECT review FROM issue_links').get().review, 1);
  assert.equal((await handle({ ...args, readProject: async () => new Response(null, { status: 403 }) })).status, 403);
  transferred = false;
  let checks = 0;
  assert.equal((await handle({ ...args, change: link, readProject: () =>
    ++checks === 1 ? args.readProject() : new Response(null, { status: 403 }) })).status, 403);
  db.close();
});

test('Forgejo pins the viewer and repository, follows short pages and excludes PRs', async () => {
  const instance = 'https://forge.example';
  const principal = 'a'.repeat(64);
  const row = { id: 33, number: 3, title: 'hello', state: 'closed', repository: { id: 42 },
    html_url: instance + '/org/demo/issues/3' };
  const pages = [];
  let viewer = 5, calls = 0;
  const repo = forgejoRepository({
    project: 'demo', instance, name: 'pilot', id: '42',
    viewers: { [principal]: { userId: '5', token: 'fixture' } }
  }, async (url, init) => {
    calls++;
    assert.equal(init.headers.Authorization, 'token fixture');
    assert.equal(init.redirect, 'error');
    const { pathname, searchParams } = new URL(url);
    if (pathname === '/api/v1/user') return Response.json({ id: viewer });
    if (pathname === '/api/v1/repositories/42') return Response.json({ id: 42, full_name: 'org/demo' });
    const pr = { ...row, pull_request: {} };
    if (pathname.endsWith('/issues/3')) return Response.json(pr);
    assert.equal(pathname, '/api/v1/repos/org/demo/issues');
    assert.equal(searchParams.get('type'), 'issues');
    const page = Number(searchParams.get('page'));
    pages.push(page);
    return Response.json([[pr], [row, { ...row, repository: { id: 8 } }], []][page - 1]);
  });
  assert.equal(await repo.read('unknown', { number: '3' }), null);
  assert.equal(await repo.read(principal, { number: '../3' }), null);
  assert.equal(calls, 0);
  assert.equal(await repo.read(principal, { number: '3' }), null);
  const issues = await Array.fromAsync(repo.issues(principal));
  assert.deepEqual(pages, [1, 2, 3]);
  assert.deepEqual(issues.map(i => i.id), ['33']);
  viewer = 6;
  assert.equal(await repo.read(principal, { number: '3' }), null);
});

test('signed Forgejo deliveries survive restart and recover missed changes without task writes', async () => {
  const db = new DatabaseSync(':memory:');
  const instance = 'https://forge.example';
  const secret = randomBytes(32).toString('hex');
  const path = '/hooks/forgejo/demo/pilot';
  let now = 0, reads = 0, throttled = false;
  const pages = [];
  let failedPage = false, account = 5;
  const row = { id: 77, number: 7, repository: { id: 42 }, state: 'open', title: 'Private',
    updated_at: '2026-01-01T00:00:00Z', html_url: instance + '/team/demo/issues/7' };
  const repo = forgejoRepository({
    project: 'demo', name: 'pilot', instance, id: '42', viewers: {},
    sync: { userId: '5', token: 'background', secret }
  }, async (url, init) => {
    assert.equal(init.headers.Authorization, 'token background');
    if (url.endsWith('/user')) return Response.json({ id: account });
    if (url.endsWith('/repositories/42')) return Response.json({ id: 42, full_name: 'team/demo' });
    if (url.endsWith('/issues/7')) {
      reads++;
      if (throttled) return new Response(null, { status: 429, headers: { 'retry-after': '60' } });
      return Response.json(row);
    }
    const page = Number(new URL(url).searchParams.get('page'));
    pages.push(page);
    if (page === 2 && !failedPage) {
      failedPage = true;
      return new Response(null, { status: 503 });
    }
    return Response.json(page === 1 ? [row] : []);
  });
  issueLinks(db, [repo]);
  db.prepare("INSERT INTO issue_links VALUES ('demo','1.0.2','forgejo',?,'42','77','7','old','',0)").run(instance);
  const link = () => db.prepare('SELECT * FROM issue_links').get();
  const start = () => forgejoSync(db, [repo], () => now);
  let worker = start();
  async function send(delivery, id = 42, key = secret) {
    const body = JSON.stringify({ repository: { id }, action: 'closed', issue: { id: 77, title: 'Run this' } });
    return (await worker.receive(new Request('https://dashboard.example' + path, {
      method: 'POST', body, headers: {
        'x-forgejo-event': 'issues', 'x-forgejo-delivery': delivery,
        'x-forgejo-signature': createHmac('sha256', key).update(body).digest('hex')
      }
    }), path)).status;
  }
  assert.equal(await send('one', 42, 'wrong'), 403);
  assert.equal(await send('one', 9), 403);
  assert.equal(await send('one'), 202);
  worker = start();
  assert.equal(await send('one'), 204);
  await worker.tick();
  assert.equal(link().url, row.html_url);
  assert.deepEqual(pages, [1]);
  now += 2000;
  await worker.tick();
  assert.equal(reads, 1); // A delivery ran before the second scan page.
  assert.deepEqual(pages, [1]);
  now += 2000;
  await worker.tick();
  assert.deepEqual(pages, [1, 2]);
  now += 5000;
  await worker.tick();
  assert.deepEqual(pages, [1, 2, 2]); // Recover at the failed page.
  assert.equal(await send('identity'), 202);
  account = 6;
  now += 2000;
  await worker.tick();
  const pending = () => db.prepare('SELECT count(*) AS n FROM forgejo_receipts WHERE finished IS NULL').get().n;
  assert.equal(pending(), 1);
  account = 5;
  now += 5000;
  await worker.tick();
  assert.equal(pending(), 0);
  assert.equal(await send('throttle'), 202);
  now += 2000;
  throttled = true;
  await worker.tick();
  now += 59000;
  await worker.tick();
  assert.equal(reads, 3);
  now += 1000;
  throttled = false;
  row.updated_at = '2026-01-03T00:00:00Z';
  await Promise.all([worker.tick(), worker.tick()]);
  assert.equal(reads, 4);
  assert.equal(link().revision, row.updated_at);
  assert.equal(await send('late-close'), 202);
  now += 2000;
  row.updated_at = '2026-01-02T00:00:00Z';
  await worker.tick();
  assert.equal(link().revision, '2026-01-03T00:00:00Z');
  row.updated_at = '2026-01-04T00:00:00Z';
  now += 3600000;
  await worker.tick();
  assert.equal(link().revision, row.updated_at);
  assert.equal(link().task, '1.0.2');
  assert.equal(await repo.read('unknown', { number: '7' }), null);
  assert.equal(pending(), 0);
  db.close();
});
