// Optional browser check against the built dashboard, isolated from real accounts and hubs.
const { chromium } = require('playwright-core');
const { createServer } = require('node:http');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
(async () => {
  const origin = 'https://dashboard.example';
  const pool = 'https://pool.example',
    core = 'https://core.example';
  const fs = require('node:fs');
  const file = path.join(require('node:os').tmpdir(), crypto.randomUUID() + '.json');
  const principal = crypto
    .createHash('sha256')
    .update(JSON.stringify(['tidepool:' + pool, 'org', 'one']))
    .digest('hex');
  const instance = 'https://forge.example';
  const secret = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(
    file,
    JSON.stringify([
      {
        project: 'demo',
        name: 'pilot',
        instance,
        id: '42',
        sync: { userId: '5', token: 'sync', secret },
        viewers: { [principal]: { userId: '5', token: 'fixture' } },
      },
    ]),
    { flag: 'wx' },
  );
  process.on('exit', () => fs.unlinkSync(file));
  let revoked = false;
  Object.assign(process.env, {
    TK_FORGEJO_CONFIG: file,
    ORIGIN: origin,
    TK_TIDEPOOL_URL: pool,
    TK_CORE_URL: core,
    BETTER_AUTH_SECRET: crypto.randomBytes(32).toString('hex'),
    TK_DASHBOARD_KEY: crypto.randomBytes(32).toString('hex'),
    TK_AUTH_DB: ':memory:',
    AUTHENTIK_ISSUER: '',
    AUTHENTIK_CLIENT_ID: '',
    AUTHENTIK_CLIENT_SECRET: '',
  });
  const user = { id: 'one', password_change_required: false, display_name: 'Avery' };
  let revision = 8,
    denied = false,
    controller;
  const task = (id, title, prerequisites = [], blocked_by = []) => ({
    id,
    title,
    prerequisites,
    blocked_by,
    status: 'pending',
    ready: blocked_by.length === 0,
  });
  const graph = () => ({
    revision,
    phases: [
      {
        id: '1.0',
        title: 'Foundation',
        prerequisites: [],
        complete: false,
        tasks: [
          task('1.0.1', 'Connect a checkout'),
          task('1.0.2', 'Verify project access', ['1.0.1'], ['task 1.0.1']),
          task('1.0.3', 'Preview migration', ['1.0.2'], ['task 1.0.2']),
        ],
      },
      {
        id: '2.0',
        title: 'Deployment',
        complete: false,
        prerequisites: ['1.0'],
        tasks: [task('2.0.1', 'Ship the release', ['1.0.3'], ['phase 1.0', 'task 1.0.3'])],
      },
    ],
  });
  const raw = global.fetch;
  global.fetch = async (input, init) => {
    const req = new Request(input, init);
    if (req.url.startsWith(pool))
      return Response.json({
        token: 'fixture',
        user,
        organization: { id: 'org' },
        must_change_password: false,
      });
    if (req.url.startsWith(instance + '/api/v1/')) {
      if (req.headers.get('authorization') === 'token sync' && req.url.includes('/issues?'))
        return Response.json([]);
      assert.ok(['token fixture', 'token sync'].includes(req.headers.get('authorization')));
      if (revoked && req.headers.get('authorization') === 'token fixture')
        return new Response(null, { status: 403 });
      if (req.url.endsWith('/user')) return Response.json({ id: 5 });
      if (req.url.endsWith('/repositories/42'))
        return Response.json({ id: 42, private: true, full_name: 'team/demo' });
      if (req.url.endsWith('/repos/team/demo/issues/7'))
        return Response.json({
          id: 77,
          number: 7,
          repository: { id: 42 },
          title: '<b>Close the task</b>',
          state: 'closed',
          html_url: instance + '/team/demo/issues/7',
        });
    }
    if (!req.url.startsWith(core)) throw Error('unknown endpoint');
    if (!req.headers.has('x-tidetable-proof')) throw Error('proof missing');
    if (denied) return new Response(null, { status: 403 });
    if (req.url.endsWith('/list'))
      return Response.json({
        access: { principal, roles: ['Maintainer'] },
        phases: graph().phases,
      });
    if (req.url.endsWith('/graph')) return Response.json(graph());
    if (req.url.includes('/api/stream'))
      return new Response(
        new ReadableStream({
          start(c) {
            controller = c;
            c.enqueue(Buffer.from(': hi\n\n'));
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    return Response.json({ projects: [] });
  };
  const { handler } = await import(pathToFileURL(path.resolve('build/handler.js')));
  let cookie = '';
  const server = createServer((req, res) => {
    if (cookie) req.headers.cookie = cookie;
    handler(req, res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const body = JSON.stringify({ repository: { id: 42 }, issue: { id: 77 } });
  const hook = await raw(base + '/hooks/forgejo/demo/pilot', {
    method: 'POST',
    body,
    headers: {
      'content-type': 'application/json',
      'x-forgejo-event': 'issues',
      'x-forgejo-delivery': 'browser',
      'x-forgejo-signature': crypto.createHmac('sha256', secret).update(body).digest('hex'),
    },
  });
  assert.equal(hook.status, 202);
  const login = await raw(base + '/login/tidepool', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/x-www-form-urlencoded' },
    body: 'email=viewer%40test.invalid&password=fixture',
    redirect: 'manual',
  });
  assert.equal(login.status, 303);
  cookie = login.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
  assert.ok(cookie);
  const link = await raw(base + '/api/demo/links', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'link', task: '1.0.2', repository: 'pilot', number: '7' }),
  });
  assert.equal(link.status, 200);
  const browser = await chromium.launch({
    executablePath: process.env.TT_CHROME || undefined,
    headless: true,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1360, height: 800 } });
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(base + '/p/demo/graph', { waitUntil: 'domcontentloaded' });
    await page.locator('article').waitFor();
    await page
      .getByRole('button', { name: /Verify project access/ })
      .first()
      .press('Enter');
    assert.match(await page.locator('article').innerText(), /Verify project access/);
    assert.match(await page.locator('.node.blocked').innerText(), /Connect a checkout/);
    assert.match(await page.locator('.target').innerText(), /Preview migration/);

    const issue = page.getByRole('link', { name: 'pilot #7 <b>Close the task</b>' });
    await issue.waitFor();
    assert.equal(await issue.getAttribute('href'), instance + '/team/demo/issues/7');
    assert.match(await page.locator('article').innerText(), /Blocked/);
    const hidden = page.waitForResponse(
      (response) =>
        response.url() === base + '/api/demo/links?task=1.0.2' && response.status() === 200,
    );
    revoked = true;
    controller.enqueue(Buffer.from('data: {"slug":"demo","event":"start"}\n\n'));
    assert.deepEqual(await (await hidden).json(), { issues: [] });
    await issue.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'List', exact: true }).click();
    await page.getByText('Requires phases 1.0').waitFor();
    await page.getByRole('button', { name: /Ship the release/ }).press('Enter');
    await page.locator('article').waitFor();
    await page.setViewportSize({ width: 380, height: 820 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

    await page.getByRole('searchbox').fill('DeployXYZ');
    await page.getByText('No matching tasks.').waitFor();
    await page.getByRole('searchbox').fill('');
    revision = 9;
    const notify = () =>
      controller.enqueue(Buffer.from('data: {"slug":"demo","event":"start"}\n\n'));
    notify();
    await page.getByText(/Revision 9/).waitFor();
    revision = 10;
    controller.close();
    await page.getByText(/Revision 10 · Live/).waitFor({ timeout: 12000 });
    // A hung read must expire, clear private content and allow the next reconnect.
    await page.route('**/api/demo/graph', () => {}, { times: 1 });
    notify();
    await page.getByRole('alert').waitFor({ timeout: 22000 });
    assert.equal(await page.locator('article,.browser').count(), 0);
    revision = 11;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.getByText(/Revision 11 · Live/).waitFor();
    denied = true;
    controller.close();
    await page.getByRole('alert').waitFor();
    assert.equal(await page.locator('article,.browser').count(), 0);
    assert.deepEqual(errors, []);
    console.log(
      'PASS private issue link, escaped title, forge denial, keyboard activation, dependencies, phase links, list, search, mobile width, streamed refresh, timeout recovery, revocation',
    );
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
