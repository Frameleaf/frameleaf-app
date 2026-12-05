<script lang="ts">
  /**
   * FL-934: "Folders where faces aren't looked for" (approved mock FL-886, Faces & identity). The person's
   * own folders left out of face recognition, set from a folder's menu in Folders. Remove takes a folder
   * back in: the server looks for faces in its photos again.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import { faceFolderExclusions, folderNameOf } from '$lib/frameleaf/face-folder-exclusions.svelte';
  import { Route } from '$lib/route';
  import { handleError } from '$lib/utils/handle-error';
  import { Icon } from '@frameleaf/ui';
  import { mdiFolderCancelOutline } from '@mdi/js';
  import { onMount } from 'svelte';
  import { locale, t } from 'svelte-i18n';

  let failed = $state(false);
  let removing = $state<string | null>(null);

  onMount(() => {
    faceFolderExclusions.load({ refresh: true }).catch(() => (failed = true));
  });

  const when = (createdAt: string) =>
    new Date(createdAt).toLocaleDateString($locale ?? undefined, { day: 'numeric', month: 'short', year: 'numeric' });

  const remove = async (id: string) => {
    removing = id;
    try {
      await faceFolderExclusions.remove(id);
    } catch (error) {
      handleError(error, $t('frameleaf_folders_faces_again_failed'));
    } finally {
      removing = null;
    }
  };
</script>

<Section
  title={$t('frameleaf_intel_faces_folders_title')}
  description={$t('frameleaf_intel_faces_folders_description')}
>
  {#if failed}
    <p class="quiet">{$t('frameleaf_intel_faces_folders_failed')}</p>
  {:else if faceFolderExclusions.loaded && faceFolderExclusions.list.length === 0}
    <p class="quiet">
      {$t('frameleaf_intel_faces_folders_none')}
      <a href={Route.folders()}>{$t('folders')}</a>
    </p>
  {:else}
    <ul class="list">
      {#each faceFolderExclusions.list as exclusion (exclusion.id)}
        {@const name = folderNameOf(exclusion.pathPrefix)}
        <li>
          <span class="icon"><Icon icon={mdiFolderCancelOutline} size="20" aria-hidden /></span>
          <span class="text">
            <a class="name" href={Route.folders({ path: exclusion.pathPrefix.replace(/\/$/, '') })}>{name}</a>
            <small title={exclusion.pathPrefix}><bdi>{exclusion.pathPrefix}</bdi></small>
          </span>
          <small class="when">
            {$t('frameleaf_intel_faces_folders_since', { values: { date: when(exclusion.createdAt) } })}
          </small>
          <Button
            onclick={() => void remove(exclusion.id)}
            disabled={removing === exclusion.id}
            label={$t('frameleaf_intel_faces_folders_remove_name', { values: { name } })}
          >
            {$t('remove')}
          </Button>
        </li>
      {/each}
    </ul>
  {/if}
</Section>

<style>
  .quiet {
    margin: 0;
    padding: var(--fl-space-4) 0 var(--fl-space-5);
    border-top: 1px solid var(--fl-border);
    color: var(--fl-muted);
  }
  .list {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  li {
    display: grid;
    grid-template-columns: 40px minmax(0, 1fr) auto auto;
    gap: var(--fl-space-4);
    align-items: center;
    padding: var(--fl-space-4) 0;
    border-top: 1px solid var(--fl-border);
  }
  .icon {
    display: grid;
    place-items: center;
    width: 40px;
    height: 40px;
    border-radius: var(--fl-radius);
    background: color-mix(in srgb, var(--fl-accent), transparent 85%);
    color: var(--fl-accent);
  }
  .text {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-1);
    min-width: 0;
  }
  .name {
    color: var(--fl-text);
    font-weight: 600;
    text-decoration: none;
  }
  .name:hover {
    text-decoration: underline;
  }
  small {
    overflow: hidden;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  @media (max-width: 700px) {
    li {
      grid-template-columns: 40px minmax(0, 1fr) auto;
    }
    .when {
      display: none;
    }
  }
</style>
