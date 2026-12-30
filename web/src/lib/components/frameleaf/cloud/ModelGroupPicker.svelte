<script lang="ts">
  /**
   * The model slider for one model group (FL-186, FL-189; prototype WorkloadRouting.jsx
   * `DefaultModelSlider`, ModelSlider.jsx and gpu-models.css). One track, lightest first, banded by
   * where each model runs: white on this server's processor, green on its GPU (from the stored
   * Hardware & GPU check), blue on Frameleaf Cloud. Each stop has an icon and a text label, so colour
   * is never the only signal.
   *
   * The two sides keep their own model, and choosing on one side never changes the other; where a job
   * runs is still decided in Where each job runs:
   *
   * - A local stop writes the model setting of the work (descriptions:
   *   `machineLearning.imageDescription.modelName`) into the settings draft, saved with the settings
   *   bar like every other setting. The ML container downloads the model the first
   *   time a job uses it.
   * - A blue stop is a model from Frameleaf Cloud's catalogue for exactly this group, saved on its
   *   own at once, apart from the workload's route: every cloud job of the group names it whatever the
   *   route points at. With no model chosen, the model the catalogue recommends is used and marked;
   *   where it recommends none, and always for Studio AI, the picker asks for a choice, because those
   *   jobs are refused until one is made.
   *
   * Every stop shows a quality word above its name (`stopTiers`, from its place in the whole list), kept
   * when the names are hidden on a phone. One model in all leaves nothing to choose, so it is a plain row
   * saying where it runs.
   *
   * With Frameleaf Cloud not set up, a blue stop still looks and works like the rest: the choice is
   * saved for when it is, and `onNeedsCloud` hands over to whatever sets it up.
   *
   * Each side is a native radio group, so arrow keys move between its stops. The cloud side stays
   * enabled while a choice is saved, so focus never drops: it shows the latest choice at once, saves
   * it after a short pause, and saves only the latest one when several follow each other.
   */
  import './gpu-models.css';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Pill from '$lib/components/frameleaf/settings/kit/Pill.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import { formatDateTime, formatRatePerMinute, formatUsd } from '$lib/frameleaf/cloud-ml';
  import { cloudModelChoice, takesCatalogDefault } from '$lib/frameleaf/cloud-models';
  import type { RouteMode } from '$lib/frameleaf/gpu-model-catalog';
  import type { LocalBand, LocalReason, LocalSide, LocalStop } from '$lib/frameleaf/local-models';
  import { stopTiers, tierKey } from '$lib/frameleaf/model-tiers';
  import { handleError } from '$lib/utils/handle-error';
  import {
    setCloudMlModelChoice,
    type CloudMlModelChoiceDto,
    type CloudMlModelDto,
    type CloudMlModelGroup,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAlertOutline,
    mdiCancel,
    mdiChip,
    mdiCloudOutline,
    mdiDesktopTowerMonitor,
    mdiExpansionCard,
    mdiInformationOutline,
    mdiStarOutline,
  } from '@mdi/js';
  import { onDestroy, tick } from 'svelte';
  import { locale, type Translations } from 'svelte-i18n';
  import { t } from '$lib/frameleaf/american';

  type Props = {
    group: CloudMlModelGroup;
    /** The legend: "Model for …" in Where each job runs, the name of the work on the Models card. */
    legend: string;
    /** The name of the work, as Where each job runs shows it. */
    name: string;
    /** The catalogue models for exactly this group, lightest first; null when there is no cloud side. */
    models: CloudMlModelDto[] | null;
    /** Why the blue stops cannot be chosen (the work is set to Local only); empty when they can. */
    cloudReason?: string;
    /** The saved model, or null for the catalogue's recommendation. */
    modelId: string | null;
    /** This server's side, where the work has a local model setting. */
    local?: LocalSide | null;
    /** The work has no local model setting: say that its worker brings the model. */
    workerNote?: boolean;
    /** Frameleaf Cloud's list can't be read yet (not linked): one blue stop stands for it. */
    cloudPlaceholder?: boolean;
    /** Frameleaf Cloud can take this work now; while it can't, a blue stop also calls `onNeedsCloud`. */
    cloudSetUp?: boolean;
    /** A blue stop was picked while Frameleaf Cloud isn't set up: open whatever sets it up. */
    onNeedsCloud?: () => void;
    /** Optional At home / Ask each time / Frameleaf Cloud route toggle shown in the slider header. */
    routeToggle?: { route: RouteMode; onChange: (next: 'local' | 'both' | 'cloud') => void } | null;
    onSaved: (choices: CloudMlModelChoiceDto[], message: string) => void;
  };

  let {
    group,
    legend,
    name,
    models,
    cloudReason = '',
    modelId,
    local = null,
    workerNote = false,
    cloudPlaceholder = false,
    cloudSetUp = true,
    onNeedsCloud,
    routeToggle = null,
    onSaved,
  }: Props = $props();

  /** How long the picker waits for the next choice before it saves. */
  const SAVE_DELAY_MS = 300;

  const id = $props.id();
  let saving = $state(false);
  /** The choice made in the picker and not saved yet; null when the picker shows the saved model. */
  let wanted = $state<{ id: string | null } | null>(null);
  let timer: ReturnType<typeof setTimeout> | undefined;

  const cloudModels = $derived(models ?? []);
  const shownModelId = $derived(wanted ? wanted.id : modelId);
  const choice = $derived(cloudModelChoice(cloudModels, group, shownModelId));
  const selectedId = $derived(choice.kind === 'chosen' || choice.kind === 'default' ? choice.model.id : null);
  const recommended = $derived(takesCatalogDefault(group) ? cloudModels.find((model) => model.isDefault) : undefined);
  const cloudDisabled = $derived(cloudReason.length > 0);

  const localStops = $derived(local?.stops ?? []);
  const localSelected = $derived.by(() => {
    const value = local?.value;
    return localStops.find((stop) => stop.model.value === value) ?? null;
  });
  const hasPlaceholder = $derived(cloudPlaceholder && !models);
  /** Both sides are on the track, so each is named: a model offered on both is not a duplicate (FL-2397). */
  const bothSides = $derived(localStops.length > 0 && (cloudModels.length > 0 || (cloudPlaceholder && !models)));
  const stopCount = $derived(localStops.length + cloudModels.length + (hasPlaceholder ? 1 : 0));
  /** The stop that stands for Frameleaf Cloud before it is set up is the only one: there is no choice yet. */
  const onlyPlaceholder = $derived(hasPlaceholder && stopCount === 1);
  const tiers = $derived(
    stopTiers(
      [...localStops.map((stop) => `local:${stop.model.value}`), ...cloudModels.map((model) => model.id)],
      (id) => id,
    ),
  );
  const localTier = (index: number) => $t(tierKey(tiers[index]));
  const cloudTier = (index: number) => $t(tierKey(tiers[localStops.length + index]));
  const localSelectedIndex = $derived(localSelected ? localStops.indexOf(localSelected) : -1);
  const cloudSelectedIndex = $derived(cloudModels.findIndex((model) => model.id === selectedId));

  /** The one model of the group, when there is exactly one. */
  const onlyLocal = $derived(stopCount === 1 ? (localStops[0] ?? null) : null);
  const onlyCloud = $derived(stopCount === 1 && !onlyLocal && !hasPlaceholder ? cloudModels[0] : null);

  const BAND_ICONS: Record<LocalBand, string> = { cpu: mdiChip, gpu: mdiExpansionCard, none: mdiCancel };
  const stopIcon = (stop: LocalStop) =>
    stop.band === 'gpu' && stop.desktop ? mdiDesktopTowerMonitor : BAND_ICONS[stop.band];

  const localLabel = (stop: LocalStop) => {
    if (stop.band === 'gpu' && stop.desktop) {
      if (stop.desktop.sleeping) {
        return $t('frameleaf_model_label_desktop_sleeping', {
          values: { name: stop.desktop.computer.name, chip: stop.desktop.computer.chip },
        });
      }
      return $t('admin.frameleaf_model_local_label_desktop_gpu', {
        values: {
          name: stop.desktop.computer.name,
          chip: stop.desktop.computer.chip,
          gb: stop.model.vramGb,
        },
      });
    }
    switch (stop.band) {
      case 'gpu': {
        return local?.readOnly
          ? $t('frameleaf_model_home_label')
          : $t('admin.frameleaf_model_local_label_gpu', { values: { gb: stop.model.vramGb } });
      }
      case 'cpu': {
        return local?.hardware.known
          ? $t('admin.frameleaf_model_local_label_cpu')
          : $t('admin.frameleaf_model_local_label_unknown', { values: { gb: stop.model.vramGb } });
      }
      case 'none': {
        return $t('frameleaf_model_label_none');
      }
    }
  };

  const reasonText = (stop: LocalStop, reason: LocalReason) => {
    switch (reason.kind) {
      case 'memory': {
        return $t('frameleaf_model_reason_needs_memory', {
          values: { name: stop.model.name, needs: reason.needs, gpu: reason.gpu, has: reason.has },
        });
      }
      case 'memory-no-gpu': {
        return $t('frameleaf_model_reason_needs_memory_no_gpu', {
          values: { name: stop.model.name, needs: reason.needs },
        });
      }
      case 'image': {
        return $t('admin.frameleaf_model_local_reason_image', {
          values: { name: stop.model.name, image: reason.image },
        });
      }
      case 'cloud-only': {
        return $t('admin.frameleaf_model_local_reason_cloud_only');
      }
    }
  };

  /** Why each stop that cannot be chosen is off, once each (the prototype's list under the key). */
  const reasons = $derived.by(() => {
    const texts: string[] = [];
    for (const stop of localStops) {
      if (stop.reason) {
        texts.push(reasonText(stop, stop.reason));
      }
    }
    if (cloudDisabled && cloudModels.length > 0) {
      texts.push(cloudReason);
    }
    return [...new Set(texts)];
  });

  const bandsPresent = $derived(new Set(localStops.map((stop) => stop.band)));

  const price = (model: CloudMlModelDto) => {
    if (model.priceUsd === null) {
      return $t('admin.frameleaf_cloud_model_price_unknown');
    }
    return model.pricingUnit === 'second'
      ? $t('admin.frameleaf_cloud_model_price_minute', { values: { rate: formatRatePerMinute(model.priceUsd) } })
      : $t('admin.frameleaf_cloud_model_price_unit', {
          values: { price: formatUsd(model.priceUsd), unit: model.pricingUnit ?? '' },
        });
  };

  const savedMessage = (next: string | null) => {
    const model = next ? cloudModels.find((entry) => entry.id === next) : undefined;
    return model
      ? $t('admin.frameleaf_cloud_model_saved', { values: { model: model.modelName, name } })
      : $t('admin.frameleaf_cloud_model_saved_default', { values: { name } });
  };

  /** Save the latest choice; one save at a time, and a choice made meanwhile is saved after it. */
  const flush = async () => {
    timer = undefined;
    if (saving || !wanted) {
      return;
    }
    const next = wanted.id;
    if (next === modelId) {
      wanted = null;
      return;
    }
    saving = true;
    try {
      const { choices } = await setCloudMlModelChoice({ group, cloudMlModelChoiceUpdateDto: { modelId: next } });
      onSaved(choices, savedMessage(next));
      if (wanted?.id === next) {
        wanted = null;
      }
    } catch (error) {
      // Only the choice that failed goes back to the saved model; a newer one made meanwhile is kept
      // and gets its own save next, so the latest choice is never lost to an earlier failure.
      if (wanted?.id === next) {
        wanted = null;
      }
      handleError(error, $t('admin.frameleaf_cloud_model_error_save', { values: { name } }));
    } finally {
      saving = false;
    }
    if (wanted) {
      void flush();
    }
  };

  const choose = (next: string | null) => {
    wanted = { id: next };
    clearTimeout(timer);
    timer = setTimeout(() => void flush(), SAVE_DELAY_MS);
    if (next !== null && !cloudSetUp) {
      onNeedsCloud?.();
    }
  };

  const whereKey = (band: LocalBand | 'cloud'): Translations => {
    switch (band) {
      case 'gpu': {
        return 'frameleaf_model_where_gpu';
      }
      case 'cpu': {
        return 'frameleaf_model_where_cpu';
      }
      case 'cloud': {
        return 'frameleaf_model_where_cloud';
      }
      case 'none': {
        return 'frameleaf_model_label_none';
      }
    }
  };

  let fieldset = $state<HTMLFieldSetElement>();

  /** Go back to the recommendation; focus moves to its radio, since the button goes away. */
  const useRecommended = async () => {
    if (!recommended) {
      return;
    }
    const target = recommended.id;
    choose(null);
    await tick();
    const radios =
      fieldset?.querySelectorAll<HTMLInputElement>(`:scope input[name="${CSS.escape(`${id}-cloud`)}"]`) ?? [];
    for (const radio of radios) {
      if (radio.value === target) {
        radio.focus();
        break;
      }
    }
  };

  onDestroy(() => {
    // A choice made just before the picker closes is still saved.
    if (timer === undefined) {
      return;
    }
    clearTimeout(timer);
    void flush();
  });
