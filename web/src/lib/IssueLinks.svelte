<script lang="ts">
  import { onMount } from 'svelte';
  export let slug: string;
  export let task: string;
  let issues: { repository: string; number: string; url: string; title: string; state: string }[] = [];

  onMount(() => {
    const controller = new AbortController();
    fetch('/api/' + encodeURIComponent(slug) + '/links?task=' + encodeURIComponent(task), {
      cache: 'no-store', signal: controller.signal,
    }).then(async response => {
      if (response.ok) issues = (await response.json()).issues;
    }).catch(() => { issues = []; });
    return () => controller.abort();
  });
</script>

{#if issues.length}
  <h3>Linked issues</h3>
  <ul>
    {#each issues as issue}
      <li>
        <a href={issue.url} rel="noreferrer noopener" target="_blank">
          {issue.repository} #{issue.number} {issue.title}</a> · {issue.state}
      </li>
    {/each}
  </ul>
{/if}

<style>
  a { color: #12646a }
  li { margin-block: .45rem }
</style>
