<script lang="ts">
  import { page } from '$app/stores';
  import TaskGraph from '$lib/TaskGraph.svelte';
  $: slug = $page.params.slug ?? '';
</script>

<svelte:head><title>Task graph · {slug} · TideTable</title></svelte:head>
{#key slug}
  <TaskGraph {slug} />
{/key}