</script>

{#snippet onlyRow(modelName: string, band: LocalBand | 'cloud', cloudId: string | null)}
  <Row
    label={legend}
    help={$t('frameleaf_model_only_help', { values: { model: modelName, where: $t(whereKey(band)) } })}
  >
    {#if cloudId && selectedId !== cloudId}
      <!-- Studio AI takes no default, and a saved model can be retired: one tap keeps its jobs running. -->
      <Button onclick={() => choose(cloudId)}>{$t('frameleaf_model_only_use')}</Button>
    {:else}
      <Pill tone={band === 'gpu' ? 'good' : 'off'}>{$t(whereKey(band))}</Pill>
    {/if}
  </Row>
{/snippet}

{#if onlyLocal}
  {@render onlyRow(onlyLocal.model.name, onlyLocal.band, null)}
{:else if onlyCloud}
  {@render onlyRow(onlyCloud.modelName, 'cloud', onlyCloud.id)}
{:else}
  <div class="ms-row">
    <fieldset class="ms" data-group={group} aria-busy={saving} bind:this={fieldset}>
      <legend class="ms-legend">{legend}</legend>
      {#if routeToggle && (cloudModels.length > 0 || hasPlaceholder)}
        {@const preferHome = routeToggle.route === 'local'}
        {@const preferAsk = routeToggle.route === 'both'}
        {@const preferCloud = routeToggle.route === 'cloud'}
        <div class="ms-head-row">
          <div
            class="ms-route-toggle"
            role="group"
            aria-label={$t('frameleaf_model_route_toggle_aria', { values: { name } })}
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
      {#if stopCount > 0}
        <!-- FL-1870: with nothing to choose but "set up Frameleaf Cloud", the track is one short stop,
             not a full-width blue bar with a scale under it. -->
        <div class="ms-track is-split" class:is-only-placeholder={onlyPlaceholder}>
          {#if local && localStops.length > 0}
            {@const side = local}
            <div
              class="ms-side"
              role={side.readOnly ? 'group' : 'radiogroup'}
              aria-label={$t('admin.frameleaf_model_local_for', { values: { name } })}
              style:--ms-count={localStops.length}
            >
              {#if bothSides}
                <span class="ms-side-name" aria-hidden="true">{$t('frameleaf_model_route_at_home')}</span>
              {/if}
              {#each localStops as stop, index (stop.model.value)}
                {@const checked = !side.readOnly && stop.model.value === side.value}
                {@const off = !side.readOnly && (side.disabled || stop.reason !== null)}
                <svelte:element
                  this={side.readOnly ? 'span' : 'label'}
                  class="ms-stop"
                  class:is-readonly={side.readOnly}
                  class:is-cpu={stop.band === 'cpu'}
                  class:is-gpu={stop.band === 'gpu'}
                  class:is-desktop-gpu={!!stop.desktop}
                  class:is-sleeping={!!stop.desktop?.sleeping}
                  class:is-none={stop.band === 'none'}
                  class:is-selected={checked}
                  class:is-disabled={off}
                  title={stop.reason
                    ? reasonText(stop, stop.reason)
                    : `${localTier(index)} · ${stop.model.name} · ${localLabel(stop)}`}
                >
                  {#if !side.readOnly}
                    <input
                      type="radio"
                      class="sr-only"
                      name="{id}-local"
                      value={stop.model.value}
                      {checked}
                      disabled={off}
                      aria-describedby={stop.reason ? `${id}-reasons` : undefined}
                      onchange={() => side.onChoose(stop.model.value)}
                    />
                  {/if}
                  <span class="ms-tier" aria-hidden="true">{localTier(index)}</span>
                  <span class="ms-rail" aria-hidden="true">
                    <span class="ms-band"></span>
                    <span class="ms-knob"></span>
                  </span>
                  <span class="ms-stop-name" aria-hidden="true">
                    <Icon icon={stopIcon(stop)} size="14" />
                    <span>{stop.model.short}</span>
                  </span>
                  <span class="sr-only">
                    {localTier(index)}, {stop.model.name}: {localLabel(stop)}{stop.reason
                      ? `. ${$t('frameleaf_model_unavailable_prefix')} ${reasonText(stop, stop.reason)}`
                      : ''}
                  </span>
                </svelte:element>
              {/each}
            </div>
          {/if}
          {#if hasPlaceholder}
            <div
              class="ms-side"
              role="radiogroup"
              aria-label={$t('admin.frameleaf_cloud_model_for', { values: { name } })}
              style:--ms-count={1}
            >
              {#if bothSides}
                <span class="ms-side-name" aria-hidden="true">{$t('frameleaf_model_route_cloud')}</span>
              {/if}
              <label class="ms-stop is-cloud is-placeholder" title={$t('frameleaf_enhance_model_cloud_help')}>
                <input
                  type="radio"
                  class="sr-only"
                  name="{id}-cloud"
                  value="frameleaf-cloud"
                  checked={false}
                  onchange={(event) => {
                    event.currentTarget.checked = false;
                    onNeedsCloud?.();
                  }}
                />
                <span class="ms-band" aria-hidden="true"></span>
                <span class="ms-knob" aria-hidden="true"></span>
                <span class="ms-stop-name" aria-hidden="true">
                  <Icon icon={mdiCloudOutline} size="14" />
                  <span>{$t('frameleaf_enhance_model_cloud')}</span>
                </span>
                <span class="sr-only">
                  {$t('frameleaf_enhance_model_cloud')}: {$t('frameleaf_enhance_model_cloud_help')}
                </span>
              </label>
            </div>
          {:else if cloudModels.length > 0}
            <div
              class="ms-side"
              role="radiogroup"
              aria-label={$t('admin.frameleaf_cloud_model_for', { values: { name } })}
              style:--ms-count={cloudModels.length}
            >
              {#if bothSides}
                <span class="ms-side-name" aria-hidden="true">{$t('frameleaf_model_route_cloud')}</span>
              {/if}
              {#each cloudModels as model, index (model.id)}
                {@const checked = model.id === selectedId}
                <label
                  class="ms-stop is-cloud"
                  class:is-selected={checked}
                  class:is-disabled={cloudDisabled}
                  title={cloudDisabled ? cloudReason : `${cloudTier(index)} · ${model.modelName} · ${price(model)}`}
                >
                  <input
                    type="radio"
                    class="sr-only"
                    name="{id}-cloud"
                    value={model.id}
                    {checked}
                    disabled={cloudDisabled}
                    aria-describedby={cloudDisabled ? `${id}-reasons` : undefined}
                    onchange={() => choose(model.id)}
                  />
                  <span class="ms-tier" aria-hidden="true">{cloudTier(index)}</span>
                  <span class="ms-rail" aria-hidden="true">
                    <span class="ms-band"></span>
                    <span class="ms-knob"></span>
                  </span>
                  <span class="ms-stop-name" aria-hidden="true">
                    <Icon icon={model.id === recommended?.id ? mdiStarOutline : mdiCloudOutline} size="14" />
                    <span>{model.modelName}</span>
                  </span>
                  <span class="sr-only">
                    {cloudTier(index)}, {model.modelName}: {price(model)}{model.id === recommended?.id
                      ? `. ${$t('admin.frameleaf_cloud_model_recommended')}`
                      : ''}
                  </span>
                </label>
              {/each}
            </div>
          {/if}
        </div>
        {#if !onlyPlaceholder}
          <div class="ms-scale" aria-hidden="true">
            <span>{$t('frameleaf_model_scale_faster')}</span>
            <span>{$t('frameleaf_model_scale_better_results')}</span>
          </div>
        {/if}
      {/if}

      {#if local?.readOnly}
        <p class="ms-note">{$t('frameleaf_model_home_note')}</p>
      {:else if local}
        {#if localSelected}
          <p
            class="ms-readout"
            class:is-cpu={localSelected.band === 'cpu'}
            class:is-gpu={localSelected.band === 'gpu'}
            class:is-none={localSelected.band === 'none'}
            class:is-asleep={!!localSelected.desktop?.sleeping}
            aria-live="polite"
          >
            <Icon icon={stopIcon(localSelected)} size="16" aria-hidden={true} />
            <span class="ms-readout-body">
              <span class="ms-readout-head">
                <span>
                  {$t('admin.frameleaf_model_local_side')} ·
                  <strong>{localTier(localSelectedIndex)} · {localSelected.model.name}</strong>
                </span>
                {#if localSelected.desktop}
                  <Pill tone={localSelected.desktop.sleeping ? 'warn' : 'good'}>
                    {localSelected.desktop.sleeping
                      ? $t('frameleaf_model_pill_desktop_asleep', {
                          values: { name: localSelected.desktop.computer.name },
                        })
                      : $t('frameleaf_model_pill_desktop_gpu', {
                          values: { name: localSelected.desktop.computer.name },
                        })}
                  </Pill>
                {/if}
              </span>
              <span class="ms-readout-line">{localLabel(localSelected)}</span>
              <small>
                {$t(localSelected.model.noteKey as Translations)}
                {#if localSelected.desktop?.sleeping}
                  {$t('frameleaf_model_detail_desktop_sleeping', {
                    values: {
                      name: localSelected.desktop.computer.name,
                      lastSeen: localSelected.desktop.computer.lastSeenAt
                        ? formatDateTime(localSelected.desktop.computer.lastSeenAt, $locale)
                        : $t('frameleaf_workruns_recently'),
                    },
                  })}
                {:else if localSelected.desktop}
                  {$t('frameleaf_model_detail_desktop', {
                    values: { backend: localSelected.desktop.computer.backend },
                  })}
                {/if}
                {#if localSelected.reason && localSelected.reason.kind !== 'cloud-only'}
                  {reasonText(localSelected, localSelected.reason)}
                  {$t('admin.frameleaf_model_local_misfit')}
                {/if}
                {#if local.value !== local.saved}
                  {$t('admin.frameleaf_model_local_unsaved', { values: { model: localSelected.model.name } })}
                {/if}
              </small>
            </span>
          </p>
        {:else}
          <p class="ms-readout is-none" role="status">
            <Icon icon={mdiChip} size="16" aria-hidden={true} />
            <span>{$t('admin.frameleaf_model_local_custom', { values: { model: local.value } })}</span>
          </p>
        {/if}
        <p class="ms-note">{$t('admin.frameleaf_model_local_download')}</p>
        {#if !local.hardware.known}
          <p class="ms-note">{$t('admin.frameleaf_model_local_unchecked')}</p>
        {/if}
      {:else if workerNote}
        <p class="ms-note">{$t('admin.frameleaf_model_local_worker')}</p>
      {/if}

      {#if models}
        {#if models.length === 0}
          <p class="ms-readout is-none" role="status">
            <Icon icon={mdiAlertOutline} size="16" aria-hidden={true} />
            <span>{$t('admin.frameleaf_cloud_model_empty')}</span>
          </p>
        {:else if choice.kind === 'chosen' || choice.kind === 'default'}
          <p class="ms-readout is-cloud" aria-live="polite">
            <Icon icon={mdiCloudOutline} size="16" aria-hidden={true} />
            <span>
              <strong>{cloudTier(cloudSelectedIndex)} · {choice.model.modelName}</strong> · {price(choice.model)}
              <small>
                {choice.model.name}. {choice.model.description}.
                {#if choice.model.id === recommended?.id}
                  {$t('admin.frameleaf_cloud_model_recommended_note')}
                {/if}
                {#if choice.kind === 'default'}
                  {$t('admin.frameleaf_cloud_model_using_default')}
                {/if}
              </small>
            </span>
          </p>
        {:else}
          <p class="ms-readout is-none" role="status">
            <Icon icon={mdiAlertOutline} size="16" aria-hidden={true} />
            <span>
              {#if choice.kind === 'missing'}
                {$t('admin.frameleaf_cloud_model_missing', { values: { model: choice.id } })}
              {:else if takesCatalogDefault(group)}
                {$t('admin.frameleaf_cloud_model_none')}
              {:else}
                {$t('admin.frameleaf_cloud_model_none_studio')}
              {/if}
            </span>
          </p>
        {/if}
        {#if recommended && !cloudDisabled && shownModelId !== null && shownModelId !== recommended.id}
          <button type="button" class="fc-link" onclick={useRecommended}>
            {$t('admin.frameleaf_cloud_model_use_recommended', { values: { model: recommended.modelName } })}
          </button>
        {/if}
      {/if}

      {#if stopCount > 0}
        {@const desktopInBand = localStops.find((entry) => entry.desktop)?.desktop ?? null}
        {@const hasServerGpu = localStops.some((entry) => entry.band === 'gpu' && !entry.desktop)}
        <ul class="ms-key" aria-label={$t('frameleaf_model_key_label')}>
          {#if bandsPresent.has('cpu')}
            <li class="is-cpu">
              <Icon icon={mdiChip} size="14" aria-hidden={true} />
              {$t('frameleaf_model_key_cpu')}
            </li>
          {/if}
          {#if hasServerGpu}
            <li class="is-gpu">
              <Icon icon={mdiExpansionCard} size="14" aria-hidden={true} />
              {local?.hardware.gpu
                ? $t('frameleaf_model_key_gpu_named', {
                    values: { gpu: local.hardware.gpu.name, memory: local.hardware.gpu.vramGb },
                  })
                : $t('frameleaf_model_key_gpu')}
            </li>
          {/if}
          {#if desktopInBand}
            <li class="is-gpu">
              <Icon icon={mdiDesktopTowerMonitor} size="14" aria-hidden={true} />
              {$t(
                desktopInBand.sleeping ? 'frameleaf_model_key_desktop_gpu_asleep' : 'frameleaf_model_key_desktop_gpu',
                {
                  values: {
                    name: desktopInBand.computer.name,
                    chip: desktopInBand.computer.chip,
                    memory: desktopInBand.computer.totalMemoryGb ?? desktopInBand.computer.vramGb,
                  },
                },
              )}
            </li>
          {/if}
          {#if cloudModels.length > 0}
            <li class="is-cloud">
              <Icon icon={mdiCloudOutline} size="14" aria-hidden={true} />
              {$t('frameleaf_model_key_cloud')}
            </li>
          {/if}
          {#if recommended}
            <li>
              <Icon icon={mdiStarOutline} size="14" aria-hidden={true} />
              {$t('admin.frameleaf_cloud_model_recommended')}
            </li>
          {/if}
        </ul>
      {/if}
      {#if reasons.length > 0}
        <ul class="ms-reasons" id="{id}-reasons">
          {#each reasons as reason (reason)}
            <li>
              <Icon icon={mdiInformationOutline} size="14" aria-hidden={true} />
              {reason}
            </li>
          {/each}
        </ul>
      {/if}
    </fieldset>
  </div>
{/if}
