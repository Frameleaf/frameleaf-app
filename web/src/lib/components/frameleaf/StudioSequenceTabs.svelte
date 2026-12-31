<script lang="ts">
  /**
   * Multi-sequence tab strip above the Studio timeline (FL-1622).
   *
   * Styled with Frameleaf 2.0 tokens (`look2-studio.css`, emerald leaf-green accent, dark-first +
   * equal light mode, zero nested bordered cards). Supports switching, adding, inline renaming,
   * duplicating, per-sequence export, and removing sequences while keeping at least one.
   */
  import { t } from '$lib/frameleaf/american';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiContentCopy,
    mdiDotsHorizontal,
    mdiExportVariant,
    mdiFilmstrip,
    mdiPencilOutline,
    mdiPlus,
    mdiTrashCanOutline,
  } from '@mdi/js';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import { rovingFocus } from '$lib/frameleaf/roving-focus';
  import { ICON_SIZE } from '$lib/frameleaf/tokens';
  import type { StudioSequenceTab } from '$lib/frameleaf/studio/sequences';
  import type { StudioWorkspaceMode } from '$lib/frameleaf/studio/host-contract';

  let {
    sequences,
    activeSequenceId,
    mode = 'everyday',
    disabled = false,
    onSelect,
    onAdd,
    onRename,
    onDuplicate,
    onRemove,
    onExport,
  }: {
    sequences: readonly StudioSequenceTab[];
    activeSequenceId: string;
    mode?: StudioWorkspaceMode;
    disabled?: boolean;
    onSelect: (sequenceId: string) => void;
    onAdd?: () => void;
    onRename?: (sequenceId: string, name: string) => void;
    onDuplicate?: (sequenceId: string) => void;
    onRemove?: (sequenceId: string) => void;
    onExport?: (sequenceId: string) => void;
  } = $props();

  let editingId = $state<string | null>(null);
  let draftName = $state('');
  let menuOpenId = $state<string | null>(null);

  const startRename = (sequence: StudioSequenceTab) => {
    if (disabled || !onRename) return;
    menuOpenId = null;
    editingId = sequence.id;
    draftName = sequence.name;
  };

  const commitRename = () => {
    if (!editingId) return;
    const id = editingId;
    const next = draftName.trim();
    editingId = null;
    if (next && onRename) {
      onRename(id, next);
    }
  };

  const cancelRename = () => {
    editingId = null;
    draftName = '';
  };

  const formatMeta = (sequence: StudioSequenceTab): string => {
    const parts: string[] = [];
    if (sequence.width && sequence.height) {
      parts.push(`${sequence.width}×${sequence.height}`);
    }
    if (sequence.fps) {
      const rounded = Number.isInteger(sequence.fps) ? String(sequence.fps) : sequence.fps.toFixed(2);
      parts.push(`${rounded} fps`);
    }
    return parts.join(' · ');
  };
</script>

