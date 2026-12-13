<script lang="ts">
  /** A person found in a video, as a rounded square: their photo, or a quiet "?" for a face with no name. */
  import PersonAvatar from '$lib/components/frameleaf/PersonAvatar.svelte';
  import type { VideoPersonDto } from '@frameleaf/sdk';

  type Props = { person: Pick<VideoPersonDto, 'personId' | 'name'>; size?: number };

  let { person, size = 32 }: Props = $props();
</script>

{#if person.personId}
  <PersonAvatar person={{ id: person.personId, name: person.name ?? '', updatedAt: '' }} {size} />
{:else}
  <span class="unknown fl-squircle" style:width="{size}px" style:height="{size}px" aria-hidden="true">?</span>
{/if}

<style>
  .unknown {
    display: inline-grid;
    flex: none;
    place-items: center;
    background: var(--vu-raised, var(--fl-raised));
    color: var(--vu-muted, var(--fl-muted));
    font-weight: 600;
  }
</style>
