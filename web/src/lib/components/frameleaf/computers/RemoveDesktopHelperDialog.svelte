<script lang="ts">
  /**
   * Confirmation sheet for removing a linked Frameleaf Desktop computer from Settings → Computers.
   * When one computer is linked under that name, confirms removing it directly; when multiple
   * linked computers share the same name, lets the administrator remove them individually.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import Pill from '$lib/components/frameleaf/settings/kit/Pill.svelte';
  import { removeDesktopHelper, type WorkerDesktopHelperDto } from '@frameleaf/sdk';
  import { t, type Translations } from 'svelte-i18n';

  let {
    name,
    desktops,
    onClose,
    onRemoved,
  }: {
    name: string;
    desktops: WorkerDesktopHelperDto[];
    onClose: () => void;
    onRemoved: () => Promise<void> | void;
  } = $props();

  let open = $state(true);
  let removing = $state<string>();
  let failed = $state(false);
  let removedIds = $state<string[]>([]);
  // Keep multi-choice layout stable while removing items one at a time.
  // svelte-ignore state_referenced_locally
  const multiple = desktops.length > 1;

  const remaining = $derived(desktops.filter((desktop) => !removedIds.includes(desktop.id)));
  const single = $derived(!multiple ? remaining[0] : undefined);

  const requestClose = () => {
    if (removing === undefined) {
      open = false;
    }
  };

  const removeOne = async (desktop: WorkerDesktopHelperDto) => {
    if (removing !== undefined) {
      return;
    }
    removing = desktop.id;
    failed = false;
    try {
      await removeDesktopHelper({ id: desktop.id });
      removedIds = [...removedIds, desktop.id];
      await onRemoved();
      if (remaining.length === 0) {
        open = false;
      }
    } catch {
      failed = true;
    } finally {
      removing = undefined;
    }
  };
</script>

<Dialog
  title={$t('frameleaf_computers_remove_title', { values: { name } })}
  closeLabel={$t('close')}
  bind:open
  onRequestClose={requestClose}
  onClosed={onClose}
>
  <div class="remove-body">
    {#if failed}
      <InlineError compact message={$t('frameleaf_computers_remove_failed')} />
    {/if}
    {#if single}
      <p>{$t('frameleaf_computers_remove_body')}</p>
    {:else}
      <p>{$t('frameleaf_computers_remove_multiple_body', { values: { name } })}</p>
      <ul class="candidates">
        {#each remaining as desktop (desktop.id)}
          <li class="candidate">
            <div class="candidate-info">
              <div class="candidate-meta">
                <span>{$t(`frameleaf_computers_platform_${desktop.platform}` as Translations)}</span>
                <Pill tone={desktop.ready ? 'good' : 'warn'}>
                  {$t(desktop.ready ? 'frameleaf_computers_state_ready' : 'frameleaf_computers_state_not_answering')}
                </Pill>
              </div>
              {#if desktop.ownerName}
                <small>{$t('frameleaf_computers_remove_owner', { values: { name: desktop.ownerName } })}</small>
              {/if}
            </div>
            <Button variant="danger" disabled={removing !== undefined} onclick={() => void removeOne(desktop)}>
              {$t('frameleaf_computers_remove')}
            </Button>
          </li>
        {/each}
      </ul>
    {/if}
    <p class="hint">{$t('frameleaf_computers_remove_hint')}</p>
  </div>
  {#snippet actions()}
    {#if single}
      <Button initialFocus disabled={removing !== undefined} onclick={requestClose}>{$t('cancel')}</Button>
      <Button variant="danger" disabled={removing !== undefined} onclick={() => void removeOne(single)}>
        {$t('frameleaf_computers_remove_confirm')}
      </Button>
    {:else}
      <Button initialFocus disabled={removing !== undefined} onclick={requestClose}>{$t('done')}</Button>
    {/if}
  {/snippet}
</Dialog>

<style>
  .remove-body {
    display: grid;
    gap: var(--fl-space-3);
  }
  p {
    margin: 0;
    line-height: 1.5;
  }
  .hint {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .candidates {
    display: grid;
    gap: var(--fl-space-2);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .candidate {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3);
    padding: var(--fl-space-3);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-sm);
  }
  .candidate-info {
    display: grid;
    gap: var(--fl-space-1);
    min-width: 0;
  }
  .candidate-meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
    font-weight: 600;
  }
  .candidate-info small {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
</style>
