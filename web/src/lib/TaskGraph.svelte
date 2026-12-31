<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { fetchGraph, subscribeStream, type GraphPayload, type GraphTask } from './api';
  import { indexGraph } from './graph.js';

  import IssueLinks from './IssueLinks.svelte';
  export let issueLinks = false;
  export let slug: string;
  let graph: GraphPayload | null = null;
  let error = '';
  let live = false;
  let selected = '';
  let query = '';
  let list = false;
  let phaseFilter = '';
  let detail: HTMLElement;

  $: index = indexGraph(graph?.phases ?? []);
  $: focus = index.byId.get(selected) ?? index.tasks.find(t => t.ready) ?? index.tasks[0];
  $: upstream = focus?.prerequisites ?? [];
  $: downstream = index.dependents.get(focus?.id ?? '') ?? [];
  $: groups = (graph?.phases ?? []).filter(p => !phaseFilter || p.id === phaseFilter)
    .map(p => ({ ...p, tasks: p.tasks.filter(t =>
      (t.id + ' ' + t.title).toLowerCase().includes(query.trim().toLowerCase())) }))
    .filter(p => p.tasks.length);

  function status(task: GraphTask) {
    return task.ready ? 'Ready' : task.blocked_by.length ? 'Blocked' : task.status.replaceAll('_', ' ');
  }

  async function choose(id: string) {
    selected = id;
    list = false;
    await tick();
    detail?.focus();
  }

  onMount(() => {
    let active = true;
    let stream: EventSource | null = null;
    let pending = false;
    let queued: boolean | undefined;
    async function refresh(openStream = true) {
      if (!active) return;
      if (pending) {
        // Preserve a refused stream's polling-only retry even during a graph fetch.
        queued = (queued ?? true) && openStream;
        return;
      }
      pending = true;
      try {
        const next = await fetchGraph(slug);
        if (!active) return;
        graph = next;
        error = '';
        if (!next.phases.some(p => p.id === phaseFilter)) phaseFilter = '';
        if (!stream && openStream) {
          stream = subscribeStream([slug], () => void refresh());
          stream.onopen = () => { live = true; void refresh(); };
          stream.onerror = () => {
            live = false;
            if (stream?.readyState === EventSource.CLOSED) {
              stream = null;
              // Recheck access immediately without repeatedly opening a refused stream.
              void refresh(false);
              return;
            }
            void refresh();
          };
        }
      } catch (e) {
        if (!active) return;
        graph = null;
        selected = query = phaseFilter = '';
        live = false;
        stream?.close();
        stream = null;
        error = e instanceof Error ? e.message : 'Cannot load this project';
      } finally {
        pending = false;
        if (queued !== undefined) {
          const next = queued;
          queued = undefined;
          void refresh(next);
        }
      }
    }
    void refresh();
    const reconnect = () => void refresh();
    const timer = setInterval(reconnect, 30000);
    window.addEventListener('online', reconnect);
    return () => {
      active = false;
      window.removeEventListener('online', reconnect);
      clearInterval(timer);
      stream?.close();
    };
  });
</script>

