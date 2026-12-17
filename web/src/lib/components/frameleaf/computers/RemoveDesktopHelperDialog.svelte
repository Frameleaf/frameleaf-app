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
  import { formatDateTime } from '$lib/frameleaf/date-format';
  import { locale } from '$lib/stores/preferences.store';
  import { removeDesktopHelper, type WorkerDesktopHelperDto } from '@frameleaf/sdk';
  import { tick } from 'svelte';
  import { t, type Translations } from 'svelte-i18n';

  let {
    name,
    desktops,
    onClose,
    onRemoved,
  }: {
    name: string;
    desktops: WorkerDesktopHelperDto[];
    onClose: (removed: boolean) => void;
    onRemoved: () => Promise<void> | void;
  } = $props();

  let open = $state(true);
  let removing = $state<string>();
  let failed = $state(false);
  let removedIds = $state<string[]>([]);
  let candidatesList = $state<HTMLUListElement>();
  let doneAction = $state<HTMLElement>();
  // Keep single- vs multi-computer layout stable until the dialog closes, even while onRemoved() refreshes.
  // svelte-ignore state_referenced_locally
  const multiple = desktops.length > 1;
  // svelte-ignore state_referenced_locally
  const singleTarget = desktops[0];

  const remaining = $derived(desktops.filter((desktop) => !removedIds.includes(desktop.id)));

  const formatSeen = (iso: string | null | undefined) => {
    if (!iso) {
      return $t('frameleaf_computers_remove_never_seen');
    }
    const parsed = new Date(iso);
    if (Number.isNaN(parsed.getTime())) {
      return $t('frameleaf_computers_remove_never_seen');
    }
    const formatted = formatDateTime(parsed, undefined, $locale);
    return $t('frameleaf_computers_remove_last_seen', { values: { date: formatted } });
  };

  /** Fingerprint of the human-readable fields shown for a duplicate row, to detect identical rows. */
  const visibleKey = (desktop: WorkerDesktopHelperDto) =>
    `${desktop.platform}|${desktop.ready}|${desktop.ownerName ?? ''}|${desktop.lastSeenAt ?? ''}`;

  const needsDisambiguator = $derived.by(() => {
    const counts = new Map<string, number>();
    for (const desktop of remaining) {
      const key = visibleKey(desktop);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return new Set(remaining.filter((desktop) => (counts.get(visibleKey(desktop)) ?? 0) > 1).map(({ id }) => id));
  });

  const requestClose = () => {
    if (removing === undefined) {
      open = false;
    }
  };

  const removeOne = async (desktop: WorkerDesktopHelperDto) => {
    if (removing !== undefined) {
      return;
    }
    const index = multiple ? remaining.findIndex((item) => item.id === desktop.id) : -1;
    let nextFocusIndex: number | undefined;
    removing = desktop.id;
    failed = false;
    try {
      await removeDesktopHelper({ id: desktop.id });
      removedIds = [...removedIds, desktop.id];
      await onRemoved();
      if (!multiple || remaining.length === 0) {
        open = false;
      } else {
        nextFocusIndex = Math.min(Math.max(index, 0), remaining.length - 1);
      }
    } catch {
      failed = true;
    } finally {
      removing = undefined;
    }
    if (nextFocusIndex !== undefined) {
      await tick();
      const buttons = candidatesList?.querySelectorAll<HTMLButtonElement>('button');
      const next = buttons?.[nextFocusIndex] ?? doneAction?.querySelector<HTMLButtonElement>('button');
      next?.focus();
    }
  };
</script>

<Dialog
  title={$t('frameleaf_computers_remove_title', { values: { name } })}
  closeLabel={$t('close')}
  bind:open
  onRequestClose={requestClose}
  onClosed={() => onClose(removedIds.length > 0)}
>
  <div class="remove-body">
    {#if failed}
      <InlineError compact message={$t('frameleaf_computers_remove_failed')} />
    {/if}
    {#if !multiple}
      <p>{$t('frameleaf_computers_remove_body')}</p>
    {:else}
      <p>{$t('frameleaf_computers_remove_multiple_body', { values: { name } })}</p>
      <ul class="candidates" bind:this={candidatesList}>
        {#each remaining as desktop (desktop.id)}
          {@const details = [
            desktop.ownerName ? $t('frameleaf_computers_remove_owner', { values: { name: desktop.ownerName } }) : '',
            formatSeen(desktop.lastSeenAt),
            needsDisambiguator.has(desktop.id)
              ? $t('frameleaf_computers_remove_id', { values: { id: desktop.id.slice(0, 8) } })
              : '',
          ].filter(Boolean)}
          <li class="candidate">
            <div class="candidate-info">
              <div class="candidate-meta">
                <span>{$t(`frameleaf_computers_platform_${desktop.platform}` as Translations)}</span>
                <Pill tone={desktop.ready ? 'good' : 'warn'}>
                  {$t(desktop.ready ? 'frameleaf_computers_state_ready' : 'frameleaf_computers_state_not_answering')}
                </Pill>
              </div>
              {#if details.length > 0}
                <small>{details.join(' · ')}</small>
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
    {#if !multiple && singleTarget}
      <Button initialFocus disabled={removing !== undefined || removedIds.length > 0} onclick={requestClose}>
        {$t('cancel')}
      </Button>
      <Button
        variant="danger"
        disabled={removing !== undefined || removedIds.length > 0}
        onclick={() => void removeOne(singleTarget)}
      >
        {$t('frameleaf_computers_remove_confirm')}
      </Button>
    {:else}
      <span bind:this={doneAction}>
        <Button initialFocus disabled={removing !== undefined} onclick={requestClose}>{$t('done')}</Button>
      </span>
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
