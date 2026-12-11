<script lang="ts" module>
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { getAssetFilmstripSpriteUrl } from '$lib/utils';
  import { PLAYER_FILMSTRIP } from '$lib/utils/scrub-previews';
  import { getAssetFilmstrip, type AssetFilmstripResponseDto } from '@frameleaf/sdk';

  // One read of a video's filmstrip (the seek bar's thumbnails, FL-650) however many frames show it.
  const filmstrips = new Map<string, Promise<AssetFilmstripResponseDto | null>>();
  const filmstripOf = (id: string) => {
    let known = filmstrips.get(id);
    if (!known) {
      known = getAssetFilmstrip({ id, ...PLAYER_FILMSTRIP, ...authManager.params }).catch(() => {
        filmstrips.delete(id); // not made yet, or the network failed: ask again next time
        return null;
      });
      filmstrips.set(id, known);
    }
    return known;
  };
</script>

<script lang="ts">
  /**
   * A video's frame at a time (FL-1051, FL-1054): the tile of its seek-bar filmstrip nearest that
   * time, else the video's thumbnail. Fills its box at 16:9 or whatever the parent sets.
   */
  import { getAssetMediaUrl } from '$lib/utils';
  import { AssetMediaSize } from '@frameleaf/sdk';

  type Props = { assetId: string; ms: number };

  let { assetId, ms }: Props = $props();

  let filmstrip = $state<AssetFilmstripResponseDto | null>(null);
  let element = $state<HTMLElement>();
  // a long list of cards reads each filmstrip only once its frame scrolls into view
  let seen = $state(typeof IntersectionObserver === 'undefined');
  $effect(() => {
    const target = element;
    if (!target || seen) {
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        seen = true;
        observer.disconnect();
      }
    });
    observer.observe(target);
    return () => observer.disconnect();
  });
  $effect(() => {
    const id = assetId;
    filmstrip = null;
    if (!seen) {
      return;
    }
    let live = true;
    void filmstripOf(id).then((result) => {
      if (live) {
        filmstrip = result;
      }
    });
    return () => {
      live = false;
    };
  });

  const style = $derived.by(() => {
    const strip = filmstrip;
    if (!strip || strip.frames.length === 0 || strip.durationMs <= 0) {
      return null;
    }
    const index = Math.min(
      strip.frames.length - 1,
      Math.max(0, Math.floor((ms / strip.durationMs) * strip.frames.length)),
    );
    const frame = strip.frames[index];
    const { frameWidth: width, frameHeight: height, spriteWidth, spriteHeight } = strip;
    const place = (offset: number, size: number, whole: number) =>
      whole > size ? `${(offset / (whole - size)) * 100}%` : '0%';
    const url = getAssetFilmstripSpriteUrl(assetId, { ...PLAYER_FILMSTRIP, version: strip.version });
    return [
      `background-image: url("${url}")`,
      `background-size: ${(spriteWidth / width) * 100}% ${(spriteHeight / height) * 100}%`,
      `background-position: ${place(frame.x, width, spriteWidth)} ${place(frame.y, height, spriteHeight)}`,
    ].join(';');
  });
</script>

<span class="frame" aria-hidden="true" bind:this={element}>
  {#if style}
    <span class="sprite" {style}></span>
  {:else}
    <img src={getAssetMediaUrl({ id: assetId, size: AssetMediaSize.Thumbnail })} alt="" loading="lazy" />
  {/if}
</span>

<style>
  .frame {
    position: relative;
    display: block;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: var(--fl-raised);
  }
  .sprite {
    position: absolute;
    inset: 0;
    background-repeat: no-repeat;
  }
  img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
</style>
