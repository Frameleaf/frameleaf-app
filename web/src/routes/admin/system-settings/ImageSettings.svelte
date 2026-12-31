<script lang="ts">
  import {
    Colorspace,
    emptyQueue,
    getMediaCopies,
    getQueue,
    ImageFormat,
    LibraryRedoQueue,
    LibraryRedoWhen,
    QueueCommand,
    QueueName,
    runQueueCommandLegacy,
    type MediaCopiesResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiChevronRight, mdiImageMultipleOutline, mdiStop, mdiSync } from '@mdi/js';
  import { onMount } from 'svelte';
  import type { Translations } from 'svelte-i18n';
  import { t } from '$lib/frameleaf/american';
  import { goto } from '$app/navigation';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import Scale from '$lib/components/frameleaf/settings/editing/Scale.svelte';
  import Advanced from '$lib/components/frameleaf/settings/kit/Advanced.svelte';
  import Hero from '$lib/components/frameleaf/settings/kit/Hero.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Reread from '$lib/components/frameleaf/settings/kit/Reread.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Said from '$lib/components/frameleaf/settings/kit/Said.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Select from '$lib/components/frameleaf/settings/kit/Select.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import SettingActions from '$lib/components/frameleaf/settings/SettingActions.svelte';
  import { formatBytes } from '$lib/frameleaf/format-bytes';
  import { saveAndRedo } from '$lib/frameleaf/library-progress';
  import {
    applyPreviewQuality,
    PREVIEW_QUALITIES,
    previewQualityOf,
    previewSpaceFor,
    type PreviewQuality,
  } from '$lib/frameleaf/playback-presets';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { requireSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { handleError } from '$lib/utils/handle-error';

  const QUALITY_LABEL_KEYS: Record<PreviewQuality, Translations> = {
    saver: 'frameleaf_play_img_saver',
    balanced: 'frameleaf_play_img_balanced',
    sharp: 'frameleaf_play_img_sharp',
  };

  const SIZE_TIER_KEYS: readonly Translations[] = [
    'frameleaf_play_size_smaller',
    'frameleaf_play_size_small',
    'frameleaf_play_size_medium',
    'frameleaf_play_size_large',
    'frameleaf_play_size_largest',
  ];

  const THUMBNAIL_PIXEL_SIZES = [200, 250, 480, 720, 1080] as const;
  const PREVIEW_PIXEL_SIZES = [720, 1080, 1440, 2160] as const;
  const IMAGE_FORMAT_OPTIONS = [
    { value: ImageFormat.Webp, label: 'WebP' },
    { value: ImageFormat.Jpeg, label: 'JPEG' },
  ];

  type FormatTarget = { format: ImageFormat; progressive?: boolean };

  const draftStore = requireSystemConfigDraft();
  const isLocked = $derived(featureFlagsManager.value.configFile);
  const imageDraft = $derived(draftStore.draft.image);
  const savedImage = $derived(draftStore.baseline.image);

  let queuedItemCount = $state(0);
  let feedbackBanner = $state('');
  let isRebuildingNow = $state(false);
  let isStoppingQueue = $state(false);
  let mediaMetrics = $state<MediaCopiesResponseDto | undefined>(undefined);

  let queuePollSequence = 0;

  function serializePreviewConfig(cfg: typeof savedImage): string {
    return JSON.stringify([cfg.thumbnail, cfg.preview, cfg.fullsize, cfg.colorspace, cfg.extractEmbedded]);
  }

  const activeQualityPreset = $derived(previewQualityOf(imageDraft));
  const hasRebuildRelevantEdits = $derived(serializePreviewConfig(imageDraft) !== serializePreviewConfig(savedImage));
  const totalAssetCount = $derived(mediaMetrics ? mediaMetrics.photos + mediaMetrics.videos : 0);
  const scheduledForTonight = $derived(mediaMetrics?.tonight.includes(LibraryRedoQueue.ThumbnailGeneration) ?? false);

  const readyHeroDescription = $derived(
    mediaMetrics && mediaMetrics.previewsBytes !== null
      ? $t('frameleaf_play_img_ok_space', {
          values: { size: formatBytes(mediaMetrics.previewsBytes), count: totalAssetCount },
        })
      : $t('frameleaf_play_img_ok_body'),
  );

  const qualityControlOptions = $derived([
    ...PREVIEW_QUALITIES.map((preset) => ({ value: preset, label: $t(QUALITY_LABEL_KEYS[preset]) })),
    ...(activeQualityPreset ? [] : [{ value: 'custom', label: $t('frameleaf_play_custom') }]),
  ]);

  const colorspaceOptions = $derived([
    { value: Colorspace.P3, label: $t('frameleaf_play_colour_p3') },
    { value: Colorspace.Srgb, label: $t('frameleaf_play_colour_srgb') },
  ]);

  function estimateChoiceFootprint(preset: PreviewQuality): string {
    if (!mediaMetrics || mediaMetrics.previewsBytes === null || mediaMetrics.previewsBytes <= 0) {
      return '';
    }
    const projectedBytes = previewSpaceFor(mediaMetrics.previewsBytes, savedImage, preset);
    return $t('frameleaf_play_img_space_choice', { values: { size: formatBytes(projectedBytes) } });
  }

  function buildSizeSelectOptions(presets: readonly number[], currentPx: number) {
    const tierKeys = presets.length === THUMBNAIL_PIXEL_SIZES.length ? SIZE_TIER_KEYS : SIZE_TIER_KEYS.slice(1);
    const items = presets.map((px, idx) => ({
      value: String(px),
      label: $t(tierKeys[idx], { values: { size: px } }),
    }));
    if (presets.includes(currentPx)) {
      return items;
    }
    return [
      ...items,
      { value: String(currentPx), label: $t('frameleaf_play_size_px', { values: { size: currentPx } }) },
    ];
  }

  function applyImageFormat(target: FormatTarget, nextFormat: string) {
    const parsed = nextFormat as ImageFormat;
    target.format = parsed;
    if (parsed === ImageFormat.Webp) {
      target.progressive = false;
    }
  }

  function revertPreviewEdits() {
    const baselineSnapshot = $state.snapshot(savedImage);
    draftStore.draft.image.thumbnail = { ...baselineSnapshot.thumbnail };
    draftStore.draft.image.preview = { ...baselineSnapshot.preview };
    draftStore.draft.image.fullsize = { ...baselineSnapshot.fullsize };
    draftStore.draft.image.colorspace = baselineSnapshot.colorspace;
    draftStore.draft.image.extractEmbedded = baselineSnapshot.extractEmbedded;
  }

  async function syncThumbnailQueue() {
    const requestId = ++queuePollSequence;
    try {
      const response = await getQueue({ name: QueueName.ThumbnailGeneration });
      if (requestId !== queuePollSequence) {
        return;
      }
      queuedItemCount = (response?.statistics.active ?? 0) + (response?.statistics.waiting ?? 0);
    } catch {
      if (requestId === queuePollSequence) {
        queuedItemCount = 0;
      }
    }
  }

  onMount(async () => {
    await syncThumbnailQueue();
    try {
      mediaMetrics = await getMediaCopies();
    } catch {
      // Sizes are omitted if metrics cannot be read.
    }
  });

  async function cancelRebuildQueue() {
    isStoppingQueue = true;
    try {
      await emptyQueue({ name: QueueName.ThumbnailGeneration, queueDeleteDto: { failed: false } });
      feedbackBanner = $t('frameleaf_play_img_stopped');
      await syncThumbnailQueue();
    } catch (error) {
      handleError(error, $t('frameleaf_play_img_stop_failed'));
    } finally {
      isStoppingQueue = false;
    }
  }

  async function saveImageOnly() {
    if (await draftStore.saveKeys(['image'])) {
      feedbackBanner = $t('frameleaf_play_img_saved_new');
    }
  }

  async function saveAndScheduleTonight() {
    try {
      const queued = await saveAndRedo(
        draftStore,
        ['image'],
        LibraryRedoQueue.ThumbnailGeneration,
        LibraryRedoWhen.Tonight,
      );
      if (queued) {
        feedbackBanner = $t('frameleaf_play_img_saved_tonight');
        if (mediaMetrics) {
          mediaMetrics = {
            ...mediaMetrics,
            tonight: [...mediaMetrics.tonight, LibraryRedoQueue.ThumbnailGeneration],
          };
        }
      }
    } catch (error) {
      handleError(error, $t('frameleaf_play_img_rebuild_failed'));
    }
  }

  async function startFullRebuild() {
    isRebuildingNow = true;
    try {
      await runQueueCommandLegacy({
        name: QueueName.ThumbnailGeneration,
        queueCommandDto: { command: QueueCommand.Start, force: true },
      });
      feedbackBanner = $t('frameleaf_play_img_rebuild_started');
      await syncThumbnailQueue();
    } catch (error) {
      handleError(error, $t('frameleaf_play_img_rebuild_failed'));
    } finally {
      isRebuildingNow = false;
    }
  }

  const qualityHelpDescription = $derived(
    activeQualityPreset
      ? `${$t(`frameleaf_play_img_${activeQualityPreset}_help` as Translations)} ${estimateChoiceFootprint(activeQualityPreset)}`.trim()
      : $t('frameleaf_play_img_custom_help'),
  );
</script>

<KitPage>
  <Said
    message={feedbackBanner}
    onDismiss={() => {
      feedbackBanner = '';
    }}
  />

  {#if queuedItemCount > 0}
    <Hero
      icon={mdiSync}
      title={$t('frameleaf_play_img_working')}
      body={$t('frameleaf_play_img_working_body', { values: { count: queuedItemCount } })}
      label={$t('frameleaf_play_img_label')}
    >
      {#snippet actions()}
        <Button disabled={isStoppingQueue || isLocked} onclick={cancelRebuildQueue}>
          <Icon icon={mdiStop} size="1em" aria-hidden />
          {$t('frameleaf_play_stop')}
        </Button>
      {/snippet}
    </Hero>
  {:else if mediaMetrics && mediaMetrics.withoutPreview > 0}
    <Hero
      tone="warn"
      icon={mdiImageMultipleOutline}
      title={$t('frameleaf_play_img_missing', { values: { count: mediaMetrics.withoutPreview } })}
      body={$t('frameleaf_play_img_missing_body')}
      label={$t('frameleaf_play_img_label')}
    />
  {:else}
    <Hero
      icon={mdiImageMultipleOutline}
      title={$t('frameleaf_play_img_ok')}
      body={readyHeroDescription}
      label={$t('frameleaf_play_img_label')}
    />
  {/if}

  {#if scheduledForTonight && queuedItemCount === 0}
    <Notice title={$t('frameleaf_play_img_tonight')}>
      {$t('frameleaf_play_img_tonight_body')}
    </Notice>
  {/if}

  <Section title={$t('frameleaf_play_img_section')}>
    <Row
      label={$t('frameleaf_play_img_quality')}
      help={qualityHelpDescription}
      lead={activeQualityPreset ? $t(QUALITY_LABEL_KEYS[activeQualityPreset]) : $t('frameleaf_play_custom')}
    >
      <SegmentedControl
        label={$t('frameleaf_play_img_quality')}
        options={qualityControlOptions}
        value={activeQualityPreset ?? 'custom'}
        disabled={isLocked}
        onChange={(selected) => {
          if (selected !== 'custom') {
            applyPreviewQuality(draftStore.draft.image, selected as PreviewQuality);
          }
        }}
      />
    </Row>

    <Row label={$t('frameleaf_play_img_full')} help={$t('frameleaf_play_img_full_help')}>
      <Switch
        label={$t('frameleaf_play_img_full')}
        checked={imageDraft.fullsize.enabled}
        held={isLocked}
        onChange={(enabled) => {
          draftStore.draft.image.fullsize.enabled = enabled;
        }}
      />
    </Row>

    {#if hasRebuildRelevantEdits}
      <Reread
        title={$t('frameleaf_play_img_changed')}
        body={$t('frameleaf_play_img_changed_reread', { values: { count: totalAssetCount } })}
        disabled={isLocked}
        choices={[
          { label: $t('frameleaf_play_img_save_tonight'), run: saveAndScheduleTonight },
          { label: $t('frameleaf_play_img_save_new'), run: saveImageOnly },
        ]}
        onUndo={revertPreviewEdits}
      />
    {/if}

    <Row label={$t('frameleaf_play_img_rebuild_row')} help={$t('frameleaf_play_img_rebuild_help')}>
      <Button disabled={isRebuildingNow} onclick={startFullRebuild}>
        {$t('frameleaf_play_img_rebuild')}
      </Button>
    </Row>

    <Row label={$t('frameleaf_play_img_overnight')} help={$t('frameleaf_play_img_overnight_help')}>
      <Button onclick={() => goto(commandCenterUrl('processing', 'nightly-tasks'))}>
        {$t('frameleaf_play_overnight_link')}
        <Icon icon={mdiChevronRight} size="1em" aria-hidden />
      </Button>
    </Row>

    <Advanced summary={$t('frameleaf_play_adv_thumbnails')}>
      <p class="section-note">{$t('frameleaf_play_adv_thumbnails_hint')}</p>

      <Row label={$t('frameleaf_play_size')} help={$t('frameleaf_play_size_help')}>
        <Select
          label={$t('frameleaf_play_thumbnail_size')}
          value={String(imageDraft.thumbnail.size)}
          options={buildSizeSelectOptions(THUMBNAIL_PIXEL_SIZES, imageDraft.thumbnail.size)}
          disabled={isLocked}
          onChange={(sizeValue) => {
            draftStore.draft.image.thumbnail.size = Number(sizeValue);
          }}
        />
      </Row>

      <Row label={$t('frameleaf_play_format')} help={$t('frameleaf_play_format_help')}>
        <SegmentedControl
          label={$t('frameleaf_play_thumbnail_format')}
          options={IMAGE_FORMAT_OPTIONS}
          value={imageDraft.thumbnail.format}
          disabled={isLocked}
          onChange={(fmt) => applyImageFormat(draftStore.draft.image.thumbnail, fmt)}
        />
      </Row>

      <Row label={$t('frameleaf_play_quality')}>
        <Scale
          label={$t('frameleaf_play_thumbnail_quality')}
          low={$t('frameleaf_play_quality_low')}
          high={$t('frameleaf_play_quality_high')}
          value={imageDraft.thumbnail.quality}
          disabled={isLocked}
          onChange={(val) => {
            draftStore.draft.image.thumbnail.quality = val;
          }}
        />
      </Row>

      <Row label={$t('frameleaf_play_blurry')} help={$t('frameleaf_play_blurry_help')}>
        <Switch
          label={$t('frameleaf_play_thumbnail_blurry')}
          checked={imageDraft.thumbnail.progressive ?? false}
          held={isLocked || imageDraft.thumbnail.format === ImageFormat.Webp}
          onChange={(enabled) => {
            draftStore.draft.image.thumbnail.progressive = enabled;
          }}
        />
      </Row>

      <Row label={$t('frameleaf_play_jxl_variant')} help={$t('frameleaf_play_jxl_variant_thumb_help')}>
        <Switch
          label={$t('frameleaf_play_thumbnail_jxl')}
          checked={imageDraft.thumbnail.jxlVariant ?? false}
          held={isLocked}
          onChange={(enabled) => {
            draftStore.draft.image.thumbnail.jxlVariant = enabled;
          }}
        />
      </Row>
    </Advanced>

    <Advanced summary={$t('frameleaf_play_adv_previews')}>
      <p class="section-note">{$t('frameleaf_play_adv_previews_hint')}</p>

      <Row label={$t('frameleaf_play_size')} help={$t('frameleaf_play_size_help')}>
        <Select
          label={$t('frameleaf_play_preview_size')}
          value={String(imageDraft.preview.size)}
          options={buildSizeSelectOptions(PREVIEW_PIXEL_SIZES, imageDraft.preview.size)}
          disabled={isLocked}
          onChange={(sizeValue) => {
            draftStore.draft.image.preview.size = Number(sizeValue);
          }}
        />
      </Row>

      <Row label={$t('frameleaf_play_format')} help={$t('frameleaf_play_format_help')}>
        <SegmentedControl
          label={$t('frameleaf_play_preview_format')}
          options={IMAGE_FORMAT_OPTIONS}
          value={imageDraft.preview.format}
          disabled={isLocked}
          onChange={(fmt) => applyImageFormat(draftStore.draft.image.preview, fmt)}
        />
      </Row>

      <Row label={$t('frameleaf_play_quality')}>
        <Scale
          label={$t('frameleaf_play_preview_quality')}
          low={$t('frameleaf_play_quality_low')}
          high={$t('frameleaf_play_quality_high')}
          value={imageDraft.preview.quality}
          disabled={isLocked}
          onChange={(val) => {
            draftStore.draft.image.preview.quality = val;
          }}
        />
      </Row>

      <Row label={$t('frameleaf_play_blurry')} help={$t('frameleaf_play_blurry_help')}>
        <Switch
          label={$t('frameleaf_play_preview_blurry')}
          checked={imageDraft.preview.progressive ?? false}
          held={isLocked || imageDraft.preview.format === ImageFormat.Webp}
          onChange={(enabled) => {
            draftStore.draft.image.preview.progressive = enabled;
          }}
        />
      </Row>

      <Row label={$t('frameleaf_play_jxl_variant')} help={$t('frameleaf_play_jxl_variant_preview_help')}>
        <Switch
          label={$t('frameleaf_play_preview_jxl')}
          checked={imageDraft.preview.jxlVariant ?? false}
          held={isLocked}
          onChange={(enabled) => {
            draftStore.draft.image.preview.jxlVariant = enabled;
          }}
        />
      </Row>
    </Advanced>

    <Advanced summary={$t('frameleaf_play_adv_full')}>
      <p class="section-note">{$t('frameleaf_play_adv_full_hint')}</p>

      <Row label={$t('frameleaf_play_format')} help={$t('frameleaf_play_format_full_help')}>
        <SegmentedControl
          label={$t('frameleaf_play_full_format')}
          options={IMAGE_FORMAT_OPTIONS}
          value={imageDraft.fullsize.format}
          disabled={isLocked || !imageDraft.fullsize.enabled}
          onChange={(fmt) => applyImageFormat(draftStore.draft.image.fullsize, fmt)}
        />
      </Row>

      <Row label={$t('frameleaf_play_quality')}>
        <Scale
          label={$t('frameleaf_play_full_quality')}
          low={$t('frameleaf_play_quality_low')}
          high={$t('frameleaf_play_quality_high')}
          value={imageDraft.fullsize.quality}
          disabled={isLocked || !imageDraft.fullsize.enabled}
          onChange={(val) => {
            draftStore.draft.image.fullsize.quality = val;
          }}
        />
      </Row>

      <Row label={$t('frameleaf_play_blurry')} help={$t('frameleaf_play_blurry_help')}>
        <Switch
          label={$t('frameleaf_play_full_blurry')}
          checked={imageDraft.fullsize.progressive ?? false}
          held={isLocked || !imageDraft.fullsize.enabled || imageDraft.fullsize.format === ImageFormat.Webp}
          onChange={(enabled) => {
            draftStore.draft.image.fullsize.progressive = enabled;
          }}
        />
      </Row>
    </Advanced>

    <Advanced summary={$t('frameleaf_play_adv_colour')}>
      <Row label={$t('frameleaf_play_colour')} help={$t('frameleaf_play_colour_help')}>
        <SegmentedControl
          label={$t('frameleaf_play_colour')}
          options={colorspaceOptions}
          value={imageDraft.colorspace}
          disabled={isLocked}
          onChange={(space) => {
            draftStore.draft.image.colorspace = space as Colorspace;
          }}
        />
      </Row>

      <Row label={$t('frameleaf_play_camera')} help={$t('frameleaf_play_camera_help')}>
        <Switch
          label={$t('frameleaf_play_camera')}
          checked={imageDraft.extractEmbedded}
          held={isLocked}
          onChange={(enabled) => {
            draftStore.draft.image.extractEmbedded = enabled;
          }}
        />
      </Row>

      <Row label={$t('frameleaf_play_raw')} help={$t('frameleaf_play_raw_help')}>
        <Switch
          label={$t('frameleaf_play_raw')}
          checked={imageDraft.enhancedRaw?.enabled !== false}
          held={isLocked}
          onChange={(enabled) => {
            draftStore.draft.image.enhancedRaw = { enabled };
          }}
        />
      </Row>
    </Advanced>
  </Section>

  <SettingActions keys={['image']} disabled={isLocked} />
</KitPage>

<style>
  .section-note {
    max-width: 560px;
    margin: 0 0 var(--fl-space-3);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
</style>
