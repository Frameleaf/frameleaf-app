<script lang="ts">
  /**
   * Compute & jobs → Queues & jobs (FL-71): the template's Job manager (`JobsManager.jsx`) on the
   * server's queues, with one queue opening inside the section (`?queue=<slug>&tab=<state>`). The old
   * `/admin/queues` addresses only redirect here. The section carries its own heading, as in the template.
   *
   * In 2.0 it is Computers and Work (FL-2542): the Job manager's tasks, laid out by the computers that do them.
   */
  import JobsManager from '$lib/components/frameleaf/JobsManager.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import type { WorkPageParts } from '$lib/frameleaf/work-page';
</script>

{#snippet work(page: WorkPageParts)}
  {#await import('./ServerWork.svelte')}
    <div aria-busy="true"></div>
  {:then { default: ServerWork }}
    <ServerWork {...page} />
  {/await}
{/snippet}

<JobsManager page={look.isV2 ? work : undefined} />
