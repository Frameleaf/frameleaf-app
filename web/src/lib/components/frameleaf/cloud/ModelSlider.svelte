<script lang="ts">
  /**
   * The model slider (FL-159, handoff §3.3; prototype ModelSlider.jsx and gpu-models.css): every model
   * for one kind of work, light → heavy, banded by where it runs with the detected hardware —
   * white = this server's processor, green = your GPU, blue = Frameleaf Cloud only. Each stop has an
   * icon and a text label and the selected stop a full line, so colour is never the only signal.
   * Built on native radio buttons (a radio group: arrow keys move between the stops that can be
   * chosen). The route decides what can be chosen: Local only crosses out blue stops with the reason,
   * and Cloud only moves hostable models to blue; a model's licence never keeps it off blue (FL-451).
   * Below phone width the stops show their icons only.
   *
   * FL-455: smart search and faces have sliders too. Their blue stops are this server's own models run
   * on Frameleaf Cloud, one right after each local model the live catalogue says it runs (`twins`);
   * without a catalogue the slider has white and green stops only. `tiered` adds the quality word above
   * every stop, which stays when the names are hidden on a phone.
   */
  import './gpu-models.css';
  import { formatDateTime, formatDuration, formatRatePerMinute, formatUsd } from '$lib/frameleaf/cloud-ml';
  import {
    bandIconFor,
    GENERIC_CLOUD_STOP,
    isMatchedWorkload,
    ladderStates,
    localTwinId,
    matchedStopStates,
    modelLicenceNoteKey,
    modelNoteKey,
    withLiveCloudStops,
    workloadUnitKey,
    workloadUnits,
    type Benchmark,
    type DesktopGpuCandidate,
    type DetectedGpu,
    type GpuProfileId,
    type LiveCloudTwin,
    type PositionState,
    type RouteMode,
    type SliderWorkload,
  } from '$lib/frameleaf/gpu-model-catalog';
  import { stopTiers, tierKey } from '$lib/frameleaf/model-tiers';
  import Pill from '$lib/components/frameleaf/settings/kit/Pill.svelte';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiCancel,
    mdiChip,
    mdiCloudOutline,
    mdiDesktopTowerMonitor,
    mdiExpansionCard,
    mdiInformationOutline,
  } from '@mdi/js';
  import { tick } from 'svelte';
  import { t } from '$lib/frameleaf/american';
  import { locale, type Translations } from 'svelte-i18n';

  type Props = {
    workload: SliderWorkload;
    value: string | null | undefined;
    gpu: DetectedGpu | null;
    desktopFleet?: readonly DesktopGpuCandidate[];
    route: RouteMode;
    benchmark?: Benchmark | null;
    cpuProfile?: GpuProfileId;
    label: string;
    hideLegend?: boolean;
    disabled?: boolean;
    /** Disables every local stop with this reason (for example a busy or missing worker). */
    localDisabledReason?: string;
    /** FL-455: the entries of the live catalogue that run this server's own models (search and faces). */
    twins?: readonly LiveCloudTwin[];
    /** The blue stops, when they come from Frameleaf Cloud itself rather than this slider's own list. */
    cloudStops?: readonly PositionState[];
    /** Show the quality word of each stop, and say "Faster" to "Better results" along the track. */
    tiered?: boolean;
    /** Said in place of "nothing can run this" when the saved model is simply not one of the stops. */
    customNote?: string;
    /** Optional At home / Ask each time / Frameleaf Cloud route toggle shown in the slider header. */
    routeToggle?: { onChange: (next: 'local' | 'both' | 'cloud') => void } | null;
    onChange?: (id: string, state: PositionState) => void;
  };

  let {
    workload,
    value,
    gpu,
    desktopFleet = [],
    route,
    benchmark = null,
    cpuProfile = 'cpu8',
    label,
    hideLegend = false,
    disabled = false,
    localDisabledReason = '',
    twins = [],
    cloudStops,
    tiered = false,
    customNote,
    routeToggle = null,
    onChange,
  }: Props = $props();

  const id = $props.id();

  const modelName = (entry: PositionState, short = false) => {
    if (entry.item.id === 'render-software@1') {
      return $t(short ? 'frameleaf_model_render_software_short' : 'frameleaf_model_render_software');
    }
    if (entry.item.id === 'render-hardware@1') {
      return $t(short ? 'frameleaf_model_render_hardware_short' : 'frameleaf_model_render_hardware');
    }
    return short ? entry.item.short : entry.item.name;
  };

  const reasonText = (entry: PositionState) =>
    entry.reasons.map((reason) => $t(reason.key as Translations, { values: reason.values })).join(' ');

  const options = $derived({
    gpu,
    desktopFleet,
    // live blue stops replace the ladder's, so Cloud only doesn't move the home models to blue
    route: cloudStops && route === 'cloud' ? ('both' as const) : route,
    benchmark,
    cpuProfile,
  });
  const ladder = $derived(
    isMatchedWorkload(workload) ? matchedStopStates(workload, twins, options) : ladderStates(workload, options),
  );
  const stops = $derived(
    (cloudStops ? withLiveCloudStops(ladder, cloudStops, route) : ladder).map((entry) =>
      localDisabledReason && entry.runsOn === 'local' && !entry.disabled
        ? { ...entry, disabled: true, reasonText: localDisabledReason }
        : { ...entry, reasonText: reasonText(entry) },
    ),
  );
  // the stop that stands for Frameleaf Cloud as a whole is no model, so it has no quality word
  const tiers = $derived(
    stopTiers(
      stops.filter((entry) => entry.item.id !== GENERIC_CLOUD_STOP),
      (entry) => localTwinId(entry.item.id),
    ),
  );
  const tierOf = (index: number) => {
    const tier = tiers.at(index);
    return tier ? $t(tierKey(tier)) : '';
  };
  /**
   * FL-2397: where the work can run at home or on Frameleaf Cloud, each gets a slider of its own, named,
   * so a model offered in both places is not read as a duplicate. They are still one choice (one radio
   * group): picking a stop on one slider leaves the other with none.
   */
  const sliders = $derived.by(() => {
    const indexed = stops.map((entry, index) => ({ entry, index }));
    const cloud = indexed.filter(({ entry }) => entry.runsOn === 'cloud');
    const home = indexed.filter(({ entry }) => entry.runsOn !== 'cloud');
    return home.length > 0 && cloud.length > 0
      ? [
          { name: $t('frameleaf_model_route_at_home'), stops: home },
          { name: $t('frameleaf_model_route_cloud'), stops: cloud },
        ]
      : [{ name: '', stops: indexed }];
  });
  const selectedIndex = $derived(stops.findIndex((entry) => entry.item.id === value));
  const selected = $derived(selectedIndex === -1 ? null : stops[selectedIndex]);
  const reasons = $derived([...new Set(stops.filter((entry) => entry.disabled).map((entry) => entry.reasonText))]);
  const bandsPresent = $derived(new Set(stops.map((entry) => entry.band)));

  const unit = (count: number) => $t(workloadUnitKey(workload) as Translations, { values: { count } });

  /** "Your GPU · ~5 min per 100 photos", "Processor · slow · ~33 min per 100 photos", "Cloud · 122B · about $0.013 per 100 photos". */
  const stopLabel = (entry: PositionState) => {
    if (entry.desktop) {
      if (entry.desktop.sleeping) {
        return $t('frameleaf_model_label_desktop_sleeping', {
          values: { name: entry.desktop.computer.name, chip: entry.desktop.computer.chip },
        });
      }
      const { per } = workloadUnits[workload];
      return $t('frameleaf_model_label_desktop_gpu', {
        values: {
          name: entry.desktop.computer.name,
          chip: entry.desktop.computer.chip,
          memory: entry.desktop.computer.totalMemoryGb ?? entry.desktop.computer.vramGb,
          time: formatDuration(entry.seconds === null ? null : entry.seconds * per, $locale),
          unit: unit(per),
        },
      });
    }
    if (entry.band === 'gpu' || entry.band === 'cpu') {
      // FL-2125: every stop of a slider is quoted for the same number of photos, so they can be compared
      // (and a tenth of a second a photo doesn't read as "0 sec"). A Cloud run of a search or faces model
      // has a price by the minute only, which its detail line gives.
      const { per } = workloadUnits[workload];
      return $t(entry.band === 'gpu' ? 'frameleaf_model_label_gpu' : 'frameleaf_model_label_cpu', {
        values: {
          slow: entry.speedClass === 'slow' ? 'yes' : 'no',
          time: formatDuration(entry.seconds === null ? null : entry.seconds * per, $locale),
          unit: unit(per),
        },
      });
    }
    if (entry.twin) {
      return $t('frameleaf_model_label_cloud_twin');
    }
    if (entry.band === 'cloud' && entry.quote) {
      return $t(entry.item.params ? 'frameleaf_model_label_cloud_params' : 'frameleaf_model_label_cloud', {
        values: { params: entry.item.params ?? '', price: formatUsd(entry.quote.usd), unit: unit(entry.quote.per) },
      });
    }
    if (entry.needsProPack) {
      return $t('frameleaf_model_label_needs_pro_pack', {
        values: { name: entry.needsProPack.name },
      });
    }
    return $t('frameleaf_model_label_none');
  };

  const detail = (entry: PositionState) => {
    if (entry.desktop) {
      if (entry.desktop.sleeping) {
        return $t('frameleaf_model_detail_desktop_sleeping', {
          values: {
            name: entry.desktop.computer.name,
            lastSeen: entry.desktop.computer.lastSeenAt
              ? formatDateTime(entry.desktop.computer.lastSeenAt, $locale)
              : $t('frameleaf_workruns_recently'),
          },
        });
      }
      return $t('frameleaf_model_detail_desktop', {
        values: { backend: entry.desktop.computer.backend },
      });
    }
    if (entry.band === 'gpu' || entry.band === 'cpu') {
      return $t(entry.measured ? 'frameleaf_model_detail_measured' : 'frameleaf_model_detail_estimated');
    }
    if (entry.twin) {
      return [
        entry.twin.label,
        entry.twin.priceUsd === null
          ? ''
          : $t('admin.frameleaf_cloud_model_price_minute', {
              values: { rate: formatRatePerMinute(entry.twin.priceUsd) },
            }),
      ]
        .filter(Boolean)
        .map((part) => `${part}.`)
        .join(' ');
    }
    if (entry.band === 'cloud' && entry.item.cloud) {
      return $t('frameleaf_model_detail_cloud', {
        values: { gpu: $t(`frameleaf_gpu_class_${entry.item.cloud.gpuClass}` as Translations) },
      });
    }
    return '';
  };

  /** What a stop says it is for: a Cloud run of a search or faces model has one sentence of its own. */
  const noteOf = (entry: PositionState) =>
    entry.item.id === GENERIC_CLOUD_STOP
      ? $t('frameleaf_enhance_model_cloud_help')
      : entry.twin
        ? $t(`frameleaf_model_note_cloud_twin_${workload}` as Translations)
        : $t(modelNoteKey(entry.item) as Translations);

  /**
   * A choice the page didn't take (it needs Frameleaf Cloud set up first, or a write failed) must not stay
   * ticked: the radios follow `value`, and only a new `value` would re-draw them.
   */
  const choose = async (event: Event, entry: PositionState) => {
    const input = event.currentTarget as HTMLInputElement;
    onChange?.(entry.item.id, entry);
    await tick();
    // The browser unticked the stop that was selected, and Svelte doesn't know: put the whole group back.
    for (const radio of input.closest('fieldset')?.querySelectorAll<HTMLInputElement>('input[type="radio"]') ?? []) {
      radio.checked = radio.value === value;
    }
  };
