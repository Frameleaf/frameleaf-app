<script lang="ts">
  import {
    AudioCodec,
    CQMode,
    emptyQueue,
    getHardwareCheck,
    getMediaCopies,
    getQueue,
    HardwareBackend,
    HlsVideoResolution,
    LibraryRedoQueue,
    LibraryRedoWhen,
    QueueCommand,
    QueueName,
    runQueueCommandLegacy,
    testVideoCard,
    ToneMapping,
    TranscodeHWAccel,
    TranscodePolicy,
    VideoCodec,
    VideoContainer,
    type MediaCopiesResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiChevronRight,
    mdiExpansionCard,
    mdiPlayBoxMultipleOutline,
    mdiShieldCheckOutline,
    mdiStop,
    mdiSync,
    mdiVideoOffOutline,
  } from '@mdi/js';
  import { DateTime } from 'luxon';
  import { onMount } from 'svelte';
  import type { Translations } from 'svelte-i18n';
  import { t } from '$lib/frameleaf/american';
  import { goto } from '$app/navigation';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import Checks from '$lib/components/frameleaf/settings/editing/Checks.svelte';
  import HdrPlaybackCheck from '$lib/components/frameleaf/settings/editing/HdrPlaybackCheck.svelte';
  import Advanced from '$lib/components/frameleaf/settings/kit/Advanced.svelte';
  import Amount from '$lib/components/frameleaf/settings/kit/Amount.svelte';
  import Field from '$lib/components/frameleaf/settings/kit/Field.svelte';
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
  import { formatLuxon } from '$lib/frameleaf/date-format';
  import { formatBytes } from '$lib/frameleaf/format-bytes';
  import { saveAndRedo } from '$lib/frameleaf/library-progress';
  import {
    applyPlaybackQuality,
    COPY_RULES,
    copyRuleOf,
    megabytesPerMinute,
    PLAYBACK_QUALITIES,
    playbackQualityOf,
    policyOf,
    type CopyRule,
    type PlaybackQuality,
  } from '$lib/frameleaf/playback-presets';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { requireSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import { handleError } from '$lib/utils/handle-error';

  const COPY_RULE_LABELS: Record<CopyRule, Translations> = {
    needed: 'frameleaf_play_vid_needed',
    all: 'frameleaf_play_vid_all',
  };

  const QUALITY_LABELS: Record<PlaybackQuality, Translations> = {
    good: 'frameleaf_play_vid_good',
    better: 'frameleaf_play_vid_better',
    best: 'frameleaf_play_vid_best',
  };

  const TRANSCODE_POLICY_LABELS: Record<TranscodePolicy, Translations> = {
    [TranscodePolicy.Required]: 'frameleaf_play_rule_required',
    [TranscodePolicy.All]: 'frameleaf_play_rule_all',
    [TranscodePolicy.Optimal]: 'frameleaf_play_rule_optimal',
    [TranscodePolicy.Bitrate]: 'frameleaf_play_rule_bitrate',
    [TranscodePolicy.Disabled]: 'frameleaf_play_rule_disabled',
  };

  const HW_BACKEND_TO_ACCEL: Partial<Record<HardwareBackend, TranscodeHWAccel>> = {
    [HardwareBackend.Nvenc]: TranscodeHWAccel.Nvenc,
    [HardwareBackend.Qsv]: TranscodeHWAccel.Qsv,
    [HardwareBackend.VaApi]: TranscodeHWAccel.Vaapi,
  };

  const ACCEL_LABELS: Record<TranscodeHWAccel, Translations> = {
    [TranscodeHWAccel.Nvenc]: 'frameleaf_play_card_nvenc',
    [TranscodeHWAccel.Qsv]: 'frameleaf_play_card_qsv',
    [TranscodeHWAccel.Vaapi]: 'frameleaf_play_card_vaapi',
    [TranscodeHWAccel.Rkmpp]: 'frameleaf_play_card_rkmpp',
    [TranscodeHWAccel.Disabled]: 'frameleaf_play_off',
  };

  const TARGET_RESOLUTION_OPTIONS = [
    { value: '480', label: '480p' },
    { value: '720', label: '720p' },
    { value: '1080', label: '1080p' },
    { value: '1440', label: '1440p' },
    { value: '2160', label: '4K' },
  ];

  const ENCODER_PRESETS = [
    'ultrafast',
    'superfast',
    'veryfast',
    'faster',
    'fast',
    'medium',
    'slow',
    'slower',
    'veryslow',
  ] as const;

  const VIDEO_CODEC_CHOICES = [
    { value: VideoCodec.H264, label: 'H.264' },
    { value: VideoCodec.Hevc, label: 'HEVC' },
    { value: VideoCodec.Vp9, label: 'VP9' },
    { value: VideoCodec.Av1, label: 'AV1' },
  ];

  const AUDIO_CODEC_CHOICES = [
    { value: AudioCodec.Aac, label: 'AAC' },
    { value: AudioCodec.Mp3, label: 'MP3' },
    { value: AudioCodec.Opus, label: 'Opus' },
    { value: AudioCodec.PcmS16Le, label: 'PCM 16-bit' },
  ];

  const TARGET_AUDIO_CHOICES = [
    { value: AudioCodec.Aac, label: 'AAC' },
    { value: AudioCodec.Mp3, label: 'MP3' },
    { value: AudioCodec.Opus, label: 'Opus' },
  ];

  const CONTAINER_CHOICES = [
    { value: VideoContainer.Mov, label: 'MOV' },
    { value: VideoContainer.Ogg, label: 'Ogg' },
    { value: VideoContainer.Webm, label: 'WebM' },
  ];

  const HLS_CODEC_CHOICES = [
    { value: VideoCodec.H264, label: 'H.264' },
    { value: VideoCodec.Hevc, label: 'HEVC' },
    { value: VideoCodec.Av1, label: 'AV1' },
  ];

  const HLS_RESOLUTION_CHOICES = [
    { value: HlsVideoResolution.$480, label: '480p' },
    { value: HlsVideoResolution.$720, label: '720p' },
    { value: HlsVideoResolution.$1080, label: '1080p' },
    { value: HlsVideoResolution.$1440, label: '1440p' },
    { value: HlsVideoResolution.$2160, label: '4K' },
  ];

  const QUEUE_POLL_INTERVAL_MS = 5000;

  const draftStore = requireSystemConfigDraft();
  const isLocked = $derived(featureFlagsManager.value.configFile);
  const ffmpegDraft = $derived(draftStore.draft.ffmpeg);
  const savedFfmpeg = $derived(draftStore.baseline.ffmpeg);

  let detectedGpu = $state<{ accel?: TranscodeHWAccel; name: string } | null>(null);
  let pendingVideos = $state(0);
  let statusNotice = $state('');
  let isRemaking = $state(false);
  let isStopping = $state(false);
  let isTestingCard = $state(false);
  let copyMetrics = $state<MediaCopiesResponseDto | undefined>(undefined);

  let metricsInFlight = false;
  let metricsPendingRetry = false;
  let lastFinishedTotal: number | undefined;

  function serializeCopySignature(cfg: typeof savedFfmpeg): string {
    return JSON.stringify([cfg.transcode, cfg.targetResolution, cfg.crf, cfg.preset]);
  }

  function formatShortDate(isoTimestamp: string): string {
    return formatLuxon(DateTime.fromISO(isoTimestamp, { locale: $locale }), { month: 'short', day: 'numeric' });
  }

  function resolveResolutionLabel(resolution: string): string {
    const match = TARGET_RESOLUTION_OPTIONS.find((item) => item.value === resolution);
    return match ? match.label : $t('frameleaf_play_target_original');
  }

  const activeCopyRule = $derived(copyRuleOf(ffmpegDraft.transcode));
  const activeQuality = $derived(playbackQualityOf(ffmpegDraft));
  const hasCopySettingChanges = $derived(serializeCopySignature(ffmpegDraft) !== serializeCopySignature(savedFfmpeg));
  const hdrToneMapEnabled = $derived(ffmpegDraft.tonemap !== ToneMapping.Disabled);
  const hardwareAccelOn = $derived(ffmpegDraft.accel !== TranscodeHWAccel.Disabled);
  const preferredAccelBackend = $derived(
    savedFfmpeg.accel === TranscodeHWAccel.Disabled ? detectedGpu?.accel : savedFfmpeg.accel,
  );
  const scheduledTonight = $derived(copyMetrics?.tonight.includes(LibraryRedoQueue.VideoConversion) ?? false);

  const hardwareHelpText = $derived.by(() => {
    if (hardwareAccelOn) {
      return $t('frameleaf_play_vid_card_set', { values: { name: $t(ACCEL_LABELS[ffmpegDraft.accel]) } });
    }
    if (detectedGpu?.accel) {
      return $t('frameleaf_play_vid_card_found', { values: { name: detectedGpu.name } });
    }
    return $t('frameleaf_play_vid_card_none');
  });

  const lastCardTestNote = $derived.by(() => {
    const record = copyMetrics?.videoCard.lastTest;
    if (!record) {
      return '';
    }
    const key = record.ok ? 'frameleaf_play_vid_tested_ok' : 'frameleaf_play_vid_tested_failed';
    return $t(key, { values: { date: formatShortDate(record.at) } });
  });

  const bitrateEstimateMap = $derived(
    megabytesPerMinute(
      playbackQualityOf(savedFfmpeg),
      copyMetrics ? { bytes: copyMetrics.playbackBytes, minutes: copyMetrics.copyMinutes } : undefined,
    ),
  );

  const additionalAllCopiesBytes = $derived.by(() => {
    if (!copyMetrics || !activeQuality) {
      return null;
    }
    const uncoveredMinutes = Math.max(0, copyMetrics.videoMinutes - copyMetrics.copyMinutes);
    return uncoveredMinutes * bitrateEstimateMap[activeQuality] * 1_000_000;
  });

  const heroBanner = $derived.by(() => {
    if (ffmpegDraft.transcode === TranscodePolicy.Disabled) {
      return {
        tone: 'quiet' as const,
        icon: mdiVideoOffOutline,
        title: $t('frameleaf_play_vid_off'),
        body: $t('frameleaf_play_vid_off_body'),
        cardFailed: false,
      };
    }

    const gpuFailureIso = copyMetrics?.videoCard.failedAt;
    if (gpuFailureIso && savedFfmpeg.accel !== TranscodeHWAccel.Disabled) {
      const slowdownFactor = copyMetrics?.videoCard.slowdown;
      return {
        tone: 'warn' as const,
        icon: mdiExpansionCard,
        title: $t('frameleaf_play_vid_card_failed', { values: { date: formatShortDate(gpuFailureIso) } }),
        body: slowdownFactor
          ? $t('frameleaf_play_vid_card_failed_body', { values: { times: Math.round(slowdownFactor) } })
          : $t('frameleaf_play_vid_card_failed_body_unknown'),
        cardFailed: true,
      };
    }

    if (pendingVideos > 0) {
      return {
        tone: 'good' as const,
        icon: mdiSync,
        title: $t('frameleaf_play_vid_working'),
        body: $t('frameleaf_play_vid_working_body', { values: { count: pendingVideos } }),
        cardFailed: false,
      };
    }

    const resLabel = resolveResolutionLabel(savedFfmpeg.targetResolution);
    const baselineRule = copyRuleOf(savedFfmpeg.transcode);
    const ruleSummary =
      baselineRule === 'all'
        ? $t('frameleaf_play_vid_ok_all', { values: { size: resLabel } })
        : baselineRule === 'needed'
          ? $t('frameleaf_play_vid_ok_needed', { values: { size: resLabel } })
          : $t('frameleaf_play_vid_ok_custom');

    let countsSummary = '';
    if (copyMetrics) {
      countsSummary =
        copyMetrics.playbackBytes === null
          ? $t('frameleaf_play_vid_count', {
              values: { count: copyMetrics.withCopy, total: copyMetrics.videos },
            })
          : $t('frameleaf_play_vid_count_space', {
              values: {
                count: copyMetrics.withCopy,
                total: copyMetrics.videos,
                size: formatBytes(copyMetrics.playbackBytes),
              },
            });
    }

    return {
      tone: 'good' as const,
      icon: mdiPlayBoxMultipleOutline,
      title: $t('frameleaf_play_vid_ok'),
      body: countsSummary ? `${ruleSummary} ${countsSummary}` : ruleSummary,
      cardFailed: false,
    };
  });

  const rereadDescription = $derived.by(() => {
    if (!copyMetrics) {
      return $t('frameleaf_play_vid_changed_body');
    }
    const switchedToAll =
      ffmpegDraft.transcode === TranscodePolicy.All && savedFfmpeg.transcode !== TranscodePolicy.All;
    return switchedToAll
      ? $t('frameleaf_play_vid_changed_all', { values: { count: copyMetrics.videos } })
      : $t('frameleaf_play_vid_changed_remake', { values: { count: copyMetrics.withCopy } });
  });

  const copyRuleHelp = $derived.by(() => {
    if (activeCopyRule === 'all' && additionalAllCopiesBytes !== null && copyRuleOf(savedFfmpeg.transcode) !== 'all') {
      return $t('frameleaf_play_vid_all_help_more', { values: { size: formatBytes(additionalAllCopiesBytes) } });
    }
    if (activeCopyRule) {
      return $t(`frameleaf_play_vid_${activeCopyRule}_help` as Translations);
    }
    return $t('frameleaf_play_vid_rule_custom_help');
  });

  const copyRuleOptions = $derived([
    ...COPY_RULES.map((choice) => ({ value: choice, label: $t(COPY_RULE_LABELS[choice]) })),
    ...(activeCopyRule ? [] : [{ value: 'custom', label: $t(TRANSCODE_POLICY_LABELS[ffmpegDraft.transcode]) }]),
  ]);

  const qualityOptions = $derived([
    ...PLAYBACK_QUALITIES.map((choice) => ({ value: choice, label: $t(QUALITY_LABELS[choice]) })),
    ...(activeQuality ? [] : [{ value: 'custom', label: $t('frameleaf_play_custom') }]),
  ]);

  const targetResolutionSelectOptions = $derived.by(() => {
    const current = ffmpegDraft.targetResolution;
    const isKnown = TARGET_RESOLUTION_OPTIONS.some((opt) => opt.value === current) || current === 'original';
    return [
      ...TARGET_RESOLUTION_OPTIONS,
      ...(isKnown ? [] : [{ value: current, label: current }]),
      { value: 'original', label: $t('frameleaf_play_target_original') },
    ];
  });

  const presetSelectOptions = $derived.by(() => {
    const current = ffmpegDraft.preset;
    const known = ENCODER_PRESETS.map((preset) => ({ value: preset, label: preset }));
    if ((ENCODER_PRESETS as readonly string[]).includes(current)) {
      return known;
    }
    return [...known, { value: current, label: current }];
  });

  const policySelectOptions = $derived(
    Object.values(TranscodePolicy).map((policy) => ({
      value: policy,
      label: $t(TRANSCODE_POLICY_LABELS[policy]),
    })),
  );

  const accelSelectOptions = $derived(
    Object.values(TranscodeHWAccel).map((accel) => ({
      value: accel,
      label: $t(ACCEL_LABELS[accel]),
    })),
  );

  const toneMapSelectOptions = $derived([
    { value: ToneMapping.Hable, label: 'Hable' },
    { value: ToneMapping.Mobius, label: 'Mobius' },
    { value: ToneMapping.Reinhard, label: 'Reinhard' },
    { value: ToneMapping.Disabled, label: $t('frameleaf_play_off') },
  ]);

  const cqModeSelectOptions = $derived([
    { value: CQMode.Auto, label: $t('frameleaf_play_cq_auto') },
    { value: CQMode.Cqp, label: 'CQP' },
    { value: CQMode.Icq, label: 'ICQ' },
  ]);

  async function refreshCopyMetrics() {
    if (metricsInFlight) {
      metricsPendingRetry = true;
      return;
    }
    metricsInFlight = true;
    try {
      do {
        metricsPendingRetry = false;
        try {
          copyMetrics = await getMediaCopies();
        } catch {
          // Status continues without library totals when metrics fetch fails.
        }
      } while (metricsPendingRetry);
    } finally {
      metricsInFlight = false;
    }
  }

  async function pollConversionQueue() {
    try {
      const response = await getQueue({ name: QueueName.VideoConversion });
      const previousPending = pendingVideos;
      pendingVideos = (response?.statistics.active ?? 0) + (response?.statistics.waiting ?? 0);

      const previousFinished = lastFinishedTotal;
      lastFinishedTotal = (response?.statistics.completed ?? 0) + (response?.statistics.failed ?? 0);

      const hasActivity =
        pendingVideos > 0 ||
        previousPending > 0 ||
        (previousFinished !== undefined && lastFinishedTotal !== previousFinished);

      if (hasActivity) {
        void refreshCopyMetrics();
      }
    } catch {
      // Queue counts stay omitted if unreachable.
    }
  }

  onMount(() => {
    void pollConversionQueue();
    void refreshCopyMetrics();

    void getHardwareCheck()
      .then((report) => {
        const host = report?.server;
        const matchedAccel = host ? HW_BACKEND_TO_ACCEL[host.backend] : undefined;
        detectedGpu = matchedAccel
          ? { accel: matchedAccel, name: host?.model ?? host?.vendor ?? $t(ACCEL_LABELS[matchedAccel]) }
          : null;
      })
      .catch(() => {
        // Hardware check details live on the dedicated hardware screen.
      });

    const pollHandle = setInterval(() => {
      void pollConversionQueue();
    }, QUEUE_POLL_INTERVAL_MS);

    return () => clearInterval(pollHandle);
  });

  function revertCopySettings() {
    draftStore.draft.ffmpeg.transcode = savedFfmpeg.transcode;
    draftStore.draft.ffmpeg.targetResolution = savedFfmpeg.targetResolution;
    draftStore.draft.ffmpeg.crf = savedFfmpeg.crf;
    draftStore.draft.ffmpeg.preset = savedFfmpeg.preset;
  }

  function toggleHdrToneMapping(enabled: boolean) {
    if (!enabled) {
      draftStore.draft.ffmpeg.tonemap = ToneMapping.Disabled;
      return;
    }
    draftStore.draft.ffmpeg.tonemap =
      savedFfmpeg.tonemap === ToneMapping.Disabled ? ToneMapping.Hable : savedFfmpeg.tonemap;
  }

  function toggleHardwareAcceleration(enabled: boolean) {
    if (!enabled) {
      draftStore.draft.ffmpeg.accel = TranscodeHWAccel.Disabled;
      return;
    }
    if (preferredAccelBackend) {
      draftStore.draft.ffmpeg.accel = preferredAccelBackend;
    }
  }

  async function runGpuDiagnostic() {
    isTestingCard = true;
    try {
      const cardStatus = await testVideoCard();
      if (copyMetrics) {
        copyMetrics = { ...copyMetrics, videoCard: cardStatus };
      }
      const latest = cardStatus.lastTest;
      if (!latest?.encoder) {
        statusNotice = $t('frameleaf_play_vid_card_none');
      } else if (latest.ok) {
        statusNotice = cardStatus.slowdown
          ? $t('frameleaf_play_vid_test_ok', { values: { times: Math.round(cardStatus.slowdown) } })
          : $t('frameleaf_play_vid_test_ok_plain');
      } else {
        statusNotice = $t('frameleaf_play_vid_test_failed');
      }
    } catch (error) {
      handleError(error, $t('frameleaf_play_vid_test_error'));
    } finally {
      isTestingCard = false;
    }
  }

  async function triggerRemakeAll() {
    isRemaking = true;
    try {
      await runQueueCommandLegacy({
        name: QueueName.VideoConversion,
        queueCommandDto: { command: QueueCommand.Start, force: true },
      });
      statusNotice = $t('frameleaf_play_vid_remake_started');
      await pollConversionQueue();
      void refreshCopyMetrics();
    } catch (error) {
      handleError(error, $t('frameleaf_play_vid_remake_failed'));
    } finally {
      isRemaking = false;
    }
  }

  async function cancelConversionQueue() {
    isStopping = true;
    try {
      await emptyQueue({ name: QueueName.VideoConversion, queueDeleteDto: { failed: false } });
      statusNotice = $t('frameleaf_play_vid_stopped');
      await pollConversionQueue();
    } catch (error) {
      handleError(error, $t('frameleaf_play_vid_stop_failed'));
    } finally {
      isStopping = false;
    }
  }

  async function saveFfmpegOnly() {
    if (await draftStore.saveKeys(['ffmpeg'])) {
      statusNotice = $t('frameleaf_play_vid_saved_new');
    }
  }

  async function saveAndScheduleRemake() {
    try {
      const queued = await saveAndRedo(
        draftStore,
        ['ffmpeg'],
        LibraryRedoQueue.VideoConversion,
        LibraryRedoWhen.Tonight,
      );
      if (queued) {
        statusNotice = $t('frameleaf_play_vid_saved_tonight');
        if (copyMetrics) {
          copyMetrics = {
            ...copyMetrics,
            tonight: [...copyMetrics.tonight, LibraryRedoQueue.VideoConversion],
          };
        }
      }
    } catch (error) {
      handleError(error, $t('frameleaf_play_vid_remake_failed'));
    }
  }
</script>

{#snippet cancelJobSnippet()}
  <Button disabled={isStopping || isLocked} onclick={cancelConversionQueue}>
    <Icon icon={mdiStop} size="1em" aria-hidden />
    {$t('frameleaf_play_stop')}
  </Button>
{/snippet}

{#snippet gpuFailureActions()}
  <Button variant="primary" disabled={isTestingCard} onclick={runGpuDiagnostic}>
    {$t('frameleaf_play_vid_test')}
  </Button>
  <Button onclick={() => goto(commandCenterUrl('processing', 'hardware'))}>
    {$t('frameleaf_play_vid_card_check')}
    <Icon icon={mdiChevronRight} size="1em" aria-hidden={true} />
  </Button>
{/snippet}

<KitPage>
  <Said
    message={statusNotice}
    onDismiss={() => {
      statusNotice = '';
    }}
  />

  <Hero
    tone={heroBanner.tone}
    icon={heroBanner.icon}
    title={heroBanner.title}
    body={heroBanner.body}
    label={$t('frameleaf_play_vid_label')}
    actions={heroBanner.cardFailed
      ? gpuFailureActions
      : pendingVideos > 0 && ffmpegDraft.transcode !== TranscodePolicy.Disabled
        ? cancelJobSnippet
        : undefined}
  />

  {#if scheduledTonight && pendingVideos === 0}
    <Notice title={$t('frameleaf_play_vid_tonight')}>
      {$t('frameleaf_play_vid_tonight_body')}
    </Notice>
  {/if}

  <Section title={$t('frameleaf_play_vid_section')}>
    <Row
      label={$t('frameleaf_play_vid_which')}
      help={copyRuleHelp}
      lead={activeCopyRule ? $t(COPY_RULE_LABELS[activeCopyRule]) : undefined}
    >
      <SegmentedControl
        label={$t('frameleaf_play_vid_which')}
        options={copyRuleOptions}
        value={activeCopyRule ?? 'custom'}
        disabled={isLocked}
        onChange={(selected) => {
          if (selected !== 'custom') {
            draftStore.draft.ffmpeg.transcode = policyOf(selected as CopyRule);
          }
        }}
      />
    </Row>

    <Row
      label={$t('frameleaf_play_vid_quality')}
      help={activeQuality
        ? $t(`frameleaf_play_vid_${activeQuality}_help_mb` as Translations, {
            values: { mb: bitrateEstimateMap[activeQuality] },
          })
        : $t('frameleaf_play_vid_quality_custom_help')}
      lead={activeQuality ? $t(QUALITY_LABELS[activeQuality]) : $t('frameleaf_play_custom')}
    >
      <SegmentedControl
        label={$t('frameleaf_play_vid_quality')}
        options={qualityOptions}
        value={activeQuality ?? 'custom'}
        disabled={isLocked}
        onChange={(selected) => {
          if (selected !== 'custom') {
            applyPlaybackQuality(draftStore.draft.ffmpeg, selected as PlaybackQuality);
          }
        }}
      />
    </Row>

    {#if hasCopySettingChanges}
      <Reread
        title={$t('frameleaf_play_vid_changed')}
        body={rereadDescription}
        disabled={isLocked}
        choices={[
          { label: $t('frameleaf_play_vid_save_tonight'), run: saveAndScheduleRemake },
          { label: $t('frameleaf_play_vid_save_new'), run: saveFfmpegOnly },
        ]}
        onUndo={revertCopySettings}
      />
    {/if}

    <Row label={$t('frameleaf_play_vid_remake_row')} help={$t('frameleaf_play_vid_remake_help')}>
      <Button disabled={isRemaking || ffmpegDraft.transcode === TranscodePolicy.Disabled} onclick={triggerRemakeAll}>
        {$t('frameleaf_play_vid_remake')}
      </Button>
    </Row>

    <Row label={$t('frameleaf_play_vid_hdr')} help={$t('frameleaf_play_vid_hdr_help')}>
      <Switch
        label={$t('frameleaf_play_vid_hdr')}
        checked={hdrToneMapEnabled}
        held={isLocked}
        onChange={toggleHdrToneMapping}
      />
    </Row>

    <Row label={$t('frameleaf_play_vid_adaptive')} help={$t('frameleaf_play_vid_adaptive_help')}>
      <Switch
        label={$t('frameleaf_play_vid_adaptive')}
        checked={ffmpegDraft.realtime.enabled}
        held={isLocked}
        onChange={(enabled) => {
          draftStore.draft.ffmpeg.realtime.enabled = enabled;
        }}
      />
    </Row>

    <Notice icon={mdiShieldCheckOutline} title={$t('frameleaf_play_vid_pledge')}>
      {$t('frameleaf_play_vid_pledge_body')}
    </Notice>
  </Section>

  <Section title={$t('frameleaf_play_vid_speed')}>
    <Row
      label={$t('frameleaf_play_vid_card')}
      help={lastCardTestNote ? `${hardwareHelpText} ${lastCardTestNote}` : hardwareHelpText}
    >
      <span class="control-cluster">
        <Button disabled={isTestingCard || (!hardwareAccelOn && !preferredAccelBackend)} onclick={runGpuDiagnostic}>
          {$t('frameleaf_play_vid_test')}
        </Button>
        <Switch
          label={$t('frameleaf_play_vid_card')}
          checked={hardwareAccelOn}
          held={isLocked || (!hardwareAccelOn && !preferredAccelBackend)}
          onChange={toggleHardwareAcceleration}
        />
      </span>
    </Row>

    {#if savedFfmpeg.accel !== TranscodeHWAccel.Disabled}
      <HdrPlaybackCheck card={$t(ACCEL_LABELS[savedFfmpeg.accel])} slowdown={copyMetrics?.videoCard.slowdown ?? null} />
    {/if}

    <Row label={$t('frameleaf_play_vid_card_where')} help={$t('frameleaf_play_vid_card_where_help')}>
      <Button onclick={() => goto(commandCenterUrl('processing', 'hardware'))}>
        {$t('frameleaf_play_vid_card_check')}
        <Icon icon={mdiChevronRight} size="1em" aria-hidden={true} />
      </Button>
    </Row>

    <Advanced summary={$t('frameleaf_play_adv_rule')}>
      <p class="group-note">{$t('frameleaf_play_adv_rule_hint')}</p>

      <Row label={$t('frameleaf_play_rule')} help={$t('frameleaf_play_rule_help')}>
        <Select
          label={$t('frameleaf_play_rule')}
          value={ffmpegDraft.transcode}
          options={policySelectOptions}
          disabled={isLocked}
          onChange={(policy) => {
            draftStore.draft.ffmpeg.transcode = policy as TranscodePolicy;
          }}
        />
      </Row>

      <Row label={$t('frameleaf_play_accept_video')} help={$t('frameleaf_play_accept_video_help')}>
        <Checks
          label={$t('frameleaf_play_accept_video')}
          value={ffmpegDraft.acceptedVideoCodecs}
          locked={[ffmpegDraft.targetVideoCodec]}
          options={VIDEO_CODEC_CHOICES}
          disabled={isLocked}
          onChange={(codecs) => {
            draftStore.draft.ffmpeg.acceptedVideoCodecs = codecs;
          }}
        />
      </Row>

      <Row label={$t('frameleaf_play_accept_audio')} help={$t('frameleaf_play_accept_audio_help')}>
        <Checks
          label={$t('frameleaf_play_accept_audio')}
          value={ffmpegDraft.acceptedAudioCodecs}
          locked={[ffmpegDraft.targetAudioCodec]}
          options={AUDIO_CODEC_CHOICES}
          disabled={isLocked}
          onChange={(codecs) => {
            draftStore.draft.ffmpeg.acceptedAudioCodecs = codecs;
          }}
        />
      </Row>

      <Row label={$t('frameleaf_play_accept_files')} help={$t('frameleaf_play_accept_files_help')}>
        <Checks
          label={$t('frameleaf_play_accept_files')}
          value={ffmpegDraft.acceptedContainers}
          options={CONTAINER_CHOICES}
          disabled={isLocked}
          onChange={(containers) => {
            draftStore.draft.ffmpeg.acceptedContainers = containers;
          }}
        />
      </Row>

      <Row label={$t('frameleaf_play_max_rate')} help={$t('frameleaf_play_max_rate_help')}>
        <Field
          label={$t('frameleaf_play_max_rate')}
          value={ffmpegDraft.maxBitrate}
          disabled={isLocked}
          onChange={(bitrate) => {
            draftStore.draft.ffmpeg.maxBitrate = bitrate;
          }}
        />
      </Row>
    </Advanced>

    <Advanced summary={$t('frameleaf_play_adv_made')}>
      <p class="group-note">{$t('frameleaf_play_adv_made_hint')}</p>

      <Row label={$t('frameleaf_play_target_size')}>
        <Select
          label={$t('frameleaf_play_target_size')}
          value={ffmpegDraft.targetResolution}
          options={targetResolutionSelectOptions}
          disabled={isLocked}
          onChange={(res) => {
            draftStore.draft.ffmpeg.targetResolution = res;
          }}
        />
      </Row>

      <Row label={$t('frameleaf_play_video_format')} help={$t('frameleaf_play_video_format_help')}>
        <Select
          label={$t('frameleaf_play_video_format')}
          value={ffmpegDraft.targetVideoCodec}
          options={VIDEO_CODEC_CHOICES}
          disabled={isLocked}
          onChange={(codecValue) => {
            const codec = codecValue as VideoCodec;
            draftStore.draft.ffmpeg.targetVideoCodec = codec;
            draftStore.draft.ffmpeg.acceptedVideoCodecs = [codec];
          }}
        />
      </Row>

      <Row label={$t('frameleaf_play_crf')} help={$t('frameleaf_play_crf_help')}>
        <Amount
          label={$t('frameleaf_play_crf')}
          unit={$t('frameleaf_play_crf_unit')}
          min={0}
          max={51}
          value={ffmpegDraft.crf}
          disabled={isLocked}
          onChange={(crfValue) => {
            draftStore.draft.ffmpeg.crf = crfValue;
          }}
        />
      </Row>

      <Row label={$t('frameleaf_play_speed')} help={$t('frameleaf_play_speed_help')}>
        <Select
          label={$t('frameleaf_play_speed')}
          value={ffmpegDraft.preset}
          options={presetSelectOptions}
          disabled={isLocked}
          onChange={(presetValue) => {
            draftStore.draft.ffmpeg.preset = presetValue;
          }}
        />
      </Row>

      <Row label={$t('frameleaf_play_sound')} help={$t('frameleaf_play_sound_help')}>
        <Select
          label={$t('frameleaf_play_sound')}
          value={ffmpegDraft.targetAudioCodec}
          options={TARGET_AUDIO_CHOICES}
          disabled={isLocked}
          onChange={(codecValue) => {
            const codec = codecValue as AudioCodec;
            draftStore.draft.ffmpeg.targetAudioCodec = codec;
            if (!draftStore.draft.ffmpeg.acceptedAudioCodecs.includes(codec)) {
              draftStore.draft.ffmpeg.acceptedAudioCodecs = [...draftStore.draft.ffmpeg.acceptedAudioCodecs, codec];
            }
          }}
        />
      </Row>

      <Row label={$t('frameleaf_play_threads')} help={$t('frameleaf_play_threads_help')}>
        <Amount
          label={$t('frameleaf_play_threads')}
          unit={$t('frameleaf_play_threads_unit')}
          min={0}
          max={256}
          value={ffmpegDraft.threads}
          disabled={isLocked}
          onChange={(threads) => {
            draftStore.draft.ffmpeg.threads = threads;
          }}
        />
      </Row>

      <Row label={$t('frameleaf_play_tonemap')} help={$t('frameleaf_play_tonemap_help')}>
        <Select
          label={$t('frameleaf_play_tonemap')}
          value={ffmpegDraft.tonemap}
          options={toneMapSelectOptions}
          disabled={isLocked}
          onChange={(method) => {
            draftStore.draft.ffmpeg.tonemap = method as ToneMapping;
          }}
        />
      </Row>

      <Row label={$t('frameleaf_play_two_pass')} help={$t('frameleaf_play_two_pass_help')}>
        <Switch
          label={$t('frameleaf_play_two_pass')}
          checked={ffmpegDraft.twoPass}
          held={isLocked}
          onChange={(enabled) => {
            draftStore.draft.ffmpeg.twoPass = enabled;
          }}
        />
      </Row>

      <Row label={$t('frameleaf_play_gop')} help={$t('frameleaf_play_gop_help')}>
        <Amount
          label={$t('frameleaf_play_gop')}
          unit={$t('frameleaf_play_frames_unit')}
          min={0}
          max={100_000}
          value={ffmpegDraft.gopSize}
          disabled={isLocked}
          onChange={(gop) => {
            draftStore.draft.ffmpeg.gopSize = gop;
          }}
        />
      </Row>
    </Advanced>

    <Advanced summary={$t('frameleaf_play_adv_card')}>
      <p class="group-note">{$t('frameleaf_play_adv_card_hint')}</p>

      <Row label={$t('frameleaf_play_card_kind')} help={$t('frameleaf_play_card_kind_help')}>
        <Select
          label={$t('frameleaf_play_card_kind')}
          value={ffmpegDraft.accel}
          options={accelSelectOptions}
          disabled={isLocked}
          onChange={(accel) => {
            draftStore.draft.ffmpeg.accel = accel as TranscodeHWAccel;
          }}
        />
      </Row>

      <Row label={$t('frameleaf_play_card_decode')} help={$t('frameleaf_play_card_decode_help')}>
        <Switch
          label={$t('frameleaf_play_card_decode')}
          checked={ffmpegDraft.accelDecode}
          held={isLocked}
          onChange={(enabled) => {
            draftStore.draft.ffmpeg.accelDecode = enabled;
          }}
        />
      </Row>

      <Row label={$t('frameleaf_play_card_device')} help={$t('frameleaf_play_card_device_help')}>
        <Field
          label={$t('frameleaf_play_card_device')}
          value={ffmpegDraft.preferredHwDevice}
          disabled={isLocked}
          onChange={(devicePath) => {
            draftStore.draft.ffmpeg.preferredHwDevice = devicePath;
          }}
        />
      </Row>

      <Row label={$t('frameleaf_play_bframes')} help={$t('frameleaf_play_bframes_help')}>
        <Amount
          label={$t('frameleaf_play_bframes')}
          unit={$t('frameleaf_play_frames_unit')}
          min={-1}
          max={16}
          value={ffmpegDraft.bframes}
          disabled={isLocked}
          onChange={(frames) => {
            draftStore.draft.ffmpeg.bframes = frames;
          }}
        />
      </Row>

      <Row label={$t('frameleaf_play_refs')} help={$t('frameleaf_play_refs_help')}>
        <Amount
          label={$t('frameleaf_play_refs')}
          unit={$t('frameleaf_play_frames_unit')}
          min={0}
          max={6}
          value={ffmpegDraft.refs}
          disabled={isLocked}
          onChange={(refs) => {
            draftStore.draft.ffmpeg.refs = refs;
          }}
        />
      </Row>

      <Row label={$t('frameleaf_play_cq_mode')} help={$t('frameleaf_play_cq_mode_help')}>
        <Select
          label={$t('frameleaf_play_cq_mode')}
          value={ffmpegDraft.cqMode}
          options={cqModeSelectOptions}
          disabled={isLocked}
          onChange={(mode) => {
            draftStore.draft.ffmpeg.cqMode = mode as CQMode;
          }}
        />
      </Row>

      <Row label={$t('frameleaf_play_temporal')} help={$t('frameleaf_play_temporal_help')}>
        <Switch
          label={$t('frameleaf_play_temporal')}
          checked={ffmpegDraft.temporalAQ}
          held={isLocked}
          onChange={(enabled) => {
            draftStore.draft.ffmpeg.temporalAQ = enabled;
          }}
        />
      </Row>
    </Advanced>

    <Advanced summary={$t('frameleaf_play_adv_hls')}>
      <p class="group-note">{$t('frameleaf_play_adv_hls_hint')}</p>

      <Row label={$t('frameleaf_play_stream_formats')}>
        <Checks
          label={$t('frameleaf_play_stream_formats')}
          value={ffmpegDraft.realtime.videoCodecs}
          options={HLS_CODEC_CHOICES}
          disabled={isLocked || !ffmpegDraft.realtime.enabled}
          onChange={(codecs) => {
            draftStore.draft.ffmpeg.realtime.videoCodecs = codecs;
          }}
        />
      </Row>

      <Row label={$t('frameleaf_play_stream_steps')} help={$t('frameleaf_play_stream_steps_help')}>
        <Checks
          label={$t('frameleaf_play_stream_steps')}
          value={ffmpegDraft.realtime.resolutions}
          options={HLS_RESOLUTION_CHOICES}
          disabled={isLocked || !ffmpegDraft.realtime.enabled}
          onChange={(resolutions) => {
            draftStore.draft.ffmpeg.realtime.resolutions = resolutions;
          }}
        />
      </Row>
    </Advanced>
  </Section>

  <SettingActions keys={['ffmpeg']} disabled={isLocked} />
</KitPage>

<style>
  .control-cluster {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
  }

  .group-note {
    max-width: 560px;
    margin: 0 0 var(--fl-space-3);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
</style>