<div class="fl-studio-sequence-bar" data-testid="studio-sequence-tabs" data-mode={mode}>
  <div
    class="fl-studio-sequence-list"
    role="tablist"
    aria-label={$t('frameleaf_studio_sequences_label')}
    use:rovingFocus={{ itemSelector: '[role="tab"]', orientation: 'horizontal' }}
  >
    {#each sequences as sequence (sequence.id)}
      {@const active = sequence.id === activeSequenceId}
      {@const meta = mode === 'advanced' && active ? formatMeta(sequence) : ''}
      <div class="fl-studio-sequence-item" class:active>
        {#if editingId === sequence.id}
          <input
            class="fl-studio-sequence-input"
            type="text"
            aria-label={$t('frameleaf_studio_sequence_rename_label')}
            bind:value={draftName}
            autofocus
            onblur={commitRename}
            onkeydown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                commitRename();
              } else if (event.key === 'Escape') {
                event.preventDefault();
                cancelRename();
              }
            }}
          />
        {:else}
          <button
            type="button"
            role="tab"
            class="fl-studio-sequence-tab"
            class:active
            aria-selected={active}
            tabindex={active ? 0 : -1}
            {disabled}
            onclick={() => onSelect(sequence.id)}
            ondblclick={() => startRename(sequence)}
          >
            <Icon icon={mdiFilmstrip} size={ICON_SIZE.sm} />
            <span class="fl-studio-sequence-name">{sequence.name}</span>
            {#if meta}
              <span class="fl-studio-sequence-meta">{meta}</span>
            {/if}
          </button>
          {#if !disabled && (onRename || onDuplicate || onExport || onRemove)}
            <span class="fl-studio-sequence-menu">
              <Menu
                open={menuOpenId === sequence.id}
                onOpenChange={(open) => {
                  menuOpenId = open ? sequence.id : menuOpenId === sequence.id ? null : menuOpenId;
                }}
                label={$t('frameleaf_studio_sequence_more', { values: { name: sequence.name } })}
              >
                {#snippet trigger(props)}
                  <button
                    type="button"
                    class="fl-studio-sequence-more"
                    aria-label={$t('frameleaf_studio_sequence_more', { values: { name: sequence.name } })}
                    aria-haspopup={props['aria-haspopup']}
                    aria-expanded={props['aria-expanded']}
                    onclick={props.onclick}
                  >
                    <Icon icon={mdiDotsHorizontal} size={ICON_SIZE.sm} />
                  </button>
                {/snippet}
                {#if onRename}
                  <MenuItem onclick={() => startRename(sequence)}>
                    <Icon icon={mdiPencilOutline} size={ICON_SIZE.sm} />
                    {$t('frameleaf_studio_sequence_rename')}
                  </MenuItem>
                {/if}
                {#if onDuplicate}
                  <MenuItem
                    onclick={() => {
                      menuOpenId = null;
                      onDuplicate(sequence.id);
                    }}
                  >
                    <Icon icon={mdiContentCopy} size={ICON_SIZE.sm} />
                    {$t('frameleaf_studio_sequence_duplicate')}
                  </MenuItem>
                {/if}
                {#if onExport}
                  <MenuItem
                    onclick={() => {
                      menuOpenId = null;
                      onExport(sequence.id);
                    }}
                  >
                    <Icon icon={mdiExportVariant} size={ICON_SIZE.sm} />
                    {$t('frameleaf_studio_sequence_export')}
                  </MenuItem>
                {/if}
                {#if onRemove}
                  <MenuItem
                    disabled={sequences.length <= 1}
                    onclick={() => {
                      menuOpenId = null;
                      onRemove(sequence.id);
                    }}
                  >
                    <Icon icon={mdiTrashCanOutline} size={ICON_SIZE.sm} />
                    {$t('frameleaf_studio_sequence_remove')}
                  </MenuItem>
                {/if}
              </Menu>
            </span>
          {/if}
        {/if}
      </div>
    {/each}
  </div>

  {#if onAdd && !disabled}
    <button
      type="button"
      class="fl-studio-sequence-add"
      aria-label={$t('frameleaf_studio_sequence_add')}
      title={$t('frameleaf_studio_sequence_add')}
      onclick={onAdd}
    >
      <Icon icon={mdiPlus} size={ICON_SIZE.sm} />
      <span>{$t('frameleaf_studio_sequence_add')}</span>
    </button>
  {/if}
</div>

<style>
  .fl-studio-sequence-bar {
    position: relative;
    z-index: 2;
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: 40px;
    padding: 0 var(--fl-space-3);
    background: var(--fl-canvas);
    border-bottom: 1px solid var(--fl-border);
  }

  .fl-studio-sequence-list {
    display: flex;
    align-items: stretch;
    gap: var(--fl-space-1);
    min-width: 0;
    flex: 1 1 auto;
    overflow-x: auto;
    scrollbar-width: none;
  }

  .fl-studio-sequence-list::-webkit-scrollbar {
    display: none;
  }

  .fl-studio-sequence-item {
    position: relative;
    display: inline-flex;
    align-items: center;
    flex: 0 0 auto;
    padding-bottom: 2px;
  }

  .fl-studio-sequence-item.active::after {
    content: '';
    position: absolute;
    left: var(--fl-space-2);
    right: var(--fl-space-2);
    bottom: 0;
    height: 2px;
    border-radius: 999px;
    background: var(--fl-accent);
  }

  .fl-studio-sequence-tab {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-1h, 6px);
    min-height: 34px;
    padding: 0 var(--fl-space-2h, 10px);
    border: 0;
    border-radius: var(--fl-shape-button, 10px);
    background: transparent;
    color: var(--fl-muted);
    font: inherit;
    font-size: var(--fl-font-callout, 13px);
    font-weight: 500;
    cursor: pointer;
    white-space: nowrap;
    transition: background-color 140ms ease, color 140ms ease;
  }

  .fl-studio-sequence-tab:hover:not(:disabled) {
    background: var(--fl-raised);
    color: var(--fl-text);
  }

  .fl-studio-sequence-tab.active {
    color: var(--fl-text);
    font-weight: 600;
  }

  .fl-studio-sequence-name {
    max-width: 18ch;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .fl-studio-sequence-meta {
    color: var(--fl-muted);
    font-size: 11px;
    font-weight: 500;
    font-variant-numeric: tabular-nums;
  }

  .fl-studio-sequence-more {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    border: 0;
    border-radius: var(--fl-shape-button, 8px);
    background: transparent;
    color: var(--fl-muted);
    cursor: pointer;
    opacity: 0.7;
    transition: background-color 140ms ease, color 140ms ease, opacity 140ms ease;
  }

  .fl-studio-sequence-item:is(:hover, .active, :focus-within) .fl-studio-sequence-more {
    opacity: 1;
  }

  .fl-studio-sequence-more:hover {
    background: var(--fl-raised);
    color: var(--fl-text);
  }

  .fl-studio-sequence-input {
    min-width: 120px;
    max-width: 200px;
    height: 30px;
    padding: 0 var(--fl-space-2);
    border: 1px solid var(--fl-accent);
    border-radius: var(--fl-shape-button, 8px);
    background: var(--fl-panel);
    color: var(--fl-text);
    font: inherit;
    font-size: var(--fl-font-callout, 13px);
    font-weight: 600;
    outline: none;
  }

  .fl-studio-sequence-add {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-1);
    flex: 0 0 auto;
    min-height: 32px;
    padding: 0 var(--fl-space-2h, 10px);
    border: 0;
    border-radius: var(--fl-shape-button, 10px);
    background: transparent;
    color: var(--fl-accent);
    font: inherit;
    font-size: var(--fl-font-callout, 13px);
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
    transition: background-color 140ms ease;
  }

  .fl-studio-sequence-add:hover {
    background: var(--fl-raised);
  }
</style>
