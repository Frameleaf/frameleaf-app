<script lang="ts">
  /**
   * Your preferences › Look & playback › "Badges on photo tiles" (FL-852, after the approved prototype
   * `settings-v2/quick-wins.jsx` `TileBadges`): one switch per badge, and four sample tiles beside them
   * that change as the switches do. Kept in this browser as it is chosen, as the rest of the page's
   * device preferences are; turning a badge off only stops the library tiles drawing it.
   *
   * The sample tiles are drawn here, not with AssetTile: they stand for no photo in the library, so
   * there is nothing to fetch. Their badges follow AssetTile's own (`.fl-badge`).
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import {
    defaultTileBadges,
    isUsualTileBadges,
    readTileBadges,
    tileBadges,
    type TileBadgeId,
  } from '$lib/stores/tile-badges.store';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiCloudOffOutline,
    mdiHeart,
    mdiLayersOutline,
    mdiMotionPlayOutline,
    mdiPanoramaVariantOutline,
    mdiPlay,
    mdiShieldLockOutline,
    mdiStar,
  } from '@mdi/js';
  import { t, type Translations } from 'svelte-i18n';

  const ROWS: readonly { id: TileBadgeId; label: Translations; help: Translations }[] = [
    {
      id: 'duration',
      label: 'frameleaf_prefs_look_tile_badges_duration',
      help: 'frameleaf_prefs_look_tile_badges_duration_help',
    },
    { id: 'live', label: 'frameleaf_library_badge_live_photo', help: 'frameleaf_prefs_look_tile_badges_live_help' },
    {
      id: 'panorama',
      label: 'frameleaf_library_badge_panorama',
      help: 'frameleaf_prefs_look_tile_badges_panorama_help',
    },
    {
      id: 'stack',
      label: 'frameleaf_prefs_look_tile_badges_stack',
      help: 'frameleaf_prefs_look_tile_badges_stack_help',
    },
    { id: 'favorite', label: 'favorite', help: 'frameleaf_prefs_look_tile_badges_favorite_help' },
    {
      id: 'rating',
      label: 'frameleaf_prefs_look_tile_badges_rating',
      help: 'frameleaf_prefs_look_tile_badges_rating_help',
    },
    { id: 'raw', label: 'frameleaf_prefs_look_tile_badges_raw', help: 'frameleaf_prefs_look_tile_badges_raw_help' },
    { id: 'offline', label: 'asset_offline', help: 'frameleaf_prefs_look_tile_badges_offline_help' },
    {
      id: 'locked',
      label: 'frameleaf_prefs_look_tile_badges_locked',
      help: 'frameleaf_prefs_look_tile_badges_locked_help',
    },
  ];

  /** The four sample tiles of the mock, and the badges each would carry with everything on. */
  const SAMPLES: readonly { id: string; label: Translations; has: readonly TileBadgeId[] }[] = [
    { id: 'video', label: 'frameleaf_library_list_video', has: ['duration', 'favorite', 'rating'] },
    {
      id: 'raw',
      label: 'frameleaf_prefs_look_tile_badges_sample_raw',
      has: ['raw', 'panorama', 'stack', 'rating'],
    },
    { id: 'live', label: 'frameleaf_library_badge_live_photo', has: ['live', 'favorite'] },
    { id: 'locked', label: 'frameleaf_prefs_look_tile_badges_sample_locked', has: ['locked', 'offline'] },
  ];
  const SAMPLE_STARS = 4;
  const SAMPLE_STACK = 4;

  const on = $derived(readTileBadges($tileBadges));
  const usual = $derived(isUsualTileBadges(on));
</script>

