<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import GridSkeleton from '$lib/components/frameleaf/GridSkeleton.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import PrintsEmpty from '$lib/components/frameleaf/prints/PrintsEmpty.svelte';
  import PrintsProjectCard from '$lib/components/frameleaf/prints/PrintsProjectCard.svelte';
  import { confirmFrameleaf } from '$lib/frameleaf/confirm';
  import { printsApi, type PrintCatalogue, type PrintProject } from '$lib/frameleaf/prints/api';
  import type { DesignStore } from '$lib/frameleaf/prints/design-store';
  import { projectRoute, type PrintsRoute } from '$lib/frameleaf/prints/route';
  import { Icon } from '@frameleaf/ui';
  import { mdiBookOpenPageVariantOutline, mdiDeleteOutline } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  /**
   * Your projects (mock `Projects`): drafts saved on the server; Move to trash keeps one for 30 days.
   * FL-2332: the trash is shown here too, where a draft is restored or deleted permanently.
   */
  let {
    catalogue,
    go,
    say,
    onAddToBasket,
    store,
  }: {
    catalogue: PrintCatalogue;
    store?: DesignStore;
    go: (route: PrintsRoute) => void;
    say: (text: string) => void;
    onAddToBasket: (project: PrintProject, quantity: number) => void;
  } = $props();

  let projects = $state<PrintProject[]>();
  let failed = $state(false);
  let showTrash = $state(false);

  async function load() {
    failed = false;
    projects = undefined;
    const trashed = showTrash;
    try {
      const loaded = (await printsApi.projects(trashed)).projects;
      if (trashed === showTrash) {
        projects = loaded;
      }
    } catch {
      if (trashed === showTrash) {
        failed = true;
      }
    }
  }
  onMount(() => void load());

  function viewTrash(next: boolean) {
    showTrash = next;
    void load();
  }

  async function restore(project: PrintProject) {
    try {
      await printsApi.restoreProject(project.id);
      projects = projects?.filter((entry) => entry.id !== project.id);
      say($t('frameleaf_prints_project_restored', { values: { title: project.title } }));
    } catch {
      say($t('frameleaf_prints_project_restore_failed'));
    }
  }

  async function remove(project: PrintProject) {
    const sure = await confirmFrameleaf({
      title: $t('frameleaf_prints_delete_project_title', { values: { title: project.title } }),
      prompt: $t('frameleaf_prints_delete_project_prompt'),
      confirmText: $t('delete_permanently'),
      danger: true,
    });
    if (!sure) {
      return;
    }
    try {
      await printsApi.deleteProject(project.id);
      projects = projects?.filter((entry) => entry.id !== project.id);
      say($t('frameleaf_prints_project_deleted', { values: { title: project.title } }));
    } catch {
      say($t('frameleaf_prints_project_delete_failed'));
    }
  }

  async function trash(project: PrintProject) {
    try {
      await printsApi.trashProject(project.id);
      projects = projects?.filter((entry) => entry.id !== project.id);
      say($t('frameleaf_prints_moved_to_trash', { values: { title: project.title } }));
    } catch {
      say($t('frameleaf_prints_trash_failed'));
    }
  }

  const open = (project: PrintProject) => go(projectRoute(project, !!store));
</script>

{#if showTrash}
  <section class="pb-section" aria-label={$t('trash')}>
    <div class="pb-row">
      <Button onclick={() => viewTrash(false)}>{$t('frameleaf_prints_your_projects')}</Button>
    </div>
    {#if failed}
      <InlineError title={$t('trash')} message={$t('frameleaf_prints_trash_load_failed')} onRetry={load} />
    {:else if !projects}
      <GridSkeleton tiles={4} columns={4} aspect="3 / 4" />
    {:else if projects.length === 0}
      <p class="pb-muted">{$t('frameleaf_prints_trash_empty')}</p>
    {:else}
      <p class="pb-muted">{$t('frameleaf_prints_trash_note')}</p>
      <div class="pb-projects">
        {#each projects as project (project.id)}
          <PrintsProjectCard {project} {catalogue} {store}>
            {#snippet menu()}
              <Button onclick={() => void restore(project)}>{$t('restore')}</Button>
              <Button variant="danger" onclick={() => void remove(project)}>{$t('delete_permanently')}</Button>
            {/snippet}
          </PrintsProjectCard>
        {/each}
      </div>
    {/if}
  </section>
{:else if failed}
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
      <Button onclick={() => viewTrash(true)}>{$t('trash')}</Button>
    {/snippet}
  </PrintsEmpty>
{:else}
  <section class="pb-section" aria-label={$t('frameleaf_prints_your_projects')}>
    <div class="pb-row">
      <p class="pb-muted">{$t('frameleaf_prints_projects_note')}</p>
      <Button onclick={() => viewTrash(true)}>{$t('trash')}</Button>
    </div>
    <div class="pb-projects">
      {#each projects as project (project.id)}
        <PrintsProjectCard {project} {catalogue} {store} onOpen={() => open(project)}>
          {#snippet menu()}
            {#if project.kind === 'design'}
              <Button onclick={() => go({ view: 'design', project: project.id, step: 'check' })}
                >{$t('frameleaf_prints_store_check_design')}</Button
              >
            {:else}
              <Button onclick={() => onAddToBasket(project, 1)}>{$t('frameleaf_prints_add_to_basket')}</Button>
            {/if}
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
