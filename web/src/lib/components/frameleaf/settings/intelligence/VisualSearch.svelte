<script lang="ts">
  /**
   * Search & intelligence › Visual search (FL-366, after the approved prototype
   * `settings-v2/care/search.jsx` `VisualSearch`): finding photos by describing them. "Search
   * quality" is the model slider over the published search models (`machineLearning.clip.modelName`);
   * a model saved outside them selects no stop and stays until one replaces it, and the name itself
   * is under Advanced. "Ask
   * about your photos" is `localFeatures.askSearch`; the Library Assistant (FL-885) is
   * `localFeatures.assistant`.
   *
   * What the app does today is said, not what the prototype hoped for: a new search model empties
   * the old search results when it is saved, and the photos are read again only when that work is
   * started again. FL-521: changing the model says how long reading every photo again takes (at the
   * recent rate) and offers "Save and start tonight / now". Left for later: the try-out on a few photos
   * first.
   *
   * FL-1597: Best Photos learns which photos people find appealing only with a published search model
   * (each ships a learned head, `server/resources/aesthetic-heads`); an own model gets a note that it
   * keeps the basic quality check. When an update brings a learned score for the chosen model, the
   * photos scored before it are offered "Recalculate tonight / now".
   *
   * FL-1002: "Birds and wildlife" names the bird or animal in a photo from its search reading
   * (`machineLearning.clip.wildlife`), off until it is turned on, with how far the naming has got.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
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
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import Explain from '$lib/components/frameleaf/settings/intelligence/Explain.svelte';
  import MasterOff from '$lib/components/frameleaf/settings/intelligence/MasterOff.svelte';
  import {
    choiceOf,
    FEATURE_WORK,
    SEARCH_QUALITY,
    workWaiting,
  } from '$lib/components/frameleaf/settings/intelligence/presets';
  import ServerModelSlider from '$lib/components/frameleaf/settings/intelligence/ServerModelSlider.svelte';
  import { desktopFleetFromHardware } from '$lib/frameleaf/cloud-ml';
  import { matchedLadders } from '$lib/frameleaf/gpu-model-catalog';
  import { getCloudManager } from '$lib/managers/get-cloud-manager.svelte';
  import { aboutTime, rereadSeconds, saveAndRedo } from '$lib/frameleaf/library-progress';
  import { handleError } from '$lib/utils/handle-error';
  import {
    getHardwareCheck,
    getLibraryProgress,
    getMultilingualSearchStatus,
    getWildlifeStatus,
    LibraryProgressFeature,
    LibraryRedoQueue,
    LibraryRedoWhen,
    redoBestPhotos,
    WildlifeScope,
    type HardwareCheckResponseDto,
    type LibraryProgressResponseDto,
    type MultilingualSearchStatusResponseDto,
    type WildlifeStatusDto,
  } from '@frameleaf/sdk';
  import { requireSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { queueManager } from '$lib/managers/queue-manager.svelte';
  import { mdiCheckCircleOutline, mdiImageSearchOutline, mdiStarOutline, mdiStarShootingOutline } from '@mdi/js';
  import { Icon } from '@frameleaf/ui';
  import { onMount } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  onMount(() => queueManager.listen());

  const disabled = $derived(featureFlagsManager.value.configFile);
  const settingsDraft = requireSystemConfigDraft();
  const ml = $derived(settingsDraft.draft.machineLearning);
  const saved = $derived(settingsDraft.baseline.machineLearning);
  const askSearch = $derived(settingsDraft.draft.localFeatures?.askSearch);
  const assistant = $derived(settingsDraft.draft.localFeatures?.assistant);

  const on = $derived(ml.enabled && ml.clip.enabled);
  const waiting = $derived(workWaiting(queueManager.queues, FEATURE_WORK['smart-search']));
  const isPublished = (name: string) =>
    matchedLadders.search.some((item) => item.id === name) || !!choiceOf(SEARCH_QUALITY, { modelName: name });
  const custom = $derived(!isPublished(ml.clip.modelName));
  const modelChanged = $derived(ml.clip.modelName !== saved.clip.modelName);

  let hardware = $state<HardwareCheckResponseDto | null>(null);
  const desktopFleet = $derived(desktopFleetFromHardware(hardware));
  const sleepingDesktop = $derived(desktopFleet.find((item) => item.sleeping) ?? null);

  // The box under Advanced holds only a model of the person's own; emptying it goes back to a published one.
  const ownModel = $derived(custom ? ml.clip.modelName : '');
  const setOwnModel = (value: string) => {
    settingsDraft.draft.machineLearning.clip.modelName =
      value.trim() || (isPublished(saved.clip.modelName) ? saved.clip.modelName : SEARCH_QUALITY[1].values.modelName);
  };

  // FL-521: how long reading again takes, at the recent rate, and starting it from the save.
  let progress = $state<LibraryProgressResponseDto>();
  let said = $state('');
  onMount(() => {
    void (async () => {
      try {
        hardware = await getHardwareCheck();
      } catch {
        // optional desktop fleet telemetry
      }
    })();
    void (async () => {
      try {
        progress = await getLibraryProgress();
      } catch {
        // without a rate the notice says what happens, without how long
      }
    })();
  });
  const about = (seconds: number) => {
    const time = aboutTime(seconds);
    return $t(time.key, { values: time.values });
  };
  const failedSave = () => $t('frameleaf_intel_redo_failed');

  // FL-1597: "Not now" is kept in this browser for the chosen model, until sign-out (FL-1771).
  const laterKey = $derived(`frameleaf-best-photos-later:${saved.clip.modelName}`);
  let later = $state(false);
  $effect(() => {
    try {
      later = localStorage.getItem(laterKey) === '1';
    } catch {
      later = false;
    }
  });
  const recalculate = $derived(
    on && !modelChanged && !later && !progress?.bestPhotos.tonight && (progress?.bestPhotos.outdated ?? 0) > 0,
  );
  const notNow = () => {
    later = true;
    try {
      localStorage.setItem(laterKey, '1');
    } catch {
      // asked again next time
    }
  };
  let recalculating = $state(false);
  const recalculateBestPhotos = async (when: LibraryRedoWhen) => {
    recalculating = true;
    try {
      await redoBestPhotos({ libraryBestPhotosRedoDto: { when } });
      progress &&= { ...progress, bestPhotos: { outdated: 0, tonight: when === LibraryRedoWhen.Tonight } };
      said =
        when === LibraryRedoWhen.Now
          ? $t('frameleaf_intel_best_photos_said_now')
          : $t('frameleaf_intel_best_photos_said_tonight');
    } catch (error) {
      handleError(error, failedSave());
    } finally {
      recalculating = false;
    }
  };

  const searchProgress = $derived(progress?.features.find((item) => item.feature === LibraryProgressFeature.Search));
  const rereadTime = $derived(rereadSeconds(searchProgress));
  const rereadTitle = $derived(
    searchProgress && rereadTime
      ? $t('frameleaf_intel_search_reread_estimate', {
          values: { count: searchProgress.total, time: about(rereadTime) },
        })
      : $t('frameleaf_intel_search_reread_title'),
  );
  const saveAndRead = async (when: LibraryRedoWhen) => {
    try {
      if (await saveAndRedo(settingsDraft, ['machineLearning'], LibraryRedoQueue.SmartSearch, when)) {
        said =
          when === LibraryRedoWhen.Now ? $t('frameleaf_intel_redo_said_now') : $t('frameleaf_intel_redo_said_tonight');
      }
    } catch (error) {
      handleError(error, failedSave());
    }
  };

  // FL-1002: Birds and wildlife. What the server has named so far, for the setting as it was saved.
  const wildlife = $derived(ml.clip.wildlife);
  const wildlifeSaved = $derived(saved.clip.wildlife);
  let wildlifeStatus = $state<WildlifeStatusDto>();
  let wildlifeRequest = 0;
  let lastWildlifeSetting: string | undefined;
  const readWildlifeStatus = async () => {
    const request = ++wildlifeRequest;
    try {
      const next = (await getWildlifeStatus()) ?? undefined;
      if (request === wildlifeRequest) {
        wildlifeStatus = next;
      }
    } catch {
      // without it the section says only what the switch does
    }
  };
  // Read again once a change to the setting is saved, and every 15 seconds while the saved setting is on
  // (a pass may start later, or stop and be started again).
  $effect(() => {
    const setting = `${wildlifeSaved?.enabled ?? ''}:${wildlifeSaved?.scope ?? ''}`;
    if (lastWildlifeSetting !== undefined && lastWildlifeSetting !== setting) {
      wildlifeStatus = undefined;
    }
    lastWildlifeSetting = setting;
    void readWildlifeStatus();
  });
  $effect(() => {
    if (!wildlifeSaved?.enabled) {
      return;
    }
    const timer = setInterval(() => void readWildlifeStatus(), 15_000);
    return () => clearInterval(timer);
  });
  const wildlifeUnsaved = $derived(
    !!wildlife &&
      !!wildlifeSaved &&
      (wildlife.enabled !== wildlifeSaved.enabled || wildlife.scope !== wildlifeSaved.scope),
  );
  const wildlifeLine = $derived.by(() => {
    // A switch that has not been saved yet says nothing about what the server is doing.
    if (wildlifeUnsaved) {
      return;
    }
    if (!wildlife?.enabled) {
      return { kind: 'off' as const, text: $t('wildlife_settings_off') };
    }
    if (!wildlifeStatus?.enabled) {
      return;
    }
    const { checked, total, named, kinds, running } = wildlifeStatus;
    const values = { checked, total, named, kinds };
    if (running) {
      return { kind: 'working' as const, text: $t('wildlife_settings_working', { values }) };
    }
    if (named === 0) {
      // "Nothing found" is said only of a pass that really finished: a stopped one is not complete.
      if (total === 0 || checked < total) {
        return;
      }
      return { kind: 'on' as const, text: $t('wildlife_settings_none', { values }) };
    }
    return { kind: 'on' as const, text: $t('wildlife_settings_on', { values }) };
  });
  const wildlifeFraction = $derived(
    wildlifeStatus && wildlifeStatus.total > 0 ? Math.min(1, wildlifeStatus.checked / wildlifeStatus.total) : 0,
  );

  // FL-1052: Search in any language (EmbeddingGemma over descriptions, OCR text, and video transcripts).
  const multilingual = $derived(ml.clip.multilingualText);
  const multilingualSaved = $derived(saved.clip.multilingualText);
  let multilingualStatus = $state<MultilingualSearchStatusResponseDto>();
  let multilingualRequest = 0;
  let lastMultilingualSetting: string | undefined;
  const readMultilingualStatus = async () => {
    const request = ++multilingualRequest;
    try {
      const next = (await getMultilingualSearchStatus()) ?? undefined;
      if (request === multilingualRequest) {
        multilingualStatus = next;
      }
    } catch {
      // without it the section says only what the switch does
    }
  };
  $effect(() => {
    const setting = `${multilingualSaved?.enabled ?? ''}:${multilingualSaved?.modelName ?? ''}`;
    if (lastMultilingualSetting !== undefined && lastMultilingualSetting !== setting) {
      multilingualStatus = undefined;
    }
    lastMultilingualSetting = setting;
    void readMultilingualStatus();
  });
  $effect(() => {
    if (!multilingualSaved?.enabled) {
      return;
    }
    const timer = setInterval(() => void readMultilingualStatus(), 15_000);
    return () => clearInterval(timer);
  });
  const multilingualUnsaved = $derived(
    !!multilingual && !!multilingualSaved && multilingual.enabled !== multilingualSaved.enabled,
  );
  const multilingualLine = $derived.by(() => {
    if (multilingualUnsaved) {
      return;
    }
    if (!multilingual?.enabled) {
      return { kind: 'off' as const, text: $t('multilingual_search_off') };
    }
    if (!multilingualStatus?.enabled) {
      return;
    }
    const { indexed, total, running, waitingForQuietHours } = multilingualStatus;
    const values = { indexed, total };
    if (waitingForQuietHours) {
      return { kind: 'quiet' as const, text: $t('multilingual_search_quiet_hours', { values }) };
    }
    if (running) {
      return { kind: 'working' as const, text: $t('multilingual_search_working', { values }) };
    }
    if (total === 0) {
      return { kind: 'on' as const, text: $t('multilingual_search_ready_empty') };
    }
    return { kind: 'on' as const, text: $t('multilingual_search_ready', { values }) };
  });
  const multilingualFraction = $derived(
    multilingualStatus && multilingualStatus.total > 0
      ? Math.min(1, multilingualStatus.indexed / multilingualStatus.total)
      : 0,
  );

  const hero = $derived.by(() => {
    if (!on) {
      return {
        tone: 'quiet' as const,
        title: $t('frameleaf_intel_search_off'),
        body: $t('frameleaf_intel_search_off_body'),
      };
    }
    return {
      tone: 'good' as const,
      title: $t('frameleaf_intel_search_on'),
      body:
        waiting > 0
          ? $t('frameleaf_intel_search_reading_body', { values: { count: waiting } })
          : $t('frameleaf_intel_search_on_body'),
    };
  });
</script>

<KitPage>
  <Said message={said} onDismiss={() => (said = '')} />
  <Hero
    tone={hero.tone}
    icon={mdiImageSearchOutline}
    title={hero.title}
    body={hero.body}
    label={$t('frameleaf_intel_search_status')}
  />

  {#if recalculate}
    <Notice icon={mdiStarShootingOutline} title={$t('frameleaf_intel_best_photos_better')}>
      {$t('frameleaf_intel_best_photos_better_body')}
      {#snippet action()}
        <Button
          variant="primary"
          disabled={disabled || recalculating}
          onclick={() => recalculateBestPhotos(LibraryRedoWhen.Tonight)}
        >
          {$t('frameleaf_intel_best_photos_tonight')}
        </Button>
        <Button disabled={disabled || recalculating} onclick={() => recalculateBestPhotos(LibraryRedoWhen.Now)}>
          {$t('frameleaf_intel_best_photos_now')}
        </Button>
        <Button disabled={recalculating} onclick={notNow}>{$t('frameleaf_intel_best_photos_later')}</Button>
      {/snippet}
    </Notice>
  {/if}

  {#if !ml.enabled}
    <MasterOff />
  {/if}

  <Section title={$t('frameleaf_intel_search_section')}>
    <Row label={$t('frameleaf_intel_search_describe')} help={$t('frameleaf_intel_search_describe_help')}>
      <Switch
        label={$t('frameleaf_intel_search_describe')}
        checked={ml.clip.enabled}
        held={disabled}
        onChange={(value) => (settingsDraft.draft.machineLearning.clip.enabled = value)}
      />
    </Row>
    {#if ml.clip.enabled}
      <ServerModelSlider
        workload="search"
        value={ml.clip.modelName}
        saved={saved.clip.modelName}
        label={$t('frameleaf_intel_search_quality')}
        {disabled}
        customNote={custom ? $t('frameleaf_intel_own_model_note', { values: { model: ml.clip.modelName } }) : undefined}
        onChange={(model) => (settingsDraft.draft.machineLearning.clip.modelName = model)}
        onNeedsCloud={(setup) => getCloudManager.open('processing', setup)}
      />
      {#if modelChanged}
        <Reread
          title={rereadTitle}
          body={$t('frameleaf_intel_search_reread_body')}
          {disabled}
          choices={[
            { label: $t('frameleaf_intel_save_tonight'), run: () => saveAndRead(LibraryRedoWhen.Tonight) },
            { label: $t('frameleaf_intel_save_now'), run: () => saveAndRead(LibraryRedoWhen.Now) },
          ]}
          onUndo={() => {
            settingsDraft.draft.machineLearning.clip.modelName = saved.clip.modelName;
          }}
        />
      {:else}
        <Notice tone="warn" title={$t('frameleaf_intel_search_model_warning')}>
          {$t('frameleaf_intel_search_model_warning_body')}
        </Notice>
      {/if}
      {#if on && custom}
        <Notice icon={mdiStarOutline} title={$t('frameleaf_intel_best_photos_basic')}>
          {$t('frameleaf_intel_best_photos_basic_body')}
        </Notice>
      {/if}
      {#if on && sleepingDesktop}
        <Notice
          tone="info"
          title={$t('frameleaf_intel_search_asleep_title', { values: { name: sleepingDesktop.name } })}
        >
          {$t('frameleaf_intel_search_asleep_body', { values: { name: sleepingDesktop.name } })}
        </Notice>
      {/if}
    {/if}
    <Advanced summary={$t('frameleaf_intel_search_advanced')}>
      <Explain>{$t('frameleaf_intel_search_model_explain')}</Explain>
      <Row label={$t('frameleaf_intel_search_model')} help={$t('frameleaf_intel_search_model_help')}>
        <Field
          label={$t('frameleaf_intel_search_model')}
          wide
          value={ownModel}
          disabled={disabled || !ml.clip.enabled}
          onChange={setOwnModel}
        />
      </Row>
    </Advanced>
  </Section>

  {#if multilingual && ml.clip.enabled}
    <Section title={$t('multilingual_search_section')} description={$t('multilingual_search_section_note')}>
      <Row label={$t('multilingual_search_switch')} help={$t('multilingual_search_switch_help')}>
        <Switch
          label={$t('multilingual_search_switch')}
          checked={multilingual.enabled}
          held={disabled}
          onChange={(value) => {
            if (settingsDraft.draft.machineLearning.clip.multilingualText) {
              settingsDraft.draft.machineLearning.clip.multilingualText.enabled = value;
            }
          }}
        />
      </Row>
      {#if multilingualLine?.kind === 'working'}
        <div class="wildlife-status" role="status">
          <strong>{$t('multilingual_search_working_title')}</strong>
          <div
            class="wildlife-bar"
            role="progressbar"
            aria-label={$t('multilingual_search_progress_label')}
            aria-valuemin={0}
            aria-valuemax={multilingualStatus?.total ?? 0}
            aria-valuenow={multilingualStatus?.indexed ?? 0}
          >
            <span style="width: {Math.round(multilingualFraction * 100)}%"></span>
          </div>
          <span>{multilingualLine.text}</span>
        </div>
      {:else if multilingualLine}
        <p class="wildlife-status is-line" role="status">
          {#if multilingualLine.kind === 'on'}<Icon icon={mdiCheckCircleOutline} size="16" aria-hidden />{/if}
          <span>{multilingualLine.text}</span>
        </p>
      {/if}
    </Section>
  {/if}

  {#if wildlife && ml.clip.enabled}
    <Section title={$t('wildlife_settings_section')} description={$t('wildlife_settings_section_note')}>
      <Row label={$t('wildlife_settings_switch')} help={$t('wildlife_settings_switch_help')}>
        <Switch
          label={$t('wildlife_settings_switch')}
          checked={wildlife.enabled}
          held={disabled}
          onChange={(value) => {
            if (settingsDraft.draft.machineLearning.clip.wildlife) {
              settingsDraft.draft.machineLearning.clip.wildlife.enabled = value;
            }
          }}
        />
      </Row>
      {#if wildlife.enabled}
        <Row label={$t('wildlife_settings_scope')} help={$t('wildlife_settings_scope_help')}>
          <SegmentedControl
            label={$t('wildlife_settings_scope')}
            value={wildlife.scope}
            {disabled}
            options={[
              { value: WildlifeScope.All, label: $t('wildlife_settings_scope_all') },
              { value: WildlifeScope.Birds, label: $t('wildlife_settings_scope_birds') },
            ]}
            onChange={(value) => {
              if (settingsDraft.draft.machineLearning.clip.wildlife) {
                settingsDraft.draft.machineLearning.clip.wildlife.scope = value as WildlifeScope;
              }
            }}
          />
        </Row>
      {/if}
      {#if wildlifeLine?.kind === 'working'}
        <div class="wildlife-status" role="status">
          <strong>{$t('wildlife_settings_working_title')}</strong>
          <div
            class="wildlife-bar"
            role="progressbar"
            aria-label={$t('wildlife_settings_checked_label')}
            aria-valuemin={0}
            aria-valuemax={wildlifeStatus?.total ?? 0}
            aria-valuenow={wildlifeStatus?.checked ?? 0}
          >
            <span style="width: {Math.round(wildlifeFraction * 100)}%"></span>
          </div>
          <span>{wildlifeLine.text}</span>
        </div>
      {:else if wildlifeLine}
        <p class="wildlife-status is-line" role="status">
          {#if wildlifeLine.kind === 'on'}<Icon icon={mdiCheckCircleOutline} size="16" aria-hidden />{/if}
          <span>{wildlifeLine.text}</span>
        </p>
      {/if}
    </Section>
  {/if}

  {#if askSearch && ml.clip.enabled}
    <Section title={$t('frameleaf_intel_ask_section')}>
      <Row label={$t('frameleaf_intel_ask')} help={$t('frameleaf_intel_ask_help')}>
        <Switch
          label={$t('frameleaf_intel_ask')}
          checked={askSearch.enabled}
          held={disabled}
          onChange={(value) => (askSearch.enabled = value)}
        />
      </Row>
      <Advanced summary={$t('frameleaf_intel_ask_advanced')}>
        <Row label={$t('frameleaf_intel_ask_most')} help={$t('frameleaf_intel_ask_most_help')}>
          <Amount
            label={$t('frameleaf_intel_ask_most')}
            unit={$t('frameleaf_intel_unit_photos')}
            min={1}
            max={1000}
            value={askSearch.maxResults}
            disabled={disabled || !askSearch.enabled}
            onChange={(value) => (askSearch.maxResults = value)}
          />
        </Row>
      </Advanced>
    </Section>
  {/if}

  {#if assistant}
    <Section title={$t('frameleaf_assistant_name')}>
      <Row
        label={$t('frameleaf_intel_assistant', { values: { name: $t('frameleaf_assistant_name') } })}
        help={$t('frameleaf_intel_assistant_help')}
      >
        <Switch
          label={$t('frameleaf_intel_assistant', { values: { name: $t('frameleaf_assistant_name') } })}
          checked={assistant.enabled}
          held={disabled}
          onChange={(value) => (assistant.enabled = value)}
        />
      </Row>
      <Row label={$t('frameleaf_intel_assistant_planner')} help={$t('frameleaf_intel_assistant_planner_help')}>
        <Switch
          label={$t('frameleaf_intel_assistant_planner')}
          checked={assistant.planner}
          held={disabled || !assistant.enabled}
          onChange={(value) => (assistant.planner = value)}
        />
      </Row>
      <Advanced summary={$t('frameleaf_intel_assistant_advanced')}>
        <Row label={$t('frameleaf_intel_ask_most')} help={$t('frameleaf_intel_assistant_most_help')}>
          <Amount
            label={$t('frameleaf_intel_ask_most')}
            unit={$t('frameleaf_intel_unit_photos')}
            min={1}
            max={500}
            value={assistant.maxResults}
            disabled={disabled || !assistant.enabled}
            onChange={(value) => (assistant.maxResults = value)}
          />
        </Row>
      </Advanced>
    </Section>
  {/if}
</KitPage>

<style>
  /* Tidy's species review (`.tdy-setting-status`): one quiet line under the setting, with a bar while it works. */
  .wildlife-status {
    display: grid;
    gap: var(--fl-space-2);
    margin: 0;
    padding: var(--fl-space-4) 0 var(--fl-space-5);
    border-top: 1px solid var(--fl-border);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  .wildlife-status strong {
    color: var(--fl-text);
    font-weight: 600;
  }
  .wildlife-status.is-line {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
  }
  .wildlife-status.is-line :global(svg) {
    flex: none;
    color: var(--fl-accent);
  }
  .wildlife-bar {
    height: 6px;
    overflow: hidden;
    border-radius: var(--fl-radius-pill);
    background: var(--fl-raised);
  }
  .wildlife-bar span {
    display: block;
    height: 100%;
    border-radius: inherit;
    background: var(--fl-accent);
  }
</style>
