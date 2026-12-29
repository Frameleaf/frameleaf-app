<script lang="ts">
  /**
   * Search & intelligence › Faces & identity (FL-366, after the approved prototype
   * `settings-v2/care/search.jsx` `Faces`). "How carefully to group" writes the three numbers the
   * server keeps (`machineLearning.facialRecognition` maxDistance, minScore and minFaces); numbers
   * that match none of the choices are "Custom". "Use people tags saved by other apps" is
   * `metadata.faces.import`, moved here from the one-switch Photo details page. The face model and
   * the numbers, each with its range, are under Advanced.
   *
   * "Your corrections always win" is what the server does: a face its owner corrected keeps that
   * correction when faces are grouped again (FL-38/FL-57). Left for later: "Tell my pets apart"
   * (no server setting yet), the named-people counts in the answer and a time estimate for
   * regrouping, which the server does not give.
   */
  import { page } from '$app/state';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import Advanced from '$lib/components/frameleaf/settings/kit/Advanced.svelte';
  import Amount from '$lib/components/frameleaf/settings/kit/Amount.svelte';
  import Hero from '$lib/components/frameleaf/settings/kit/Hero.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Select from '$lib/components/frameleaf/settings/kit/Select.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import Explain from '$lib/components/frameleaf/settings/intelligence/Explain.svelte';
  import FaceFolderExclusions from '$lib/components/frameleaf/settings/intelligence/FaceFolderExclusions.svelte';
  import Figure from '$lib/components/frameleaf/settings/intelligence/Figure.svelte';
  import MasterOff from '$lib/components/frameleaf/settings/intelligence/MasterOff.svelte';
  import ServerModelSlider from '$lib/components/frameleaf/settings/intelligence/ServerModelSlider.svelte';
  import { getCloudManager } from '$lib/managers/get-cloud-manager.svelte';
  import {
    applyChoice,
    choiceOf,
    FACE_GROUPING,
    FEATURE_WORK,
    workWaiting,
    type FaceGrouping,
  } from '$lib/components/frameleaf/settings/intelligence/presets';
  import { requireSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import Reread from '$lib/components/frameleaf/settings/kit/Reread.svelte';
  import Said from '$lib/components/frameleaf/settings/kit/Said.svelte';
  import { aboutTime, rereadSeconds, saveAndRedo } from '$lib/frameleaf/library-progress';
  import { handleError } from '$lib/utils/handle-error';
  import {
    getLibraryProgress,
    LibraryProgressFeature,
    LibraryRedoQueue,
    LibraryRedoWhen,
    type LibraryProgressResponseDto,
  } from '@frameleaf/sdk';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { queueManager } from '$lib/managers/queue-manager.svelte';
  import { mdiFaceRecognition, mdiShieldCheckOutline } from '@mdi/js';
  import { onMount } from 'svelte';
  import type { Translations } from 'svelte-i18n';
  import { t } from '$lib/frameleaf/american';

  onMount(() => queueManager.listen());

  const FACE_MODELS = ['antelopev2', 'buffalo_l', 'buffalo_m', 'buffalo_s'] as const;

  const disabled = $derived(featureFlagsManager.value.configFile);
  const settingsDraft = requireSystemConfigDraft();
  const ml = $derived(settingsDraft.draft.machineLearning);
  const faces = $derived(settingsDraft.draft.machineLearning.facialRecognition);
  const saved = $derived(settingsDraft.baseline.machineLearning.facialRecognition);
  const importTags = $derived(settingsDraft.draft.metadata.faces.import);
  const savedImportTags = $derived(settingsDraft.baseline.metadata.faces.import);

  const on = $derived(ml.enabled && faces.enabled);
  const eyeScoresEnabled = $derived(
    (ml as typeof ml & { eyeScores?: { enabled: boolean } }).eyeScores?.enabled ?? true,
  );
  const petRecognitionEnabled = $derived(
    (ml as typeof ml & { petRecognition?: { enabled: boolean } }).petRecognition?.enabled ?? true,
  );
  const setEyeScoresEnabled = (enabled: boolean) => {
    const draftMl = settingsDraft.draft.machineLearning as typeof ml & {
      eyeScores?: { enabled: boolean; closedBelow: number; softBelow: number };
    };
    if (!draftMl.eyeScores) {
      draftMl.eyeScores = { enabled, closedBelow: 0.35, softBelow: 0.3 };
    } else {
      draftMl.eyeScores.enabled = enabled;
    }
  };
  const setPetRecognitionEnabled = (enabled: boolean) => {
    const draftMl = settingsDraft.draft.machineLearning as typeof ml & {
      petRecognition?: { enabled: boolean };
    };
    if (!draftMl.petRecognition) {
      draftMl.petRecognition = { enabled };
    } else {
      draftMl.petRecognition.enabled = enabled;
    }
  };
  const waiting = $derived(workWaiting(queueManager.queues, FEATURE_WORK.faces));
  const grouping = $derived<FaceGrouping | 'custom'>(choiceOf(FACE_GROUPING, faces) ?? 'custom');
  const groupingChanged = $derived(
    faces.maxDistance !== saved.maxDistance || faces.minScore !== saved.minScore || faces.minFaces !== saved.minFaces,
  );
  // FL-521: how long reading again takes, at the recent rate, and starting it from the save.
  let progress = $state<LibraryProgressResponseDto>();
  let said = $state('');
  onMount(() => {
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

  const facesProgress = $derived(progress?.features.find((item) => item.feature === LibraryProgressFeature.Faces));
  const regroupTime = $derived(rereadSeconds(facesProgress));
  const regroupTitle = $derived(
    facesProgress && regroupTime
      ? $t('frameleaf_intel_faces_regroup_estimate', {
          values: { count: facesProgress.total, time: about(regroupTime) },
        })
      : $t('frameleaf_intel_faces_regroup_title'),
  );
  const saveAndGroup = async (when: LibraryRedoWhen) => {
    try {
      if (await saveAndRedo(settingsDraft, ['machineLearning'], LibraryRedoQueue.FacialRecognition, when)) {
        said =
          when === LibraryRedoWhen.Now
            ? $t('frameleaf_intel_faces_redo_said_now')
            : $t('frameleaf_intel_faces_redo_said_tonight');
      }
    } catch (error) {
      handleError(error, failedSave());
    }
  };

  // A new face model is only used by finding every face again, and grouping again would only re-sort
  // what the old model found. The server starts that itself when the model is saved (FL-1493), however
  // it was changed, so there is no "tonight" here.
  const modelChanged = $derived(faces.modelName !== saved.modelName);
  const modelRereadTitle = $derived(
    facesProgress && regroupTime
      ? $t('frameleaf_intel_faces_model_reread_estimate', {
          values: { count: facesProgress.total, time: about(regroupTime) },
        })
      : $t('frameleaf_intel_faces_model_reread_title'),
  );
  const saveAndFindFaces = async () => {
    try {
      if (await settingsDraft.saveKeys(['machineLearning'])) {
        said = $t('frameleaf_intel_redo_said_now');
      }
    } catch (error) {
      handleError(error, failedSave());
    }
  };

  /** An old address of the face-model page opens this one with Advanced already open. */
  const advancedOpen = page.url.searchParams.get('section') === 'advanced-recognition-models';

  const hero = $derived.by(() => {
    if (!on) {
      return {
        tone: 'quiet' as const,
        title: $t('frameleaf_intel_faces_off'),
        body: $t('frameleaf_intel_faces_off_body'),
      };
    }
    return {
      tone: 'good' as const,
      title: $t('frameleaf_intel_faces_on'),
      body:
        waiting > 0
          ? $t('frameleaf_intel_faces_reading_body', { values: { count: waiting } })
          : $t('frameleaf_intel_faces_on_body'),
    };
  });

  const groupingHelp = $derived(
    grouping === 'custom'
      ? $t('frameleaf_intel_faces_grouping_custom_help', { values: { count: faces.minFaces } })
      : $t(`frameleaf_intel_faces_grouping_${grouping}_help` as Translations),
  );
  const groupingLead = $derived(
    grouping === 'custom'
      ? $t('frameleaf_intel_custom')
      : $t(`frameleaf_intel_faces_grouping_${grouping}` as Translations),
  );

  const modelOptions = $derived([
    ...FACE_MODELS.map((model) => ({
      value: model,
      label: $t(`frameleaf_intel_faces_model_${model}` as Translations),
    })),
    ...((FACE_MODELS as readonly string[]).includes(faces.modelName)
      ? []
      : [{ value: faces.modelName, label: faces.modelName }]),
  ]);

  const undoGrouping = () =>
    applyChoice(settingsDraft.draft.machineLearning.facialRecognition, {
      maxDistance: saved.maxDistance,
      minScore: saved.minScore,
      minFaces: saved.minFaces,
    });
</script>

<KitPage>
  <Said message={said} onDismiss={() => (said = '')} />
  <Hero
    tone={hero.tone}
    icon={mdiFaceRecognition}
    title={hero.title}
    body={hero.body}
    label={$t('frameleaf_intel_faces_status')}
  />

  {#if !ml.enabled}
    <MasterOff />
  {/if}

  <Section title={$t('frameleaf_intel_faces_people')}>
    <Row label={$t('frameleaf_intel_faces_recognise')} help={$t('frameleaf_intel_faces_recognise_help')}>
      <Switch
        label={$t('frameleaf_intel_faces_recognise')}
        checked={faces.enabled}
        held={disabled}
        onChange={(value) => (settingsDraft.draft.machineLearning.facialRecognition.enabled = value)}
      />
    </Row>
    {#if faces.enabled}
      <Row label={$t('frameleaf_intel_faces_grouping')} help={groupingHelp} lead={groupingLead}>
        <SegmentedControl
          label={$t('frameleaf_intel_faces_grouping_label')}
          value={grouping}
          {disabled}
          options={[
            ...FACE_GROUPING.map((choice) => ({
              value: choice.id,
              label: $t(`frameleaf_intel_faces_grouping_${choice.id}` as Translations),
            })),
            ...(grouping === 'custom' ? [{ value: 'custom', label: $t('frameleaf_intel_custom') }] : []),
          ]}
          onChange={(value) => {
            const choice = FACE_GROUPING.find((item) => item.id === value);
            if (choice) {
              applyChoice(settingsDraft.draft.machineLearning.facialRecognition, choice.values);
            }
          }}
        />
      </Row>
      {#if groupingChanged}
        <Reread
          title={regroupTitle}
          body={$t('frameleaf_intel_faces_regroup_body')}
          {disabled}
          choices={[
            { label: $t('frameleaf_intel_save_tonight'), run: () => saveAndGroup(LibraryRedoWhen.Tonight) },
            { label: $t('frameleaf_intel_save_now'), run: () => saveAndGroup(LibraryRedoWhen.Now) },
          ]}
          onUndo={undoGrouping}
        />
      {/if}
      <ServerModelSlider
        workload="faces"
        value={faces.modelName}
        saved={saved.modelName}
        label={$t('frameleaf_intel_faces_quality')}
        {disabled}
        customNote={(FACE_MODELS as readonly string[]).includes(faces.modelName)
          ? undefined
          : $t('frameleaf_intel_custom_model_help', { values: { model: faces.modelName } })}
        onChange={(model) => (settingsDraft.draft.machineLearning.facialRecognition.modelName = model)}
        onNeedsCloud={(setup) => getCloudManager.open('processing', setup)}
      />
      {#if modelChanged}
        <Reread
          title={modelRereadTitle}
          body={$t('frameleaf_intel_faces_model_reread_body')}
          {disabled}
          choices={[{ label: $t('frameleaf_intel_save_now'), run: saveAndFindFaces }]}
          onUndo={() => {
            settingsDraft.draft.machineLearning.facialRecognition.modelName = saved.modelName;
          }}
        />
      {:else}
        <Notice tone="warn" title={$t('frameleaf_intel_faces_model_warning')}>
          {$t('frameleaf_intel_faces_model_warning_body')}
        </Notice>
      {/if}
      <Row label={$t('frameleaf_intel_faces_import')} help={$t('frameleaf_intel_faces_import_help')}>
        <Switch
          label={$t('frameleaf_intel_faces_import')}
          checked={importTags}
          held={disabled}
          onChange={(value) => (settingsDraft.draft.metadata.faces.import = value)}
        />
      </Row>
      {#if importTags && !savedImportTags}
        <Notice tone="info" title={$t('frameleaf_intel_faces_import_new_title')}>
          {$t('frameleaf_intel_faces_import_new_body')}
          {#snippet action()}
            <Button onclick={() => (settingsDraft.draft.metadata.faces.import = false)}>
              {$t('frameleaf_intel_undo')}
            </Button>
          {/snippet}
        </Notice>
      {/if}
    {/if}
    <Row label={$t('frameleaf_intel_faces_write')} help={$t('frameleaf_intel_faces_write_help')}>
      <Switch
        label={$t('frameleaf_intel_faces_write')}
        checked={settingsDraft.draft.metadata.faces.write ?? true}
        held={disabled}
        onChange={(value) => (settingsDraft.draft.metadata.faces.write = value)}
      />
    </Row>
    <!-- FL-1044: read videos for the people in them and, two minutes or longer, scene chapters. -->
    <Row label={$t('frameleaf_intel_video_understanding')} help={$t('frameleaf_intel_video_understanding_help')}>
      <Switch
        label={$t('frameleaf_intel_video_understanding')}
        checked={settingsDraft.draft.machineLearning.videoUnderstanding?.enabled ?? false}
        held={disabled}
        onChange={(value) => (settingsDraft.draft.machineLearning.videoUnderstanding = { enabled: value })}
      />
    </Row>
    <Row label={$t('frameleaf_intel_faces_eyes')} help={$t('frameleaf_intel_faces_eyes_help')}>
      <Switch
        label={$t('frameleaf_intel_faces_eyes')}
        checked={eyeScoresEnabled}
        held={disabled || !faces.enabled}
        onChange={setEyeScoresEnabled}
      />
    </Row>
    <Row label={$t('frameleaf_intel_faces_pets')} help={$t('frameleaf_intel_faces_pets_help')}>
      <Switch
        label={$t('frameleaf_intel_faces_pets')}
        checked={petRecognitionEnabled}
        held={disabled}
        onChange={setPetRecognitionEnabled}
      />
    </Row>
    <Notice icon={mdiShieldCheckOutline} title={$t('frameleaf_intel_faces_pledge')}>
      {$t('frameleaf_intel_faces_pledge_body')}
    </Notice>
    <Advanced summary={$t('frameleaf_intel_faces_advanced')} open={advancedOpen}>
      <Explain>{$t('frameleaf_intel_faces_advanced_explain')}</Explain>
      <Row label={$t('frameleaf_intel_faces_model')} help={$t('frameleaf_intel_faces_model_help')}>
        <Select
          label={$t('frameleaf_intel_faces_model')}
          value={faces.modelName}
          options={modelOptions}
          disabled={disabled || !faces.enabled}
          onChange={(value) => (settingsDraft.draft.machineLearning.facialRecognition.modelName = value)}
        />
      </Row>
      <Row label={$t('frameleaf_intel_faces_alike')} help={$t('frameleaf_intel_faces_alike_help')}>
        <Figure
          label={$t('frameleaf_intel_faces_alike')}
          unit={$t('frameleaf_intel_unit_distance')}
          min={0.1}
          max={2}
          step={0.05}
          value={faces.maxDistance}
          disabled={disabled || !faces.enabled}
          onChange={(value) => (settingsDraft.draft.machineLearning.facialRecognition.maxDistance = value)}
        />
      </Row>
      <Row label={$t('frameleaf_intel_faces_clarity')} help={$t('frameleaf_intel_faces_clarity_help')}>
        <Figure
          label={$t('frameleaf_intel_faces_clarity')}
          unit={$t('frameleaf_intel_unit_score')}
          min={0.1}
          max={1}
          step={0.05}
          value={faces.minScore}
          disabled={disabled || !faces.enabled}
          onChange={(value) => (settingsDraft.draft.machineLearning.facialRecognition.minScore = value)}
        />
      </Row>
      <Row label={$t('frameleaf_intel_faces_photos_needed')} help={$t('frameleaf_intel_faces_photos_needed_help')}>
        <Amount
          label={$t('frameleaf_intel_faces_photos_needed')}
          unit={$t('frameleaf_intel_unit_photos')}
          min={1}
          max={1000}
          value={faces.minFaces}
          disabled={disabled || !faces.enabled}
          onChange={(value) => (settingsDraft.draft.machineLearning.facialRecognition.minFaces = value)}
        />
      </Row>
    </Advanced>
  </Section>
  <FaceFolderExclusions />
</KitPage>
