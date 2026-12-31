import { createHmac, timingSafeEqual } from 'node:crypto';

const hour = 3600000;
const response = (status) => new Response(null, { status });
const limit = 512 * 1024;

async function payload(request) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
}

// Each mapping has one consumer. Durable receipts double as a retry queue.
// Viewer requests always perform their own independent authorization and read.
export function forgejoSync(db, repositories, now = Date.now) {
  const routes = new Map();
  const secrets = new Set();
  for (const repo of repositories) {
    if (!repo.sync) continue;
    const { secret } = repo.sync;
    if (
      !/^[\w.-]+$/.test(repo.name) ||
      !/^[\w.-]+$/.test(repo.project) ||
      typeof secret !== 'string' ||
      secret.length < 32 ||
      secrets.has(secret)
    )
      throw Error('Use unique Forgejo hook secrets and URL-safe aliases');
    secrets.add(secret);
    const key = JSON.stringify([repo.project, repo.instance, repo.id]);
    routes.set('/hooks/forgejo/' + repo.project + '/' + repo.name, {
      repo,
      key,
      secret,
      client: repo.sync,
      nextScan: 0,
      page: 1,
      iterator: null,
      preferDelivery: false,
      resume: 0,
      failures: 0,
    });
  }
  if (!routes.size) return null;
  db.exec(`CREATE TABLE IF NOT EXISTS forgejo_receipts (
    mapping TEXT NOT NULL, delivery TEXT NOT NULL, issue TEXT NOT NULL,
    received INTEGER NOT NULL, finished INTEGER,
    PRIMARY KEY(mapping, delivery)
  );
  CREATE INDEX IF NOT EXISTS forgejo_pending ON forgejo_receipts(mapping) WHERE finished IS NULL;
  CREATE INDEX IF NOT EXISTS forgejo_expiry ON forgejo_receipts(finished)`);
  const receipt = db.prepare('INSERT OR IGNORE INTO forgejo_receipts VALUES (?,?,?,?,NULL)');
  const queued = db.prepare(
    'SELECT rowid,issue FROM forgejo_receipts WHERE mapping=? AND finished IS NULL ORDER BY rowid LIMIT 1',
  );
  const finish = db.prepare('UPDATE forgejo_receipts SET finished=? WHERE rowid=?');
  const purge = db.prepare('DELETE FROM forgejo_receipts WHERE finished<?');
  const links = db.prepare(`SELECT issue,number,revision FROM issue_links WHERE
    project=? AND provider='forgejo' AND instance=? AND repository=? AND review=0`);
  const update = db.prepare(`UPDATE issue_links SET number=?,url=?,revision=? WHERE
    project=? AND provider='forgejo' AND instance=? AND repository=? AND issue=? AND revision=? AND review=0`);

  async function receive(request, path) {
    const route = routes.get(path);
    if (!route) return response(404);
    if (request.method !== 'POST') return response(405);
    const signature = request.headers.get('x-forgejo-signature') || '';
    const delivery = request.headers.get('x-forgejo-delivery') || '';
    if (!/^[0-9a-f]{64}$/i.test(signature)) return response(403);
    if (!/^[\w-]{1,128}$/.test(delivery)) return response(400);
    const body = await payload(request);
    if (!body) return response(413);
    const expected = createHmac('sha256', route.secret).update(body).digest();
    if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) return response(403);
    if (request.headers.get('x-forgejo-event') !== 'issues') return response(204);
    let event;
    try {
      event = JSON.parse(body.toString());
    } catch {
      return response(400);
    }
    if (
      !Number.isSafeInteger(event?.repository?.id) ||
      String(event.repository.id) !== route.repo.id
    )
      return response(403);
    if (!Number.isSafeInteger(event.issue?.id) || event.issue.id <= 0 || event.issue.pull_request)
      return response(400);
    const inserted = receipt.run(route.key, delivery, String(event.issue.id), now());
    return response(inserted.changes ? 202 : 204);
  }

  async function processRoute(route) {
    const { repo, client, key } = route;
    if (route.resume > now()) return;
    // Give both a long scan and a busy delivery queue a turn. A page is
    // committed before the cursor advances, so retry never skips a page.
    const due = route.nextScan <= now();
    const job = !due || route.preferDelivery ? queued.get(key) : null;
    if (!due && !job) return;
    route.preferDelivery = !job;
    const identity = [repo.project, repo.instance, repo.id];
    const rows = new Map(links.all(...identity).map((row) => [row.issue, row]));
    function apply(issue) {
      const row = rows.get(issue?.id);
      if (
        !row ||
        issue.repository !== repo.id ||
        issue.kind !== 'issue' ||
        !Number.isFinite(Date.parse(issue.revision)) ||
        Date.parse(issue.revision) < Date.parse(row.revision)
      )
        return;
      update.run(issue.number, issue.url, issue.revision, ...identity, issue.id, row.revision);
    }
    try {
      if (!job) {
        route.iterator ??= client.pages(route.page);
        const batch = rows.size ? await route.iterator.next() : { done: true };
        if (batch.done) {
          route.iterator = null;
          route.page = 1;
          route.nextScan = now() + hour;
        } else {
          for (const issue of batch.value) apply(issue);
          route.page++;
        }
      } else {
        const row = rows.get(job.issue);
        if (row) {
          const issue = await client.read({ number: row.number });
          if (issue?.id === row.issue) apply(issue);
        }
        finish.run(now(), job.rowid);
      }
      route.resume = now() + 1000;
      route.failures = 0;
    } catch (e) {
      const backoff = Math.min(hour, 5000 * 2 ** Math.min(route.failures++, 10));
      if (!job) {
        route.iterator = null;
        if (route.page > 10000) {
          route.page = 1;
          route.nextScan = now() + hour;
        }
      }
      route.resume = now() + Math.max(backoff, e.retryMs || 0);
      console.warn('Forgejo reconciliation deferred for', repo.project, repo.name);
    }
  }
  const running = new Set();
  async function tick() {
    purge.run(now() - 7 * 24 * hour);
    await Promise.all(
      Array.from(routes.values(), async (route) => {
        if (running.has(route)) return;
        running.add(route);
        try {
          await processRoute(route);
        } finally {
          running.delete(route);
        }
      }),
    );
  }
  return { receive, tick };
}
