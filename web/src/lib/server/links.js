// Only configured adapters can supply issue data. The caller supplies the verified
// principal and a fresh, signed project read, never roles from the request body.
export function issueLinks(db, repositories) {
  db.exec(`CREATE TABLE IF NOT EXISTS issue_links (
    project TEXT NOT NULL, task TEXT NOT NULL, provider TEXT NOT NULL,
    instance TEXT NOT NULL, repository TEXT NOT NULL, issue TEXT NOT NULL,
    number TEXT NOT NULL, url TEXT NOT NULL, revision TEXT NOT NULL,
    review INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(project, provider, instance, repository, issue)
  );
  CREATE INDEX IF NOT EXISTS links_by_task ON issue_links(project,task)`);
  const mappings = new Map();
  const identities = new Set();
  for (const repo of repositories) {
    if (!repo.project || !repo.provider || !repo.id || !repo.name ||
        !repo.instance.startsWith('https://') || new URL(repo.instance).origin !== repo.instance ||
        typeof repo.read !== 'function') throw Error('Invalid issue mapping');
    const key = JSON.stringify([repo.project, repo.name]);
    const identity = JSON.stringify([repo.project, repo.provider, repo.instance, repo.id]);
    if (mappings.has(key) || identities.has(identity)) throw Error('Ambiguous issue mapping');
    identities.add(identity);
    mappings.set(key, repo);
  }
  const lookup = db.prepare('SELECT * FROM issue_links WHERE project=? AND task=? ORDER BY provider,instance,repository,issue');
  const identity = 'project=? AND provider=? AND instance=? AND repository=? AND issue=?';
  const existing = db.prepare('SELECT task,review FROM issue_links WHERE ' + identity);
  const remove = db.prepare('DELETE FROM issue_links WHERE ' + identity + ' AND task=?');
  const flag = db.prepare('UPDATE issue_links SET review=1 WHERE ' + identity);
  const insert = db.prepare(`INSERT INTO issue_links(project,provider,instance,repository,issue,task,number,url,revision)
      VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`);
  const refresh = db.prepare('UPDATE issue_links SET number=?,url=?,revision=? WHERE ' + identity +
    ' AND task=? AND revision=? AND review=0');

  async function resolve(repo, principal, ref) {
    try {
      const issue = await repo.read(principal, ref);
      if (!issue?.id || !issue.number || issue.kind !== 'issue') return null;
      if (ref.id && (issue.id !== ref.id || issue.repository !== repo.id)) {
        flag.run(repo.project, repo.provider, repo.instance, repo.id, ref.id);
        return null;
      }
      const url = new URL(issue.url);
      if (issue.repository !== repo.id || url.origin !== repo.instance ||
          url.username || url.password || url.search || url.hash) return null;
      return { repository: repo.name, id: issue.id, number: String(issue.number),
        url: url.href, revision: String(issue.revision ?? ''), title: issue.title, state: issue.state };
    } catch {
      // An outage or revoked forge grant must never reveal the last cached URL.
      return null;
    }
  }

  return async function handle({ project, principal, readProject, task, change }) {
    const denied = () => new Response(null, { status: 403 });
    const missing = () => new Response(null, { status: 404 });
    if (typeof task !== 'string' || !task) return new Response(null, { status: 400 });
    async function allowed() {
      const result = await readProject();
      if (!result.ok) return false;
      const data = await result.json();
      return data.access?.principal === principal &&
        (!change || data.access.roles.includes('Maintainer')) &&
        data.phases.some(p => p.tasks.some(t => t.id === task));
    }
    if (!await allowed()) return denied();
    if (change) {
      const { action, repository, number } = change;
      if (!['link', 'unlink'].includes(action) || typeof number !== 'string' ||
          !number || number.length > 100) return new Response(null, { status: 400 });
      const repo = mappings.get(JSON.stringify([project, repository]));
      if (!repo) return missing();
      const issue = await resolve(repo, principal, { number });
      if (!issue || issue.number !== number) return missing();
      if (!await allowed()) return denied();
      const key = [project, repo.provider, repo.instance, repo.id, issue.id];
      if (action === 'unlink') {
        remove.run(...key, task);
      } else {
        insert.run(...key, task, number, issue.url, issue.revision);
        const row = existing.get(...key);
        if (row.task !== task || row.review) return new Response(null, { status: 409 });
      }
      return Response.json({ ok: true });
    }
    const visible = [];
    for (const row of lookup.all(project, task)) {
      if (row.review) continue;
      const repo = repositories.find(r => r.project === project && r.provider === row.provider &&
        r.instance === row.instance && r.id === row.repository);
      if (!repo) continue;
      const issue = await resolve(repo, principal, { number: row.number, id: row.issue });
      if (!issue || Date.parse(issue.revision) < Date.parse(row.revision)) continue;
      const key = [project, repo.provider, repo.instance, repo.id, row.issue];
      if (refresh.run(issue.number, issue.url, issue.revision, ...key, task, row.revision).changes)
        visible.push(issue);
    }
    if (visible.length && !await allowed()) return denied();
    return Response.json({ issues: visible });
  };
}
