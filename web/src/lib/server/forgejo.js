import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';

const numeric = (value) => typeof value === 'string' && /^[1-9][0-9]*$/.test(value);
const matches = (value, expected) => Number.isSafeInteger(value) && String(value) === expected;

export function forgejoRepositories(env) {
  const file = env.TK_FORGEJO_CONFIG;
  if (!file) return [];
  if (!isAbsolute(file)) throw Error('Expected an absolute Forgejo configuration path');
  return JSON.parse(readFileSync(file, 'utf8')).map((config) => forgejoRepository(config));
}

export function forgejoRepository({ project, name, id, instance, viewers, sync }, request = fetch) {
  if (
    !numeric(id) ||
    !instance.startsWith('https://') ||
    new URL(instance).origin !== instance ||
    !viewers ||
    !Object.entries(viewers).every(
      ([key, v]) =>
        /^[0-9a-f]{64}$/.test(key) && numeric(v.userId) && typeof v.token === 'string' && v.token,
    )
  )
    throw Error('Invalid Forgejo configuration');

  if (sync && (!numeric(sync.userId) || typeof sync.token !== 'string' || !sync.token))
    throw Error('Invalid Forgejo sync identity');
  const viewer = (principal) => (Object.hasOwn(viewers, principal) ? viewers[principal] : null);
  async function open(credentials) {
    if (!credentials) return null;
    const { userId, token } = credentials;
    async function get(path) {
      const response = await request(instance + '/api/v1/' + path, {
        headers: { Authorization: 'token ' + token, Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
        cache: 'no-store',
      });
      if (!response.ok) {
        const error = Error('Forgejo read failed');
        error.status = response.status;
        const retry = response.headers.get('retry-after');
        if (retry)
          error.retryMs = /^\d+$/.test(retry)
            ? Number(retry) * 1000
            : Date.parse(retry) - Date.now();
        throw error;
      }
      return response.json();
    }
    if (!matches((await get('user')).id, userId)) return null;
    const repository = await get('repositories/' + id);
    if (!matches(repository.id, id)) return null;
    const parts = repository.full_name.split('/');
    if (parts.length !== 2 || parts.some((p) => !p || p === '.' || p === '..')) return null;
    const path = parts.map(encodeURIComponent).join('/') + '/issues';
    function issue(row) {
      if (
        row.pull_request ||
        !matches(row.repository?.id, id) ||
        !Number.isSafeInteger(row.id) ||
        row.id <= 0 ||
        !Number.isSafeInteger(row.number) ||
        row.number <= 0 ||
        row.html_url !== instance + '/' + path + '/' + row.number ||
        typeof row.title !== 'string' ||
        !['open', 'closed'].includes(row.state)
      )
        return null;
      return {
        kind: 'issue',
        repository: id,
        id: String(row.id),
        number: String(row.number),
        url: row.html_url,
        title: row.title,
        state: row.state,
        revision: row.updated_at,
      };
    }
    return { get, path: 'repos/' + path, issue };
  }

  return {
    project,
    provider: 'forgejo',
    instance,
    id,
    name,
    read: (principal, ref) => read(viewer(principal), ref),
    issues: (principal) => issues(viewer(principal)),
    sync: sync && {
      secret: sync.secret,
      read: (ref) => read(sync, ref),
      pages: (start) => pages(sync, start),
    },
  };

  async function read(credentials, { number }) {
    if (!numeric(number)) return null;
    const api = await open(credentials);
    if (!api && sync && credentials === sync) throw Error('Invalid Forgejo sync identity');
    if (!api) return null;
    // A missing issue can be retired. A missing account or repository should
    // instead keep the delivery pending until the mapping is repaired.
    const result = await api.get(api.path + '/' + number).then(api.issue, (error) => {
      if (error.status === 404) return null;
      throw error;
    });
    return result?.number === number ? result : null;
  }
  async function* issues(credentials) {
    for await (const batch of pages(credentials)) yield* batch;
  }
  async function* pages(credentials, start = 1) {
    const api = await open(credentials);
    if (!api) throw Error('No Forgejo access');
    // A server can cap the page size. Only an empty page finishes the scan.
    for (let page = start; page <= 10000; page++) {
      const rows = await api.get(api.path + '?type=issues&state=all&limit=50&page=' + page);
      if (!Array.isArray(rows)) throw Error('Invalid Forgejo page');
      if (!rows.length) return;
      yield rows.map(api.issue).filter(Boolean);
    }
    throw Error('Incomplete Forgejo scan');
  }
}
