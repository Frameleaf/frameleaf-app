<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import GridSkeleton from '$lib/components/frameleaf/GridSkeleton.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import PrintsEmpty from '$lib/components/frameleaf/prints/PrintsEmpty.svelte';
  import PrintsProjectCard from '$lib/components/frameleaf/prints/PrintsProjectCard.svelte';
  import { printsApi, type PrintCatalogue, type PrintProject } from '$lib/frameleaf/prints/api';
  import type { PrintsRoute } from '$lib/frameleaf/prints/route';
  import { Icon } from '@frameleaf/ui';
  import { mdiBookOpenPageVariantOutline, mdiDeleteOutline } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  /** Your projects (mock `Projects`): drafts saved on the server; Move to trash keeps one for 30 days. */
  let {
    catalogue,
    go,
    say,
    onAddToBasket,
  }: {
    catalogue: PrintCatalogue;
    go: (route: PrintsRoute) => void;
    say: (text: string) => void;
    onAddToBasket: (project: PrintProject, quantity: number) => void;
  } = $props();

  let projects = $state<PrintProject[]>();
  let failed = $state(false);

  async function load() {
    failed = false;
    projects = undefined;
    try {
      projects = (await printsApi.projects()).projects;
    } catch {
      failed = true;
    }
  }
  onMount(() => void load());

  async function trash(project: PrintProject) {
    try {
      await printsApi.trashProject(project.id);
      projects = projects?.filter((entry) => entry.id !== project.id);
      say($t('frameleaf_prints_moved_to_trash', { values: { title: project.title } }));
    } catch {
      say($t('frameleaf_prints_trash_failed'));
    }
  }

  const open = (project: PrintProject) =>
    go(
      project.kind === 'calendar'
        ? { view: 'calendar', project: project.id, month: '1' }
        : { view: 'book', project: project.id, step: 'edit', spread: 'cover' },
    );
</script>

{#if failed}
  <InlineError
    title={$t('frameleaf_prints_your_projects')}
    message={$t('frameleaf_prints_projects_failed')}
    onRetry={load}
  />
{:else if !projects}
  <GridSkeleton tiles={4} columns={4} aspect="3 / 4" />
{:else if projects.length === 0}
  <PrintsEmpty
    icon={mdiBookOpenPageVariantOutline}
    title={$t('frameleaf_prints_projects_empty_title')}
    text={$t('frameleaf_prints_projects_empty_text')}
  >
    {#snippet action()}
      <Button variant="primary" onclick={() => go({ view: 'home' })}>{$t('frameleaf_prints_make_something')}</Button>
    {/snippet}
  </PrintsEmpty>
{:else}
  <section class="pb-section" aria-label={$t('frameleaf_prints_your_projects')}>
    <p class="pb-muted">{$t('frameleaf_prints_projects_note')}</p>
    <div class="pb-projects">
      {#each projects as project (project.id)}
        <PrintsProjectCard {project} {catalogue} onOpen={() => open(project)}>
          {#snippet menu()}
            <Button onclick={() => onAddToBasket(project, 1)}>{$t('frameleaf_prints_add_to_basket')}</Button>
            <Button
              label={$t('frameleaf_prints_move_project_to_trash', { values: { title: project.title } })}
              onclick={() => void trash(project)}><Icon icon={mdiDeleteOutline} size="18" aria-hidden={true} /></Button
            >
          {/snippet}
        </PrintsProjectCard>
      {/each}
    </div>
  </section>
{/if}