<main>
  <nav><a href="/">Projects</a> / <a href={`/p/${encodeURIComponent(slug)}`}>{slug}</a> / Task graph</nav>
  <header>
    <div>
      <h1>Task graph</h1>
      {#if graph}
        <p>{index.tasks.length} tasks · {index.tasks.filter(t => t.ready).length} ready · Revision {graph.revision} · {live ? 'Live' : 'Polling'}</p>
      {/if}
    </div>
    {#if graph}
      <div class="tabs">
        <button aria-pressed={!list} on:click={() => list = false}>Graph</button>
        <button aria-pressed={list} on:click={() => list = true}>List</button>
      </div>
    {/if}
  </header>
  {#if error}
    <p role="alert">{error}</p>
  {:else if !graph}
    <p role="status">Loading tasks…</p>
  {:else if !focus}
    <p>No tasks in this project.</p>
  {:else}
    <div class="filters">
      <input type="search" aria-label="Find tasks" placeholder="Find a task by ID or title" bind:value={query} />
      <select aria-label="Filter by phase" bind:value={phaseFilter}>
        <option value="">All phases</option>
        {#each graph.phases as p}
          <option value={p.id}>{p.id} · {p.title}</option>
        {/each}
      </select>
    </div>
    <div class="workspace" class:list>
      <section class="browser" aria-label="Tasks by phase">
        {#each groups as phase (phase.id)}
          <h2>{phase.id} · {phase.title}</h2>
          {#if list && phase.prerequisites.length}
            <p>Requires phases {phase.prerequisites.join(', ')}</p>
          {/if}
          {#each phase.tasks as task (task.id)}
            <button class="row" class:current={task.id === focus.id} aria-pressed={task.id === focus.id}
              on:click={() => choose(task.id)}>
              <small>{task.id} · {status(task)}</small>
              {task.title}
              {#if list}
                {#if task.prerequisites.length}<small>Requires tasks {task.prerequisites.join(', ')}</small>{/if}
                {#if task.blocked_by.length}<small>Blocked by {task.blocked_by.join(', ')}</small>{/if}
                {#if index.dependents.get(task.id)?.length}
                  <small>Dependents {index.dependents.get(task.id)?.map(t => t.id).join(', ')}</small>
                {/if}
              {/if}
            </button>
          {/each}
        {:else}
          <p>No matching tasks.</p>
        {/each}
      </section>
      {#if !list}
        <section class="detail" tabindex="-1" bind:this={detail} aria-label="Selected task" aria-live="polite">
          <h2>Phase {focus.phase.id} · {focus.phase.title}</h2>
          <div class="phase">
            {#each focus.phase.prerequisites as id}
              {@const p = index.byPhase.get(id)}
              <button class:blocked={!p?.complete} disabled={!p?.tasks.length}
                on:click={() => p && choose(p.tasks[0].id)}>
                Phase {id} · {p?.title ?? 'Unknown'} · {p?.complete ? 'Complete' : 'Incomplete'} →
              </button>
            {:else}
              <small>No phase prerequisites</small>
            {/each}
            <strong>Phase {focus.phase.id}</strong>
            {#each index.following.get(focus.phase.id) ?? [] as p}
              <button disabled={!p.tasks.length} on:click={() => choose(p.tasks[0].id)}>→ Phase {p.id} · {p.title}</button>
            {/each}
          </div>
          <div class="flow">
            <div>
              <h3>Prerequisites</h3>
              {#each upstream as id}
                {@const t = index.byId.get(id)}
                <button class="node" class:blocked={focus.blocked_by.includes('task ' + id)}
                  disabled={!t} on:click={() => choose(id)}>
                  <small>{id} · {t ? status(t) : 'Unknown'}</small>{t?.title ?? id}
                </button>
              {:else}<p>None</p>{/each}
            </div>
            <span aria-hidden="true">→</span>
            <div>
              <h3>Selected task</h3>
              <article>
                <small>{focus.id} · {status(focus)}</small>
                <strong>{focus.title}</strong>
                {#if focus.parallel_group}<small>Group {focus.parallel_group}</small>{/if}
              </article>
              {#if focus.blocked_by.length}<p class="reason">Blocked by {focus.blocked_by.join(', ')}</p>{/if}
            </div>
            <span aria-hidden="true">→</span>
            <div>
              <h3>Dependents</h3>
              {#each downstream as t}
                <button class="node target" on:click={() => choose(t.id)}>
                  <small>{t.id} · {status(t)}</small>{t.title}
                </button>
              {:else}<p>None</p>{/each}
            </div>
          </div>
          {#if issueLinks}
            {#key focus}
              <IssueLinks {slug} task={focus.id} />
            {/key}
          {/if}
        </section>
      {/if}
    </div>
  {/if}
</main>

<style>
  main { max-width: 1240px; margin: 2rem auto; padding: 0 1rem; color: #163739; font: 15px/1.45 system-ui, sans-serif; overflow-wrap: anywhere }
  a { color: #125459 }
  nav, p, small { color: #53676b }
  nav, small { font-size: .85rem }
  h1 { margin: 0; letter-spacing: -.04em }
  h2 { margin: 0; font-size: 1rem }
  h3 { font-size: .85rem; margin: 0 0 .7rem }
  p { margin: .4rem 0 }
  header, .filters, .tabs, .phase { display: flex; align-items: center; gap: .6rem; flex-wrap: wrap }
  header { justify-content: space-between; margin: 1.2rem 0 }
  .filters { margin-bottom: 1rem }
  input, select, button, article { border: 1px solid #b9cdcd; border-radius: .55rem; padding: .65rem .85rem; background: white; color: inherit; font: inherit; max-width: 100%; box-sizing: border-box }
  button { cursor: pointer; text-align: left }
  button:hover, .current { background: #e6f4ef; border-color: #197068 }
  button:focus-visible, .detail:focus-visible { outline: 3px solid #268c9b; outline-offset: 2px }
  .tabs [aria-pressed=true], article { background: #125459; color: white; border-color: #125459 }
  .workspace { display: grid; grid-template-columns: minmax(235px, 25%) minmax(0, 1fr); gap: 1rem }
  .workspace.list { display: block }
  .browser { overflow: auto; max-height: 66vh; padding: .4rem; min-width: 0 }
  .list .browser { max-height: none }
  .browser h2 { padding: .6rem 0 }
  small { display: block; margin-bottom: .25rem }
  .row, .node { width: 100%; display: block; margin-bottom: .6rem }
  .detail { background: #f6f9f9; padding: 1.25rem; border: 1px solid #dbe6e6; border-radius: .8rem; align-self: start }
  .phase { margin: 1rem 0 1.4rem; padding-bottom: 1rem; border-bottom: 1px dashed #9eb8bb; font-size: .85rem }
  .phase button { border-style: dashed }
  .flow { display: grid; grid-template-columns: minmax(0,1fr) auto minmax(0,1.1fr) auto minmax(0,1fr); gap: .55rem }
  .flow span { font-size: 1.3rem; padding-top: 3rem; color: #547677 }
  .target { border-color: #6b96c1; background: #edf5fe }
  article { padding: 1rem; font-size: 1.06rem }
  article small { color: #ceefea }
  .blocked, .reason { color: #874409; background: #fff3da; border-color: #d99c56 }
  .reason { padding: .55rem; border-radius: .5rem; font-size: .85rem }
  @media (max-width: 900px) {
    .workspace { display: flex; flex-direction: column }
    .browser { max-height: 32vh }
  }
  @media (max-width: 620px) {
    .flow { display: flex; flex-direction: column }
    .flow span { transform: rotate(90deg); padding: 0; align-self: center }
    .filters > * { width: 100% }
  }
</style>