</script>

<fieldset class="ms" data-workload={workload} {disabled}>
  <legend class="ms-legend">{label}</legend>
  {#if routeToggle && !isMatchedWorkload(workload) && (cloudStops?.length || ladder.some((entry) => entry.item.cloud !== null))}
    {@const preferHome = route === 'local'}
    {@const preferAsk = route === 'both'}
    {@const preferCloud = route === 'cloud'}
    <div class="ms-head-row">
      <div
        class="ms-route-toggle"
        role="group"
        aria-label={$t('frameleaf_model_route_toggle_aria', { values: { name: label } })}
      >
        <button
          type="button"
          class:is-on={preferHome}
          aria-pressed={preferHome}
          onclick={() => routeToggle.onChange('local')}
        >
          <Icon icon={mdiDesktopTowerMonitor} size="13" aria-hidden={true} />
          <span>{$t('frameleaf_model_route_at_home')}</span>
        </button>
        <button
          type="button"
          class:is-on={preferAsk}
          aria-pressed={preferAsk}
          onclick={() => routeToggle.onChange('both')}
        >
          <span>{$t('frameleaf_model_route_ask')}</span>
        </button>
        <button
          type="button"
          class:is-on={preferCloud}
          class:is-cloud={preferCloud}
          aria-pressed={preferCloud}
          onclick={() => routeToggle.onChange('cloud')}
        >
          <Icon icon={mdiCloudOutline} size="13" aria-hidden={true} />
          <span>{$t('frameleaf_model_route_cloud')}</span>
        </button>
      </div>
    </div>
  {/if}
  {#each sliders as slider (slider.name)}
    {#if slider.name}
      <span class="ms-slider-name" aria-hidden="true">{slider.name}</span>
    {/if}
    <div class="ms-track" style:--ms-count={slider.stops.length}>
      {#each slider.stops as { entry, index } (entry.item.id)}
        {@const checked = entry.item.id === value}
        {@const stopIcon = bandIconFor(entry.band, entry.desktop)}
        <label
          class="ms-stop"
          class:is-cpu={entry.band === 'cpu'}
          class:is-gpu={entry.band === 'gpu'}
          class:is-desktop-gpu={!!entry.desktop}
          class:is-sleeping={!!entry.desktop?.sleeping}
          class:is-cloud={entry.band === 'cloud'}
          class:is-none={entry.band === 'none'}
          class:is-placeholder={entry.item.id === GENERIC_CLOUD_STOP}
          class:is-selected={checked}
          class:is-disabled={entry.disabled}
          title={entry.disabled
            ? entry.reasonText
            : `${tiered ? `${tierOf(index)} · ` : ''}${modelName(entry)} · ${stopLabel(entry)}`}
        >
          <input
            type="radio"
            class="sr-only"
            name="{id}-model"
            value={entry.item.id}
            {checked}
            disabled={entry.disabled}
            aria-describedby={entry.disabled ? `${id}-reasons` : undefined}
            onchange={(event) => choose(event, entry)}
          />
          {#if tiered}
            <span class="ms-tier" aria-hidden="true">{tierOf(index)}</span>
          {/if}
          <span class="ms-rail" aria-hidden="true">
            <span class="ms-band"></span>
            <span class="ms-knob"></span>
          </span>
          <!-- FL-1870: a tiered slider (Visual search, Faces) is read by its quality word. The model's own
             name is for whoever looks after the server: it stays in the stop's tooltip and its spoken
             label, and the Frameleaf Cloud stop keeps its name. -->
          <span class="ms-stop-name" aria-hidden="true">
            <Icon icon={stopIcon} size="14" />
            {#if !tiered || entry.item.id === GENERIC_CLOUD_STOP}
              <span>{modelName(entry, true)}</span>
            {/if}
          </span>
          <span class="sr-only">
            {tiered ? `${tierOf(index)}, ` : ''}{modelName(entry)}: {stopLabel(entry)}{entry.disabled
              ? `. ${$t('frameleaf_model_unavailable_prefix')} ${entry.reasonText}`
              : ''}
          </span>
        </label>
      {/each}
    </div>
  {/each}
  <div class="ms-scale" aria-hidden="true">
    <span>{$t(tiered ? 'frameleaf_model_scale_faster' : 'frameleaf_model_scale_lighter')}</span>
    <span>{$t(tiered ? 'frameleaf_model_scale_better_results' : 'frameleaf_model_scale_heavier')}</span>
  </div>
  {#if selected}
    <p
      class="ms-readout"
      class:is-cpu={selected.band === 'cpu'}
      class:is-gpu={selected.band === 'gpu'}
      class:is-cloud={selected.band === 'cloud'}
      class:is-none={selected.band === 'none'}
      class:is-asleep={!!selected.desktop?.sleeping}
      aria-live="polite"
    >
      <Icon icon={bandIconFor(selected.band, selected.desktop)} size="16" aria-hidden={true} />
      <span class="ms-readout-body">
        <span class="ms-readout-head">
          <strong title={tiered ? modelName(selected) : undefined}
            >{tiered ? tierOf(selectedIndex) || modelName(selected) : modelName(selected)}</strong
          >
          {#if selected.item.params}
            <span class="ms-params">{selected.item.params}</span>
          {/if}
          {#if selected.desktop}
            <Pill tone={selected.desktop.sleeping ? 'warn' : 'good'}>
              {selected.desktop.sleeping
                ? $t('frameleaf_model_pill_desktop_asleep', { values: { name: selected.desktop.computer.name } })
                : $t('frameleaf_model_pill_desktop_gpu', { values: { name: selected.desktop.computer.name } })}
            </Pill>
          {/if}
          {#if selected.needsProPack}
            <Pill tone="off">{$t('frameleaf_model_pill_needs_pro_pack')}</Pill>
          {/if}
        </span>
        <span class="ms-readout-line">{stopLabel(selected)}</span>
        <small>
          {noteOf(selected)}
          {detail(selected)}
          {#if selected.item.licenceNote}
            {$t('frameleaf_model_licence', {
              values: { note: $t(modelLicenceNoteKey(selected.item) as Translations) },
            })}
          {/if}
        </small>
      </span>
    </p>
  {:else if customNote}
    <p class="ms-readout" role="status"><span>{customNote}</span></p>
  {:else}
    <p class="ms-readout is-none" role="status">
      <Icon icon={mdiCancel} size="16" aria-hidden={true} />
      <span>{$t('frameleaf_model_nothing')}</span>
    </p>
  {/if}
  {#if !hideLegend}
    {@const desktopInBand = stops.find((entry) => entry.desktop)?.desktop ?? null}
    {@const hasServerGpu = stops.some((entry) => entry.band === 'gpu' && !entry.desktop)}
    <ul class="ms-key" aria-label={$t('frameleaf_model_key_label')}>
      {#if bandsPresent.has('cpu')}
        <li class="is-cpu"><Icon icon={mdiChip} size="14" aria-hidden={true} /> {$t('frameleaf_model_key_cpu')}</li>
      {/if}
      {#if hasServerGpu}
        <li class="is-gpu">
          <Icon icon={mdiExpansionCard} size="14" aria-hidden={true} />
          {gpu?.integrated
            ? $t('frameleaf_model_key_gpu_integrated', { values: { gpu: gpu.name } })
            : gpu
              ? $t('frameleaf_model_key_gpu_named', { values: { gpu: gpu.name, memory: gpu.vramGb } })
              : $t('frameleaf_model_key_gpu')}
        </li>
      {/if}
      {#if desktopInBand}
        <li class="is-gpu">
          <Icon icon={mdiDesktopTowerMonitor} size="14" aria-hidden={true} />
          {$t(desktopInBand.sleeping ? 'frameleaf_model_key_desktop_gpu_asleep' : 'frameleaf_model_key_desktop_gpu', {
            values: {
              name: desktopInBand.computer.name,
              chip: desktopInBand.computer.chip,
              memory: desktopInBand.computer.totalMemoryGb ?? desktopInBand.computer.vramGb,
            },
          })}
        </li>
      {/if}
      {#if bandsPresent.has('cloud')}
        <li class="is-cloud">
          <Icon icon={mdiCloudOutline} size="14" aria-hidden={true} />
          {$t('frameleaf_model_key_cloud')}
        </li>
      {/if}
    </ul>
  {/if}
  {#if reasons.length > 0}
    <ul class="ms-reasons" id="{id}-reasons">
      {#each reasons as reason (reason)}
        <li><Icon icon={mdiInformationOutline} size="14" aria-hidden={true} /> {reason}</li>
      {/each}
    </ul>
  {/if}
</fieldset>
