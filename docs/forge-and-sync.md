# Forge issues, task graphs and local roadmaps

[Phase 6.1](todo.json) connects a checkout to a hub and lets a dashboard
viewer follow a task to a private Forgejo issue. Offline copies, snapshots
and Forgejo access are opt-in. See the [rehearsal and deployment checklist](#rehearse-rollout-and-recovery)
before moving a team to a shared project.

## What happens today

The hub opens the file named by a project's `todo_path` in its registry.
For this repository the [sample registry](../deploy/registry.json) points
`tidetable` at `projects/tidetable/todo.json`. [Compose](../docker-compose.yml)
mounts `./projects` for hub writes. The tracked `docs/todo.json` in a developer's
checkout is a separate file. Registering a repository URL does not clone it,
import its issues or pull changes. If both processes open the same physical
file, they see the same data, but a local writer bypasses hub authorization
and the hub's event transaction.

| Choice today | Where the change lands |
| --- | --- |
| `tidetable --local ready docs/todo.json` and local task commands | The checkout. Git transports committed changes. |
| `tidetable --server https://hub.example ready tidetable` and remote task commands | The registered hub file. The client sends a slug and receives JSON. |
| `tidetable --server https://hub.example run tidetable --repo .` | The hub manages task state. The runner works on code in Git and leaves the checkout's roadmap alone. |

[Connect a checkout](integration-guide.md#connect-a-checkout) to use its
hub project by default. Use `--local` for a linked checkout's local file.
In unlinked checkouts an explicit local file wins over an inherited `TIDETABLE_SERVER`. Use explicit
`--server` and a slug for hub work. The [remote client](../tidetable/remote.py)
does not merge files. The [projector](../tidetable/projector.py) copies data
from the hub to a read model. Events notify subscribers and support replay.
Neither reconstructs or updates a developer's local roadmap.

## Recommendation for a team

**One writable roadmap per project.** Keep local-only projects working as
they do today. For a shared project, use the hub for live work. Keep the Git
copy as a generated, reviewable snapshot only if the team needs one.

1. **Plan the migration (6.1.3).** Show a comparison of project identity, task IDs, phase
   dependencies, conflicts and active claims. If both sides have history,
   resolve differences explicitly before cutover. Back up both, pause writes,
   validate and seed an empty hub once. Never replace a populated hub on link.
2. **Remember the project.** Use `tidetable --server URL connect PROJECT`.
   Each user trusts the destination on their own machine. The checkout
   cannot supply a server through its own configuration. Inspect the saved
   default with `tidetable connection`.
3. **Work online.** Have the CLI, graph, runner and dashboard read the same
   project. Use existing hub verbs with stale-write checks where supported.
   An event triggers a refresh. After reconnection fetch fresh state. Never
   translate a Git merge into claims, completion or release actions.
4. **Read offline.** Opt in to a [private graph cache](#offline-graphs-and-milestones)
   only for projects that allow stale local copies.
5. **Record milestones.** Export a private progress report from one hub
   revision. Publication to a repository requires a separate visibility
   review and is never automatic.

**Lowest effort now:** use the explicit server command above for a shared
project and stop dual entry after a deliberate cutover. Until then, keep
this repo's local roadmap workflow. Avoid automatic bidirectional JSON merges.
Two workers can otherwise both believe they acquired the same task.

## Offline graphs and milestones

Use a personal bearer token in `TIDETABLE_TOKEN`. Both clients use
`private-graphs` in the OS user's TideTable configuration directory, outside
Git. Keep this directory private (0700 on Unix, inherited user-only access
on Windows). The files are plaintext. A digest of the hub URL, project slug
and credential separates entries. Using a shared token in a shared OS
account also shares these files. Clear the cache before rotating credentials.

In a linked checkout, or with an explicit server and project slug, run

```bash
tidetable graph --cache
tidetable graph --offline
tidetable graph
tidetable graph --snapshot rc1 --visibility private
tidetable graph --logout
```

`--cache` opts in. `--offline` makes no request and always returns
`stale: true` and a UTC `refreshed_at` alongside the graph. Only graph reads
support offline mode. No command falls back to the cache on a network
failure. Reconnect with `connect` or read `graph` online to refresh it.
A denied project request, `disconnect` or `graph --logout` clears the
current credential's cache. The latter leaves the checkout connected.
This is local cache logout only. Remove the token from the shell separately
and revoke it on the hub if needed. Revocations cannot reach a disconnected
machine. Avoid caching sensitive projects.

The snapshot command always reads online and requires explicit private
visibility. It returns the output path, source revision and `changed`.
The JSON report includes the project, phase and task IDs, titles,
prerequisites and durable status. Active work appears as pending. It omits
readiness, worker identity, leases, event history, credentials and issue
data. Titles remain visible so keep secrets out of them. The report is
separate from the refreshable cache and survives logout. Delete it when
retention ends. Never use it to restore a hub or as a second writable todo.

An unchanged report keeps its original revision and file. If the file has
been edited, preserve the edits separately and restore the original bytes
or choose a new milestone name. The checksum detects accidental edits.
Use a new name after rolling a hub back to an older revision.

## Migrate a stopped project

Use the Python operator CLI for either hub implementation. Run it as the
hub file owner, with filesystem access to the trusted source and the exact
registered `todo_path`. Check the registry and volume mounts first. The
command works on files, ignores checkout links and does not contact a
server. It does not migrate accounts, tokens or sessions.

1. Pause local editors, runners, hub writers and the projector. Stop the
   hub and keep other writers paused until verification. If moving between
   machines, securely stage the source and its adjacent `.events.jsonl` and
   `.conflicts.jsonl` together. Review the history and agent configuration
   before making them available to project members.
2. Preview with `tidetable migrate docs/todo.json projects/demo/todo.json`.
   Check the absolute paths, project names, phase and task IDs, prerequisite
   changes (local first), history counts, claims and file hashes. Repair
   invalid data and finish, reset or let active leases expire before seeding.
3. Supply the exact preview revision and a new private backup directory
   outside Git. For example, in a shell with `REV` set to that revision:

```bash
tidetable migrate docs/todo.json projects/demo/todo.json --apply "$REV" --backup /private/demo-before
```

The command locks both roadmaps, validates them again and checks for
changes to either file or log. It copies and verifies both sides before
writing. A destination must be absent or a matching empty project with
no history. To retain an existing hub, explicitly add `--keep-hub`. That
backs up both sides without changing either. Reconcile divergent work
manually, preview again and never merge owner labels into live claims.

4. Start the hub with writers still paused. Check `list`, `history` and
   `ready` using the intended identity. Connect each checkout, retire
   independent local writers and resume work. Keep the backup private.
5. On failure, stop the hub again. The same command with `--rollback`
   instead of `--apply` and `--backup` restores the original hub files:

```bash
tidetable migrate docs/todo.json projects/demo/todo.json --rollback /private/demo-before
```

A write error triggers automatic recovery. After interruption the backup
can recover a partial install. Each file must still match its before or
seeded bytes. If the hub has newer work, preserve it and reconcile manually.
The source is never rewritten. Disconnect linked clients before resuming
local work.

## Explore a project graph

Open **Task graph** from the project page or visit `/p/<slug>/graph`.
Select a task by title or ID. The center card shows the current task,
with immediate prerequisites to its left and direct dependents to its
right. A separate dashed row shows phase dependencies. Amber indicates
an unmet prerequisite. Select any adjacent card to follow that edge.
Use Tab and Enter to move between tasks. **List** groups text equivalents
by phase, including blockers. Search and the phase filter narrow the
navigator without hiding dependencies of the selected task.

The graph reads `GET /api/<slug>/graph` using the current dashboard session.
It refreshes on events and reconnection and polls every 30 seconds for
changes that emit no event. A denied read or a 15-second request timeout
clears the graph. Reconnecting or the next poll retries the read. To run the
browser rehearsal in `web/`, run `npm ci`, `npm run build` and
`npm run test:graph`. Set `TT_CHROME` to a local Chromium executable if the
Playwright browser is unavailable. The test uses an isolated loopback server,
fixture identity and simulated stream. It checks keyboard activation, mobile
width, reconnect and revocation without signing in to a live deployment.

## Configure the read-only Forgejo pilot

Set `TK_FORGEJO_CONFIG` on the dashboard server to the absolute path of a
private JSON file outside Git. Mount it read-only, restrict access to the
dashboard account and restart the dashboard after changes. Leave it unset
to disable the connector. For example, replace the placeholders below
with the actual 64-character lowercase dashboard principal hash, Forgejo
numeric IDs as strings and that viewer's token.

```json
[{
  "project": "demo",
  "name": "pilot",
  "instance": "https://forge.example",
  "id": "42",
  "viewers": {
    "<dashboard-principal>": {"userId": "5", "token": "<viewer-read-token>"}
  }
}]
```

Use an HTTPS origin without a path or trailing slash. Configure one alias
per project and repository. On a disposable Forgejo 17.0.5 instance,
`read:user`, `read:repository` and `read:issue` sufficed for a private
repository. Use a separate token for each viewer. The dashboard verifies
the Forgejo user and resolves the repository by ID on lookup. An unmapped
viewer, failed request or mismatched identity hides the issue. Revoke the
token at Forgejo to disable it immediately for future reads.

For the pilot, a signed-in Maintainer can link an existing issue using
this request from the dashboard origin. Change `link` to `unlink` to remove it.

```js
await fetch('/api/demo/links', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({action: 'link', task: '1.0.2', repository: 'pilot', number: '7'})
})
```

Select the task in the graph to see the linked title, number and state.
The graph rechecks on refresh. A closed issue leaves a blocked task blocked.
Single lookups use the issue number. The adapter also provides an iterator
for reconciliation that reads all states until an empty page, filtering
out pull requests even when the server includes them.

## Optional Forgejo synchronization

For a single dashboard process, add a `sync` property alongside `viewers`
in a mapping and restart the dashboard. Use a dedicated read-only account
with the same three read scopes, access only to the mapped repository and
an independent random webhook secret of at least 32 characters per mapping.

```json
"sync": {
  "userId": "12",
  "token": "<background-read-token>",
  "secret": "<unique-random-webhook-secret>"
}
```

Create a [Forgejo webhook](https://forgejo.org/docs/latest/user/repository/webhooks/)
for issue events with JSON POST to
`https://dashboard.example/hooks/forgejo/demo/pilot`. Replace `demo` and
`pilot` with the project slug and mapping alias. Set the matching secret
in Forgejo. Keep the URL free of credentials. The handler verifies the
signature over the original bytes and checks the repository ID. It accepts
up to 512 KiB, queues the delivery in dashboard SQLite and remembers
completed delivery IDs for seven days. A 202 means queued, a 204 means
duplicate or ignored. Unauthenticated browser requests cannot read links
through this endpoint.

Once initialized, the dashboard checks the queue every two seconds. Each
mapping scans linked repositories on startup and hourly. The worker reads
one page per turn and gives queued deliveries a turn between pages.
A failed page resumes at that page while the process stays up. Failed
reads back off from five seconds to one hour and
respect longer Retry-After delays. Check dashboard logs for deferred
mappings and verify the token, repository ID and permissions. On restart
pending deliveries resume and the first scan runs again. Remove `sync`
and restart to disable the worker, then remove the webhook and revoke the
background token. The viewer path still requires its own credentials.

Only the observed revision, URL and number of existing links can change.
Issue state and title come from a fresh viewer read. No agent receives
the webhook payload and no hub mutation is performed.

## Install the Forgejo Tasks tab

The [installer](../integrations/forgejo/tasks_tab.py) manages Forgejo's
[custom repository tabs](https://forgejo.org/docs/latest/contributor/customization/).
Use Python 3.9 or newer on the host with the custom directory mounted.
Confirm `forgejo --version` and the `CustomPath` printed at startup.
The installer takes the version you supply and accepts 17.0.x. Installation,
mapping changes and removal were exercised on a disposable 17.0.5 instance.

Pass the numeric Forgejo repository ID and TideTable project slug for
each repository. Verify the ID against the target instance before installing.
Use the dashboard origin alone, without credentials or a trailing slash.
Anyone able to see a mapped repository header can see this origin and slug.
The dashboard independently requires sign-in and an active project grant.

```bash
python integrations/forgejo/tasks_tab.py install --custom /data/gitea --version 17.0.5 --dashboard https://dashboard.example --map 42=demo --map 57=tools
```

Restart Forgejo. Open repository 42 and check that **Tasks** leads to
`/p/demo/graph`. Verify that another, unmapped repository has no tab.
The link works independently of issue synchronization. A repository rename
keeps the same ID. Review mappings after a transfer or restore.

For updates, rerun install with the complete mapping list. Omitted mappings
disappear. The installer owns only `templates/custom/extra_tabs.tmpl` and
refuses to replace or remove an existing unmanaged or edited file. Preserve
local customizations and merge manually if necessary. Before upgrading
Forgejo outside the supported series, remove the managed tab and test the
new repository header in staging. Restart after replacing or removing it.

```bash
python integrations/forgejo/tasks_tab.py remove --custom /data/gitea
```

On unsupported versions or hosts without template access, add this to the
repository README instead. Delete the line to remove the link.

```markdown
[Tasks](https://dashboard.example/p/demo/graph)
```

## Rehearse rollout and recovery

Use the [shared rehearsal](../tests/parity/forgejo.py) on a development
machine with Python, Git, Docker, Node and a built Rust hub. From the project
root, install the dashboard dependencies, build the hub and pull the pinned
test image. Use `tidetable.exe` in the final command on Windows.

```bash
npm ci --prefix web
cargo build --manifest-path crates/tidetable-core/Cargo.toml
docker pull codeberg.org/forgejo/forgejo:17.0.5
python tests/parity/forgejo.py crates/tidetable-core/target/debug/tidetable
```

The rehearsal creates a loopback-only Forgejo container, a private repository
and a temporary viewer token. It clones the repository and seeds a stopped
project from a sample roadmap. For each hub it grants Maintainer access to
a fixture identity, connects the checkout using a read-scoped credential,
caches a graph and reads it offline. The dashboard signs real hub requests.
It links and unlinks a private issue, checks the graph is unchanged, then
revokes the grant. The next CLI read must fail and clear the cache. Finally
the test disconnects, stops the hub, rolls back the migration and compares
the local bytes. It removes its container and volumes on exit.

The Tidepool identity response is simulated. Forgejo API requests use a
loopback transport in the fixture. Production TLS, DNS, provider login and
webhook delivery through your reverse proxy still require a staging check.
Run `cargo test` in `crates/tidetable-core` with `TIDETABLE_PYTHON` set to
the Python interpreter for the shared claim, replay, permission, migration
and offline tests. Run `npm test` in `web` for webhook and session tests.

### Deployment checklist

1. Back up the hub registry, access and token databases, roadmap files,
   event and conflict logs, and dashboard SQLite database while writers
   are stopped. Keep configuration secrets separately protected.
2. Verify the hub issuer and dashboard proof key, use multi-user mode and
   grant access per project. Confirm a read-only user cannot link issues.
   Give operators Maintainer only where required. Test a personal CLI token
   against both an allowed project and one outside its scope.
3. Preview migration, resolve divergent histories and seed only an empty
   project. Reopen the hub, connect a checkout and compare the live graph
   revision with a second client. Run one dashboard process for webhook
   reconciliation. Mount the private mapping file read-only and set
   `TK_FORGEJO_CONFIG` inside that process.
4. Test a private issue, an unmapped viewer and a revoked viewer. Confirm
   a signed issue delivery returns 202 and a repeat returns 204. Check that
   subsequent graph reads show current issue state without a task change.
   Verify the repository tab and fallback link separately.
5. To retire the connector, unlink while both permissions still exist,
   remove the webhook and Tasks tab, disable the mapping, restart the
   dashboard and revoke its Forgejo tokens. Remove private snapshots
   according to retention policy and clear each user's cache before
   discarding their credential. Disconnect checkouts before retiring a hub.
6. For rollback, stop all writers. Use the migration backup only while
   the seeded state still matches. Preserve newer work and reconcile it
   separately if the rollback guard refuses. Restore access and dashboard
   databases from consistent backups where necessary, recheck grants and
   revocations, then verify the intended writer before resuming work.

## Issue adapters

| Host | First integration | Detail to verify |
| --- | --- | --- |
| Forgejo | [REST API](https://forgejo.org/docs/latest/user/api/usage/) and [repository webhooks](https://forgejo.org/docs/latest/user/repository/webhooks/) | Inspect the instance's OpenAPI schema, paginate, test issue events and distinguish pull requests. |
| Gitea | [API](https://docs.gitea.com/development/api-usage/) and [issue webhooks](https://docs.gitea.com/usage/repository/webhooks/) | Share fixtures where possible. Test headers, payloads and pagination separately from Forgejo. |
| GitHub | [GitHub App webhooks](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/using-webhooks-with-github-apps) and [Issues API](https://docs.github.com/en/rest/issues/issues) | Request access only to selected repositories. Filter entries with a `pull_request` field. |
| GitLab | [Project Issues API](https://docs.gitlab.com/api/issues/) and [issue events](https://docs.gitlab.com/user/project/integrations/webhook_events/) | Use the project ID and issue IID for lookups. Preserve the instance and global ID. Test confidential issues. |
| Bitbucket Cloud | Map the repository to a configured [Jira Cloud project and issue search](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-search/) or import a previously saved export | [Atlassian retired native issues and their API](https://community.atlassian.com/forums/discussion/3193882/announcing-sunset-of-bitbucket-issues-and-wikis). Confirm the actual tracker for each installation, including Data Center. |
| Bitbucket Data Center | Use the [linked Jira instance](https://confluence.atlassian.com/bitbucketserver101/link-bitbucket-with-jira-1721011344.html) when configured | Determine whether Jira runs in Cloud or Data Center before choosing the API and credentials. |

### Dashboard connector contract

The dashboard server owns the `issue_links` table in its private SQLite
database. This keeps the same identity checks for the Python and Rust hubs
and leaves the roadmap, scheduler and event log untouched. Include this
database in protected backups. Enable only named mappings with a project
slug, provider, HTTPS instance origin, stable repository ID and local alias.
Both hubs supply the current account, effective roles and task IDs through
the signed project list request.

An adapter implements `read(principal, { number, id? })`. It must verify the
viewer's current access and return either nothing or an issue with stable
string IDs for repository and issue, display number, canonical URL, revision,
title and state. Use `kind: "issue"`. Reject pull requests and service-only
access. Keep credentials and issue bodies out of responses and storage.

With a configured connector, `GET /api/<slug>/links?task=<id>` returns
only currently visible issues. Same-origin JSON POST to the same path takes
`action` (link or unlink), `task`, `repository` (configured alias) and
`number` (string). The dashboard verifies Maintainer access before lookup
and again before changing links. Duplicate links are idempotent. Linking
the same issue to another task returns 409. A changed stable ID quarantines
the association for review. A failed lookup never falls back to cached data.

### What a link means

A maintainer links one existing task to an issue. Store the hub project and
stable task ID alongside provider, instance, repository ID, issue ID, display
number, URL and last observed revision in a separate link table. Keep the
external identity unique per mapping. Reconcile renames by ID and flag
transfers for review. Issues own conversation and external state. TideTable
owns prerequisites, claims, reviews and completion.

Start with read-only provider credentials. Validate webhook authenticity using
each provider's documented mechanism, resolve configured repositories only,
deduplicate deliveries and fetch current state before applying changes.
Periodically reconcile missed events with pagination, retries and rate limits.
A duplicate, late or reopened issue must never reset or complete a task.
Treat issue text as untrusted data. Do not forward it as agent instructions.
Avoid copying private issue content into shared roadmaps. Show metadata only
when both permission systems allow it, otherwise omit the link and details.

Defer write-back. If later enabled, publish a single updatable task link or
comment with an origin marker. Never silently close an issue that tracks
several tasks or reopen work that was deliberately retired.

## Decisions for discussion

- Does Git need a milestone snapshot, or would a dashboard link suffice?
- Should a later release offer reviewed task creation from a selected label?
- Which tracker do Bitbucket users actually use?
