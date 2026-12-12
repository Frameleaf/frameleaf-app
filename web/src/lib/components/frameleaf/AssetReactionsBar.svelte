<script lang="ts">
  /**
   * Emoji reactions strip (FL-861) for shared album items, shared space items, and own/directly-shared
   * items in the viewer. One reaction per person per context: clicking your own emoji removes it,
   * clicking another replaces it.
   */
  import { REACTION_EMOJI, type ReactionEmoji } from '$lib/frameleaf/family-feed.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import {
    deleteAssetReaction,
    getAssetReactions,
    upsertAssetReaction,
    type AssetReactionResponseDto,
  } from '@frameleaf/sdk';
  import { t } from 'svelte-i18n';

  let {
    assetId,
    albumId,
    compact = false,
    disabled = false,
  }: {
    assetId: string;
    albumId?: string;
    /** Floating viewer chrome variant (dark pill surface). */
    compact?: boolean;
    disabled?: boolean;
  } = $props();

  let reactions = $state<AssetReactionResponseDto[]>([]);
  let busy = $state(false);
  let requestId = 0;

  const currentUserId = $derived(authManager.authenticated ? authManager.user.id : '');
  const currentUsername = $derived(authManager.authenticated ? authManager.user.name : '');

  $effect(() => {
    const targetAsset = assetId;
    const targetAlbum = albumId;
    const id = ++requestId;
    busy = false;
    if (!targetAsset || !authManager.authenticated) {
      reactions = [];
      return;
    }
    void (async () => {
      try {
        const result = await getAssetReactions({ id: targetAsset, ...(targetAlbum && { albumId: targetAlbum }) });
        if (id === requestId && Array.isArray(result?.reactions)) {
          reactions = result.reactions;
        }
      } catch {
        if (id === requestId) {
          reactions = [];
        }
      }
    })();
  });

  const myEmoji = $derived(reactions.find((entry) => entry.user.id === currentUserId)?.emoji ?? null);

  const summary = $derived(
    REACTION_EMOJI.map((emoji) => {
      const entries = reactions.filter((entry) => entry.emoji === emoji);
      return {
        emoji,
        count: entries.length,
        active: myEmoji === emoji,
        names: entries.map((entry) => entry.user.name),
      };
    }),
  );

  const toggle = async (emoji: ReactionEmoji) => {
    if (disabled || busy || !currentUserId) {
      return;
    }
    const targetAsset = assetId;
    const targetAlbum = albumId;
    const opId = ++requestId;
    const previous = reactions;
    const removing = myEmoji === emoji;
    busy = true;
    // optimistic update
    reactions = removing
      ? reactions.filter((entry) => entry.user.id !== currentUserId)
      : [
          ...reactions.filter((entry) => entry.user.id !== currentUserId),
          { user: { id: currentUserId, name: currentUsername }, emoji, createdAt: new Date().toISOString() },
        ];
    try {
      if (removing) {
        await deleteAssetReaction({
          id: targetAsset,
          assetReactionContextDto: targetAlbum ? { albumId: targetAlbum } : {},
        });
      } else {
        await upsertAssetReaction({
          id: targetAsset,
          assetReactionUpsertDto: { emoji, ...(targetAlbum && { albumId: targetAlbum }) },
        });
      }
    } catch {
      if (opId === requestId) {
        reactions = previous;
      }
    } finally {
      if (opId === requestId) {
        busy = false;
      }
    }
  };
</script>

<div class="reactions" class:compact role="group" aria-label={$t('frameleaf_reactions_label')}>
  {#each summary as item (item.emoji)}
    <button
      type="button"
      class="chip fl-control"
      class:active={item.active}
      aria-pressed={item.active}
      aria-label={$t(item.active ? 'frameleaf_reactions_remove' : 'frameleaf_reactions_add', {
        values: { emoji: item.emoji, count: item.count },
      })}
      title={item.names.length > 0 ? item.names.join(', ') : item.emoji}
      disabled={disabled || busy}
      onclick={() => void toggle(item.emoji)}
    >
      <span class="emoji" aria-hidden="true">{item.emoji}</span>
      {#if item.count > 0}
        <span class="count">{item.count}</span>
      {/if}
    </button>
  {/each}
</div>

<style>
  .reactions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-1);
    padding: var(--fl-space-2) var(--fl-space-3);
    border-bottom: 1px solid var(--fl-border);
  }
  .reactions.compact {
    padding: var(--fl-space-1) var(--fl-space-2);
    border: 1px solid var(--fl-viewer-border);
    border-radius: var(--fl-radius-pill);
    background: var(--fl-viewer-panel);
    backdrop-filter: blur(12px);
  }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-1);
    min-height: 2rem;
    padding: 0 var(--fl-space-2);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-pill);
    background: transparent;
    color: var(--fl-text);
    font: inherit;
    font-size: var(--fl-font-small);
    cursor: pointer;
    transition:
      border-color 0.15s ease,
      background-color 0.15s ease;
  }
  .compact .chip {
    min-height: 1.75rem;
    border-color: transparent;
    color: var(--fl-viewer-text);
  }
  .chip:hover:not(:disabled) {
    border-color: var(--fl-accent);
    background: var(--fl-accent-soft);
  }
  .chip.active {
    border-color: var(--fl-accent);
    background: var(--fl-accent-soft);
    color: var(--fl-accent-text, var(--fl-text));
    font-weight: 600;
  }
  .chip:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .emoji {
    font-size: 0.95rem;
    line-height: 1;
  }
  .count {
    font-variant-numeric: tabular-nums;
  }
</style>