<div class="columns" data-testid="tile-badges-settings">
  <Section
    title={$t('frameleaf_prefs_look_tile_badges')}
    description={$t('frameleaf_prefs_look_tile_badges_description')}
  >
    {#snippet action()}
      <Button disabled={usual} onclick={() => tileBadges.set(defaultTileBadges())}>
        {$t('frameleaf_prefs_look_tile_badges_reset')}
      </Button>
    {/snippet}
    {#each ROWS as row (row.id)}
      <Row label={$t(row.label)} help={$t(row.help)}>
        <Switch
          label={$t(row.label)}
          checked={on[row.id]}
          onChange={(value) => tileBadges.set({ ...on, [row.id]: value })}
        />
      </Row>
    {/each}
  </Section>

  <aside class="preview" aria-label={$t('frameleaf_prefs_look_tile_badges_preview_label')}>
    <h2>{$t('preview')}</h2>
    <div class="tiles">
      {#each SAMPLES as sample (sample.id)}
        <figure class="tile" data-sample={sample.id}>
          <span class="photo" aria-hidden="true"></span>
          <!-- Always drawn, and over the photo: a badge coming or going moves nothing else. -->
          <span class="badges">
            {#each sample.has.filter((id) => id !== 'rating' && on[id]) as id (id)}
              {#if id === 'duration'}
                <span class="badge" data-badge={id}><Icon icon={mdiPlay} size="12" />0:18</span>
              {:else if id === 'raw'}
                <span class="badge is-raw" data-badge={id}>{$t('frameleaf_prefs_look_tile_badges_raw')}</span>
              {:else if id === 'stack'}
                <span
                  class="badge"
                  data-badge={id}
                  role="img"
                  aria-label={$t('stacked_assets_count', { values: { count: SAMPLE_STACK } })}
                  title={$t('stacked_assets_count', { values: { count: SAMPLE_STACK } })}
                >
                  <Icon icon={mdiLayersOutline} size="12" />{SAMPLE_STACK}
                </span>
              {:else if id === 'live'}
                <span
                  class="badge is-icon"
                  data-badge={id}
                  role="img"
                  aria-label={$t('frameleaf_library_badge_live_photo')}
                  title={$t('frameleaf_library_badge_live_photo')}
                >
                  <Icon icon={mdiMotionPlayOutline} size="13" />
                </span>
              {:else if id === 'panorama'}
                <span
                  class="badge is-icon"
                  data-badge={id}
                  role="img"
                  aria-label={$t('frameleaf_library_badge_panorama')}
                  title={$t('frameleaf_library_badge_panorama')}
                >
                  <Icon icon={mdiPanoramaVariantOutline} size="13" />
                </span>
              {:else if id === 'locked'}
                <span
                  class="badge is-icon"
                  data-badge={id}
                  role="img"
                  aria-label={$t('frameleaf_library_badge_locked')}
                  title={$t('frameleaf_library_badge_locked')}
                >
                  <Icon icon={mdiShieldLockOutline} size="13" />
                </span>
              {:else if id === 'offline'}
                <span
                  class="badge is-icon"
                  data-badge={id}
                  role="img"
                  aria-label={$t('asset_offline')}
                  title={$t('asset_offline')}
                >
                  <Icon icon={mdiCloudOffOutline} size="13" />
                </span>
              {:else if id === 'favorite'}
                <span
                  class="badge is-icon is-favorite"
                  data-badge={id}
                  role="img"
                  aria-label={$t('favorite')}
                  title={$t('favorite')}
                >
                  <Icon icon={mdiHeart} size="12" />
                </span>
              {/if}
            {/each}
          </span>
          {#if on.rating && sample.has.includes('rating')}
            <span
              class="rating"
              data-badge="rating"
              role="img"
              aria-label={$t('frameleaf_library_rating_stars', { values: { count: SAMPLE_STARS } })}
            >
              {#each Array.from({ length: SAMPLE_STARS }, (_, index) => index) as index (index)}
                <Icon icon={mdiStar} size="11" />
              {/each}
            </span>
          {/if}
          <figcaption>{$t(sample.label)}</figcaption>
        </figure>
      {/each}
    </div>
    <p class="hint">
      {usual ? $t('frameleaf_prefs_look_tile_badges_usual') : $t('frameleaf_prefs_look_tile_badges_changed')}
      {$t('frameleaf_prefs_look_tile_badges_scope')}
    </p>
  </aside>
</div>

<style>
  /* backup-v2.css `.bk2-columns`: the switches, and the preview they change beside them. */
  .columns {
    display: grid;
    grid-template-columns: minmax(0, 1.35fr) minmax(240px, 0.65fr);
    gap: var(--fl-space-6);
    align-items: start;
  }
  /* backup-v2.css `.bk2-preview`; quick-wins.css `.qw-badge-preview` keeps it in view beside the switches. */
  .preview {
    position: sticky;
    top: var(--fl-space-6);
    display: grid;
    gap: var(--fl-space-4);
    padding: var(--fl-space-6);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  @container kit (max-width: 860px) {
    .columns {
      grid-template-columns: 1fr;
    }
    .preview {
      position: static;
    }
  }
  .preview h2 {
    margin: 0;
    color: var(--fl-muted);
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.8px;
    text-transform: uppercase;
  }
  .hint {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  /* quick-wins.css `.qw-tiles` and `.qw-tile`. */
  .tiles {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--fl-space-3);
  }
  .tile {
    position: relative;
    aspect-ratio: 1;
    margin: 0;
    overflow: hidden;
    border-radius: var(--fl-radius-control);
    background: var(--fl-raised);
  }
  /* A stand-in for a photo: no picture is fetched for a preview. */
  .photo {
    position: absolute;
    inset: 0;
    background: linear-gradient(160deg, color-mix(in srgb, var(--fl-accent), var(--fl-raised) 45%), var(--fl-raised));
  }
  .tile[data-sample='raw'] .photo {
    background: linear-gradient(200deg, color-mix(in srgb, var(--fl-accent), var(--fl-text) 40%), var(--fl-raised));
  }
  .tile[data-sample='live'] .photo {
    background: linear-gradient(20deg, color-mix(in srgb, var(--fl-accent), var(--fl-raised) 70%), var(--fl-muted));
  }
  .tile[data-sample='locked'] .photo {
    background: linear-gradient(320deg, color-mix(in srgb, var(--fl-muted), var(--fl-raised) 30%), var(--fl-raised));
  }
  /* AssetTile `.fl-tile-badges`, lifted above the caption (quick-wins.css `.qw-tile .at-badges`). */
  .badges {
    position: absolute;
    inset-inline-start: 6px;
    bottom: 30px;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-1);
    max-width: calc(100% - 12px);
  }
  /* AssetTile `.fl-badge`, `.fl-badge-icon`, `.fl-favorite` and `.fl-badge-raw`. */
  .badge {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-1);
    height: 20px;
    padding: 0 var(--fl-space-2);
    border-radius: var(--fl-radius-xs);
    background: rgb(0 0 0 / 58%);
    color: var(--fl-viewer-text);
    font-size: var(--fl-font-micro);
    font-weight: 500;
    line-height: 1;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .badge.is-icon {
    width: 20px;
    padding: 0;
    justify-content: center;
  }
  .badge.is-favorite {
    color: #ff7b8a; /* fl-tokens-allow: favourite mark over photos, one colour in both themes */
  }
  .badge.is-raw {
    letter-spacing: 0.4px; /* fl-tokens-allow: optical spacing for the capitals, under the 2px step */
  }
  /* quick-wins.css `.qw-tile .at-rating`: the stars keep the top corner, clear of the caption. */
  .rating {
    position: absolute;
    top: 6px;
    inset-inline-end: 6px;
    display: flex;
    gap: 1px; /* fl-tokens-allow: hairline under the 2px step */
    padding: 3px 5px; /* fl-tokens-allow: the mock's star pill, sized to 11px stars */
    border-radius: var(--fl-radius-xs);
    background: rgb(0 0 0 / 58%);
    color: #ffd25e; /* fl-tokens-allow: star colour over photos, one colour in both themes */
  }
  .tile figcaption {
    position: absolute;
    inset-inline: 0;
    bottom: 0;
    padding: 6px var(--fl-space-2); /* fl-tokens-allow: the mock's caption strip, between the 4px and 8px steps */
    background: rgb(0 0 0 / 55%);
    color: var(--fl-viewer-text);
    font-size: var(--fl-font-micro);
  }
</style>
