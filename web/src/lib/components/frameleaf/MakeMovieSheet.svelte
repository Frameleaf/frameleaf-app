<script lang="ts">
  /**
   * Make a movie (FL-561): the approved mock's sheet (`MakeMovieSheet` in the prototype's
   * `StudioUpgrades.jsx`, styles `studio-upgrades.css` `.flu-*`). The choices (length, shots, style,
   * music, title), then progress, then the movie with "Try another version" and "Edit in Studio".
   *
   * The server makes the movie (`POST /studio/movies`): it picks the moments, makes the music or reads
   * the song, cuts on the beat and saves a Studio project. The sheet follows the job, which Activity
   * also shows, so closing the sheet never stops it.
   */
  import {
    AssetMediaSize,
    cancelMediaOperation,
    createStudioMovie,
    getMlCapabilities,
    getStudioMovie,
    getStudioMovieSongs,
    MediaOperationStatus,
    StudioMovieStep,
    type StudioMovieDto,
    type StudioMovieResultDto,
    type StudioMovieSongDto,
  } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import {
    mdiAlertOutline,
    mdiCheckCircle,
    mdiCircleOutline,
    mdiCreation,
    mdiImageFilterHdr,
    mdiInformationOutline,
    mdiMovieEditOutline,
    mdiMovieOpenPlayOutline,
    mdiMusicNoteOutline,
    mdiPause,
    mdiPineTreeVariantOutline,
    mdiPlay,
    mdiProgressClock,
    mdiShuffleVariant,
    mdiCampfire,
    mdiWeatherSunsetDown,
    mdiWhiteBalanceSunny,
  } from '@mdi/js';
  import { goto } from '$app/navigation';
  import { onDestroy, untrack } from 'svelte';
  import { t } from 'svelte-i18n';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import { STUDIO_TEMPLATES, studioTemplateById, type StudioTemplateId } from '$lib/frameleaf/memory-intelligence';
  import {
    isBarBeat,
    makeMovieSourceKey,
    moodLabel,
    movieLengths,
    movieMoods,
    movieRequest,
    movieStepLabels,
    movieStepOrder,
    movieStepsDone,
    percentOf,
    shortTimecode,
    shotAt,
    type MakeMovieSource,
    type MovieLength,
    type MovieMood,
  } from '$lib/frameleaf/studio/make-movie';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { Route } from '$lib/route';
  import { getAssetMediaUrl, getStudioProjectImportUrl } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';

  let {
    open = $bindable(false),
    source,
    onClosed,
  }: {
    open?: boolean;
    source: MakeMovieSource;
    onClosed?: () => void;
  } = $props();

  const POLL_MS = 1500;
  const moodIcons: Record<MovieMood, string> = {
    calm: mdiWeatherSunsetDown,
    warm: mdiCampfire,
    upbeat: mdiWhiteBalanceSunny,
    big: mdiImageFilterHdr,
  };

  let step = $state<'choose' | 'progress' | 'result' | 'failed'>('choose');
  let lengthSeconds = $state<MovieLength>(60);
  let preferOutdoors = $state(false);
  let music = $state<'generated' | 'song'>('generated');
  let mood = $state<MovieMood>('calm');
  let styleTemplate = $state<StudioTemplateId | null>(null);
  let songId = $state<string | null>(null);
  let songs = $state<StudioMovieSongDto[] | null>(null);
  let songQuery = $state('');
  let title = $state('');
  let canMakeMusic = $state(true);
  /** FL-2511: false once the server has said nothing can open or export a Studio film; not known is not said. */
  let canFinish = $state(true);
  let job = $state<StudioMovieDto | null>(null);
  let result = $state<StudioMovieResultDto | null>(null);
  let starting = $state(false);
  let poll: ReturnType<typeof setTimeout> | undefined;
  let observerGeneration = 0;
  const fieldId = $props.id();

  const stopPolling = () => {
    clearTimeout(poll);
    poll = undefined;
  };
  const stopSongSearch = () => {
    clearTimeout(songSearch);
    songSearch = undefined;
  };
  onDestroy(() => {
    observerGeneration += 1;
    stopPolling();
    stopSongSearch();
  });

  const sourceKey = $derived(makeMovieSourceKey(source));
  let lastSourceKey: string | undefined;

  // Every opening starts from the choices, unless a movie for this same source is still being made.
  $effect(() => {
    if (!open) {
      stopPolling();
      return;
    }
    const currentKey = sourceKey;
    untrack(() => {
      const sourceChanged = lastSourceKey !== undefined && lastSourceKey !== currentKey;
      lastSourceKey = currentKey;
      if (sourceChanged || step !== 'progress') {
        observerGeneration += 1;
        stopPolling();
        step = 'choose';
        result = null;
        job = null;
        if (sourceChanged) {
          starting = false;
          title = '';
        }
        styleTemplate = source.styleTemplate ?? null;
        if (source.styleTemplate) {
          mood = studioTemplateById(source.styleTemplate).mood;
        }
      } else if (job) {
        void follow(job.id);
      }
      void getMlCapabilities()
        .then(({ studio }) => {
          canMakeMusic = studio.generationWorker === true;
          canFinish = studio.renderWorker;
        })
        .catch(() => (canMakeMusic = false));
    });
  });

  let songSearch: ReturnType<typeof setTimeout> | undefined;
  const fetchSongs = async (query: string) => {
    const generation = observerGeneration;
    try {
      const nextSongs = await getStudioMovieSongs({ query: query.trim() || undefined });
      if (generation !== observerGeneration) {
        return;
      }
      songs = nextSongs;
      if (!songId || songs.every((song) => song.id !== songId)) {
        songId = songs[0]?.id ?? null;
      }
    } catch (error) {
      if (generation !== observerGeneration) {
        return;
      }
      songs = [];
      handleError(error, $t('frameleaf_movie_failed'));
    }
  };
  const loadSongs = (query: string) => {
    stopSongSearch();
    songSearch = setTimeout(() => {
      songSearch = undefined;
      void fetchSongs(query);
    }, 200);
  };

  /** WAI-ARIA radiogroup arrow/Home/End navigation with roving focus and selection. */
  const handleRadioKeydown = <T,>(
    event: KeyboardEvent,
    items: readonly T[],
    currentIndex: number,
    onSelect: (item: T) => void,
  ) => {
    if (items.length === 0) {
      return;
    }
    let nextIndex: number | undefined;
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown': {
        nextIndex = (currentIndex + 1) % items.length;
        break;
      }
      case 'ArrowLeft':
      case 'ArrowUp': {
        nextIndex = (currentIndex - 1 + items.length) % items.length;
        break;
      }
      case 'Home': {
        nextIndex = 0;
        break;
      }
      case 'End': {
        nextIndex = items.length - 1;
        break;
      }
      default: {
        return;
      }
    }
    event.preventDefault();
    onSelect(items[nextIndex]);
    const group = (event.currentTarget as HTMLElement | null)?.closest('[role="radiogroup"]');
    const radios = group?.querySelectorAll<HTMLElement>('[role="radio"]');
    radios?.[nextIndex]?.focus();
  };

  // Smart search is what tells outdoors from indoors, so without it there is no choice to offer.
  const canPreferOutdoors = $derived(featureFlagsManager.value.smartSearch);
  const musicOptions = ['generated', 'song'] as const;
  const selectMood = (id: MovieMood) => {
    mood = id;
    if (styleTemplate && studioTemplateById(styleTemplate).mood !== id) {
      styleTemplate = null;
    }
  };
  $effect(() => {
    if (open && music === 'song' && songs === null) {
      loadSongs('');
    }
  });

  const sourceSummary = $derived.by(() => {
    if (source.kind !== 'selection') {
      return $t('frameleaf_movie_source_items', { values: { count: source.itemCount } });
    }
    const photos = $t('frameleaf_movie_source_photos', { values: { count: source.photoCount } });
    const videos = $t('frameleaf_movie_source_videos', { values: { count: source.videoCount } });
    if (source.photoCount && source.videoCount) {
      return $t('frameleaf_movie_source_photos_videos', { values: { photos, videos } });
    }
    return source.videoCount ? videos : photos;
  });
  const itemCount = $derived(source.kind === 'selection' ? source.photoCount + source.videoCount : source.itemCount);
  const previews = $derived((source.previewIds ?? []).slice(0, 3));
  const canStart = $derived(!starting && itemCount > 0 && (music === 'generated' || songId !== null));
  const labels = $derived(movieStepLabels(job ? (music === 'song' ? 'song' : 'generated') : music));
  const done = $derived(movieStepsDone(job?.step ?? 'moments', job?.status === MediaOperationStatus.Completed));

  const follow = async (id: string) => {
    const generation = observerGeneration;
    stopPolling();
    try {
      const next = await getStudioMovie({ id });
      if (generation !== observerGeneration) {
        return;
      }
      job = next;
      if (next.status === MediaOperationStatus.Completed && next.result) {
        result = next.result;
        step = 'result';
        return;
      }
      if ([MediaOperationStatus.Failed, MediaOperationStatus.Cancelled].includes(next.status)) {
        step = next.status === MediaOperationStatus.Cancelled ? 'choose' : 'failed';
        return;
      }
    } catch (error) {
      if (generation !== observerGeneration) {
        return;
      }
      handleError(error, $t('frameleaf_movie_failed'));
    }
    if (open && generation === observerGeneration) {
      poll = setTimeout(() => void follow(id), POLL_MS);
    }
  };

  const start = async (previousId?: string) => {
    if (starting) {
      return;
    }
    const generation = observerGeneration;
    starting = true;
    try {
      const queued = await createStudioMovie({
        studioMovieCreateDto: movieRequest(source, {
          lengthSeconds,
          preferOutdoors: canPreferOutdoors && preferOutdoors,
          music,
          mood,
          styleTemplate,
          songAssetId: songId,
          title,
          previousId,
        }),
      });
      if (generation !== observerGeneration) {
        return;
      }
      job = {
        id: queued.id,
        status: queued.status,
        step: StudioMovieStep.Moments,
        progress: 0,
        error: null,
        result: null,
      };
      step = 'progress';
      void follow(queued.id);
    } catch (error) {
      if (generation !== observerGeneration) {
        return;
      }
      handleError(error, $t('frameleaf_movie_failed'));
    } finally {
      if (generation === observerGeneration) {
        starting = false;
      }
    }
  };

  const another = () => {
    if (!result || !job) {
      return;
    }
    toastManager.primary($t('frameleaf_movie_another_notice'));
    void start(job.id);
  };

  const cancel = async () => {
    stopPolling();
    const id = job?.id;
    step = 'choose';
    job = null;
    if (id) {
      try {
        await cancelMediaOperation({ id });
      } catch (error) {
        handleError(error, $t('frameleaf_movie_failed'));
      }
    }
  };

  const edit = async () => {
    if (!result) {
      return;
    }
    open = false;
    await goto(Route.studio({ projectId: result.projectId }));
  };

  /* The looping preview ---------------------------------------------- */

  let time = $state(0);
  let playing = $state(true);
  let audio = $state<HTMLAudioElement>();
  let frame: number | undefined;
  $effect(() => {
    const player = audio;
    if (step !== 'result' || !result || !playing) {
      player?.pause();
      return;
    }
    const length = result.lengthSeconds;
    const from = untrack(() => time);
    let started = performance.now() - from * 1000;
    if (player) {
      player.currentTime = from;
      // Browsers may refuse sound before the person interacts; the picture plays either way.
      void player.play().catch(() => {});
    }
    const tick = () => {
      const elapsed = (performance.now() - started) / 1000;
      if (elapsed >= length) {
        started = performance.now();
        if (player) {
          player.currentTime = 0;
        }
      }
      time = ((performance.now() - started) / 1000) % length;
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => {
      if (frame !== undefined) {
        cancelAnimationFrame(frame);
      }
    };
  });

  const shot = $derived(result ? shotAt(result.shots, time) : undefined);
  const shotIndex = $derived(result && shot ? result.shots.indexOf(shot) : 0);
  const shotProgress = $derived(shot ? (time - shot.start) / Math.max(0.01, shot.end - shot.start) : 0);
  const showsTitle = $derived(result ? time >= 0.4 && time < Math.min(4.5, (result.bars[2] ?? 4.9) - 0.4) : false);
  const beat = $derived(result && result.bpm > 0 ? 60 / result.bpm : 1);
  const pulse = $derived(1 - (time % beat) / beat);
  const lengthText = (seconds: number) =>
    seconds < 55
      ? $t('frameleaf_movie_length_seconds', { values: { count: Math.round(seconds) } })
      : $t('frameleaf_movie_length_minutes', { values: { count: Math.round(seconds / 60) } });
  const thumbnail = (id: string, size = AssetMediaSize.Thumbnail) => getAssetMediaUrl({ id, size });
</script>

<Dialog
  bind:open
  title={step === 'result' ? $t('frameleaf_movie_ready') : $t('frameleaf_movie_title')}
  closeLabel={$t('close')}
  size={step === 'result' ? 'medium' : 'default'}
  {onClosed}
>
  {#if !canFinish && (step === 'choose' || step === 'result')}
    <div class="cannot-finish" role="status" data-testid="movie-cannot-finish">
      <p class="note">
        <Icon icon={mdiAlertOutline} size="14" aria-hidden={true} />
        {$t('frameleaf_movie_cannot_finish')}
      </p>
      {#if authManager.authenticated && authManager.user.isAdmin}
        <a href={commandCenterUrl('editing', 'studio')}>{$t('frameleaf_studio_open_settings')}</a>
      {/if}
    </div>
  {/if}
  {#if step === 'choose'}
    <div class="sheet" data-testid="make-movie-sheet">
      <div class="source">
        {#if previews.length > 0}
          <span class="stack" aria-hidden="true">
            {#each previews as id (id)}
              <img src={thumbnail(id)} alt="" />
            {/each}
          </span>
        {/if}
        <div>
          <b>{source.name}</b>
          <span class="muted">{sourceSummary} · {$t('frameleaf_movie_source_note')}</span>
        </div>
      </div>

      <fieldset class="group">
        <legend>{$t('frameleaf_movie_length')}</legend>
        <div class="segmented" role="radiogroup" aria-label={$t('frameleaf_movie_length')}>
          {#each movieLengths as item, index (item.seconds)}
            <button
              type="button"
              role="radio"
              tabindex={lengthSeconds === item.seconds ? 0 : -1}
              aria-checked={lengthSeconds === item.seconds}
              class:is-on={lengthSeconds === item.seconds}
              onclick={() => (lengthSeconds = item.seconds)}
              onkeydown={(event) =>
                handleRadioKeydown(event, movieLengths, index, (next) => (lengthSeconds = next.seconds))}
              >{$t(item.label)}</button
            >
          {/each}
        </div>
      </fieldset>

      {#if canPreferOutdoors}
        <fieldset class="group">
          <legend>{$t('frameleaf_movie_fact_shots')}</legend>
          <label class="toggle">
            <Icon icon={mdiPineTreeVariantOutline} size="20" aria-hidden={true} />
            <span>
              <b>{$t('frameleaf_movie_outdoors')}</b>
              <small id="{fieldId}-outdoors">{$t('frameleaf_movie_outdoors_note')}</small>
            </span>
            <Switch
              label={$t('frameleaf_movie_outdoors')}
              describedBy="{fieldId}-outdoors"
              checked={preferOutdoors}
              onChange={(checked) => (preferOutdoors = checked)}
            />
          </label>
        </fieldset>
      {/if}

      <fieldset class="group">
        <legend>{$t('frameleaf_movie_style_template')}</legend>
        <div class="templates" role="group" aria-label={$t('frameleaf_movie_style_template')}>
          {#each STUDIO_TEMPLATES as tpl (tpl.id)}
            <button
              type="button"
              class="tpl-chip"
              class:is-on={styleTemplate === tpl.id}
              aria-pressed={styleTemplate === tpl.id}
              onclick={() => {
                if (styleTemplate === tpl.id) {
                  styleTemplate = null;
                } else {
                  styleTemplate = tpl.id;
                  mood = tpl.mood;
                }
              }}
            >
              <span class="tpl-dot" style:background={tpl.accent} aria-hidden="true"></span>
              <span>
                <b>{$t(tpl.labelKey)}</b>
                <small>{$t(tpl.noteKey)}</small>
              </span>
            </button>
          {/each}
        </div>
      </fieldset>

      <fieldset class="group">
        <legend>{$t('frameleaf_movie_music')}</legend>
        <div class="choices" role="radiogroup" aria-label={$t('frameleaf_movie_music')}>
          <button
            type="button"
            role="radio"
            tabindex={music === 'generated' ? 0 : -1}
            class="choice"
            class:is-on={music === 'generated'}
            aria-checked={music === 'generated'}
            onclick={() => (music = 'generated')}
            onkeydown={(event) => handleRadioKeydown(event, musicOptions, 0, (next) => (music = next))}
          >
            <Icon icon={mdiCreation} size="20" aria-hidden={true} />
            <span>
              <b>{$t('frameleaf_movie_music_generated')}</b>
              <small
                >{$t(
                  canMakeMusic ? 'frameleaf_movie_music_generated_note' : 'frameleaf_movie_music_builtin_short',
                )}</small
              >
            </span>
          </button>
          <button
            type="button"
            role="radio"
            tabindex={music === 'song' ? 0 : -1}
            class="choice"
            class:is-on={music === 'song'}
            aria-checked={music === 'song'}
            onclick={() => (music = 'song')}
            onkeydown={(event) => handleRadioKeydown(event, musicOptions, 1, (next) => (music = next))}
          >
            <Icon icon={mdiMusicNoteOutline} size="20" aria-hidden={true} />
            <span>
              <b>{$t('frameleaf_movie_music_song')}</b>
              <small>{$t('frameleaf_movie_music_song_note')}</small>
            </span>
          </button>
        </div>
        {#if !canMakeMusic && music === 'generated'}
          <p class="note">{$t('frameleaf_movie_music_builtin_note')}</p>
        {/if}
        {#if music === 'generated'}
          <div class="moods" role="radiogroup" aria-label={$t('frameleaf_movie_mood')}>
            {#each movieMoods as item, index (item.id)}
              <button
                type="button"
                role="radio"
                tabindex={mood === item.id ? 0 : -1}
                class="mood"
                class:is-on={mood === item.id}
                aria-checked={mood === item.id}
                onclick={() => selectMood(item.id)}
                onkeydown={(event) => handleRadioKeydown(event, movieMoods, index, (next) => selectMood(next.id))}
              >
                <Icon icon={moodIcons[item.id]} size="18" aria-hidden={true} />
                <b>{$t(item.label)}</b>
                <small>{$t(item.note)}</small>
              </button>
            {/each}
          </div>
        {:else}
          <input
            class="search"
            type="search"
            placeholder={$t('frameleaf_movie_song_search')}
            aria-label={$t('frameleaf_movie_song_search')}
            bind:value={songQuery}
            oninput={() => loadSongs(songQuery)}
          />
          {#if songs === null}
            <p class="note">{$t('frameleaf_movie_songs_loading')}</p>
          {:else if songs.length === 0}
            <p class="note">{$t('frameleaf_movie_songs_empty')}</p>
          {:else}
            {@const hasSelectedSong = songs.some((item) => item.id === songId)}
            <ul class="songs" role="radiogroup" aria-label={$t('frameleaf_movie_song')}>
              {#each songs as song, index (song.id)}
                <li>
                  <button
                    type="button"
                    role="radio"
                    tabindex={songId === song.id || (!hasSelectedSong && index === 0) ? 0 : -1}
                    class="song"
                    class:is-on={songId === song.id}
                    aria-checked={songId === song.id}
                    onclick={() => (songId = song.id)}
                    onkeydown={(event) => handleRadioKeydown(event, songs ?? [], index, (next) => (songId = next.id))}
                  >
                    <Icon
                      icon={songId === song.id ? mdiCheckCircle : mdiMusicNoteOutline}
                      size="18"
                      aria-hidden={true}
                    />
                    <span>
                      <b>{song.name}</b>
                      <small
                        >{song.kind === 'video'
                          ? $t('frameleaf_movie_song_video')
                          : $t('frameleaf_movie_song_audio')}</small
                      >
                    </span>
                    <span class="muted">{shortTimecode(song.durationSeconds)}</span>
                  </button>
                </li>
              {/each}
            </ul>
          {/if}
        {/if}
      </fieldset>

      <label class="field" for="{fieldId}-title">
        <span>{$t('frameleaf_movie_title_field')}</span>
        <input id="{fieldId}-title" bind:value={title} maxlength={80} placeholder={source.name} />
      </label>
      <p class="note">
        <Icon icon={mdiInformationOutline} size="14" aria-hidden={true} />
        {$t('frameleaf_movie_note')}
      </p>
    </div>
  {:else if step === 'progress'}
    <div class="progress" role="status" aria-live="polite">
      <progress
        max={movieStepOrder.length}
        value={Math.min(done + 0.5, movieStepOrder.length)}
        aria-label={$t('frameleaf_movie_progress_label')}
      ></progress>
      <ol class="steps">
        {#each movieStepOrder as id, index (id)}
          <li class:is-done={index < done} class:is-now={index === done}>
            <Icon
              icon={index < done ? mdiCheckCircle : index === done ? mdiProgressClock : mdiCircleOutline}
              size="18"
              aria-hidden={true}
            />
            <span>
              {index < done
                ? $t(labels[id].done)
                : $t(labels[id].now, { values: { mood: $t(moodLabel(mood)).toLocaleLowerCase() } })}
            </span>
          </li>
        {/each}
      </ol>
      <p class="note">{$t('frameleaf_movie_progress_note')}</p>
    </div>
  {:else if step === 'failed'}
    <div class="progress" role="alert">
      <p class="error">{job?.error ?? $t('frameleaf_movie_failed')}</p>
    </div>
  {:else if result}
    <div class="result">
      <div class="preview">
        <div class="stage">
          {#if shot}
            {#key shot.assetId + shot.start}
              <img
                src={thumbnail(shot.assetId, AssetMediaSize.Preview)}
                alt=""
                style:transform="scale({1.04 + shotProgress * 0.08}) translateX({(shotProgress - 0.5) *
                  (shotIndex % 2 ? 2 : -2)}%)"
              />
            {/key}
          {/if}
          {#if showsTitle}
            <span class="title">{result.title}</span>
          {/if}
          <span class="beat" style:opacity={0.25 + pulse * 0.6} aria-hidden="true"></span>
          <button
            type="button"
            class="play"
            aria-label={playing ? $t('frameleaf_movie_preview_pause') : $t('frameleaf_movie_preview_play')}
            onclick={() => (playing = !playing)}
          >
            <Icon icon={playing ? mdiPause : mdiPlay} size="22" aria-hidden={true} />
          </button>
          <span class="time">{shortTimecode(time)} / {shortTimecode(result.lengthSeconds)}</span>
          <audio
            bind:this={audio}
            src={result.musicImportId ? getStudioProjectImportUrl(result.projectId, result.musicImportId) : undefined}
            preload="none"
          ></audio>
        </div>
        <div class="beatstrip" aria-label={$t('frameleaf_movie_beatstrip', { values: { count: result.shots.length } })}>
          <div class="shots">
            {#each result.shots as item, index (index)}
              <span
                class="shot"
                style:left="{percentOf(item.start, result.lengthSeconds)}%"
                style:width="{percentOf(item.end - item.start, result.lengthSeconds)}%"
              >
                <img src={thumbnail(item.assetId)} alt="" />
              </span>
            {/each}
            <span class="head" style:left="{percentOf(time, result.lengthSeconds)}%" aria-hidden="true"></span>
          </div>
          <div class="beats" aria-hidden="true">
            {#each result.beats as item (item)}
              <i class:is-bar={isBarBeat(item, result.bars)} style:left="{percentOf(item, result.lengthSeconds)}%"></i>
            {/each}
          </div>
        </div>
      </div>
      <dl class="facts">
        <div>
          <dt>{$t('frameleaf_movie_fact_length')}</dt>
          <dd>{lengthText(result.lengthSeconds)}</dd>
        </div>
        <div>
          <dt>{$t('frameleaf_movie_fact_shots')}</dt>
          <dd>{$t('frameleaf_movie_fact_shots_value', { values: { count: result.shots.length } })}</dd>
        </div>
        <div>
          <dt>{$t('frameleaf_movie_fact_music')}</dt>
          <dd>
            {result.music === 'song'
              ? result.musicName
              : $t('frameleaf_movie_fact_music_generated', { values: { mood: $t(moodLabel(result.mood)) } })}
          </dd>
        </div>
        <div>
          <dt>{$t('frameleaf_movie_fact_version')}</dt>
          <dd>{result.version}</dd>
        </div>
      </dl>
    </div>
  {/if}

  {#snippet actions()}
    {#if step === 'choose'}
      <Button onclick={() => (open = false)}>{$t('cancel')}</Button>
      <Button variant="primary" initialFocus disabled={!canStart} onclick={() => void start()}>
        <Icon icon={mdiMovieOpenPlayOutline} size="16" aria-hidden={true} />
        {$t('frameleaf_movie_start')}
      </Button>
    {:else if step === 'progress'}
      <Button onclick={() => void cancel()}>{$t('cancel')}</Button>
    {:else if step === 'failed'}
      <Button onclick={() => (step = 'choose')}>{$t('frameleaf_movie_back')}</Button>
    {:else}
      <Button disabled={starting} onclick={another}>
        <Icon icon={mdiShuffleVariant} size="16" aria-hidden={true} />
        {$t('frameleaf_movie_try_another')}
      </Button>
      <Button variant="primary" initialFocus onclick={() => void edit()}>
        <Icon icon={mdiMovieEditOutline} size="16" aria-hidden={true} />
        {$t('frameleaf_movie_edit')}
      </Button>
    {/if}
  {/snippet}
</Dialog>

<style>
  /* studio-upgrades.css `.flu-*` (approved mock FL-561), shared tokens only; gaps 8 / 12 / 24. */
  .sheet {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-6);
  }
  .source {
    display: flex;
    align-items: center;
    gap: var(--fl-space-4);
  }
  .source > div {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-1);
    min-width: 0;
  }
  .muted {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .stack {
    position: relative;
    width: 76px;
    height: 56px;
    flex-shrink: 0;
  }
  .stack img {
    position: absolute;
    width: 56px;
    height: 56px;
    object-fit: cover;
    border-radius: var(--fl-radius-control);
    border: 2px solid var(--fl-panel);
    box-shadow: var(--fl-shadow-1);
  }
  .stack img:nth-child(1) {
    left: 0;
    transform: rotate(-6deg);
  }
  .stack img:nth-child(2) {
    left: 10px;
    transform: rotate(3deg);
  }
  .stack img:nth-child(3) {
    left: 20px;
  }
  .group {
    border: 0;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-3);
    min-width: 0;
  }
  legend {
    padding: 0;
    margin-bottom: var(--fl-space-3);
    font-size: var(--fl-font-micro);
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: var(--fl-muted);
    font-weight: 600;
  }
  .segmented {
    display: flex;
    width: 100%;
    padding: var(--fl-space-1);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .segmented button {
    flex: 1;
    min-height: 36px;
    font-size: 13px;
    border: 0;
    border-radius: calc(var(--fl-radius-control) - 2px);
    background: transparent;
    color: var(--fl-text);
  }
  .segmented button.is-on {
    background: var(--fl-panel);
    box-shadow: var(--fl-shadow-1);
    color: var(--fl-accent);
    font-weight: 600;
  }
  .choices {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--fl-space-3);
  }
  .choice,
  .mood,
  .song {
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-raised);
    color: var(--fl-text);
    text-align: start;
  }
  .choice.is-on,
  .mood.is-on,
  .song.is-on {
    border-color: var(--fl-accent);
    box-shadow: 0 0 0 1px var(--fl-accent);
  }
  .choice:disabled {
    opacity: 0.5;
  }
  .choice {
    display: flex;
    align-items: flex-start;
    gap: var(--fl-space-3);
    padding: var(--fl-space-3) var(--fl-space-4);
  }
  .toggle {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    padding: var(--fl-space-3) var(--fl-space-4);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-raised);
    color: var(--fl-text);
    cursor: pointer;
  }
  .toggle > span {
    flex: 1;
  }
  .toggle > span,
  .choice > span,
  .song > span {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-1);
    min-width: 0;
  }
  small {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .moods {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--fl-space-2);
  }
  .mood {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    column-gap: var(--fl-space-3);
    row-gap: var(--fl-space-half);
    align-items: center;
    padding: var(--fl-space-3) var(--fl-space-4);
  }
  .mood :global(svg) {
    grid-row: span 2;
    color: var(--fl-muted);
  }
  .mood.is-on :global(svg),
  .song.is-on :global(svg) {
    color: var(--fl-accent);
  }
  .search,
  .field input {
    min-height: 36px;
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-panel);
    color: var(--fl-text);
    font: inherit;
  }
  .songs {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-2);
    max-height: 240px;
    overflow-y: auto;
  }
  .song {
    width: 100%;
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    padding: var(--fl-space-3) var(--fl-space-4);
  }
  .song > span:nth-of-type(1) {
    flex: 1;
  }
  .song b {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-2);
    font-size: var(--fl-font-small);
    color: var(--fl-muted);
  }
  .note {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .cannot-finish {
    display: grid;
    gap: var(--fl-space-1);
    margin-block-end: var(--fl-space-3);
    font-size: var(--fl-font-small);
  }
  .cannot-finish a {
    justify-self: start;
    text-decoration: underline;
  }
  .error {
    margin: 0;
    color: var(--fl-danger);
  }

  .progress {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-6);
    padding: var(--fl-space-2) 0;
  }
  .progress progress {
    width: 100%;
    height: 6px;
    accent-color: var(--fl-accent);
  }
  .steps {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-4);
  }
  .steps li {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    color: var(--fl-muted);
    font-size: 14px;
  }
  .steps li.is-now {
    color: var(--fl-text);
    font-weight: 600;
  }
  .steps li.is-now :global(svg) {
    color: var(--fl-accent);
  }
  .steps li.is-done {
    color: var(--fl-text);
  }
  .steps li.is-done :global(svg) {
    color: var(--fl-success, var(--fl-accent));
  }

  .result {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 240px;
    gap: var(--fl-space-6);
    align-items: start;
  }
  .preview {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-3);
    min-width: 0;
  }
  .stage {
    position: relative;
    aspect-ratio: 16 / 9;
    border-radius: var(--fl-radius-card);
    overflow: hidden;
    background: var(--fl-viewer-canvas);
  }
  .stage img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
    animation: fade 360ms ease;
  }
  @keyframes fade {
    from {
      opacity: 0.2;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .stage img {
      animation: none;
      transform: none !important;
    }
  }
  .title {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: var(--fl-space-6);
    text-align: center;
    color: var(--fl-viewer-text);
    font:
      600 clamp(20px, 3.4vw, 34px) / 1.2 Georgia,
      'Times New Roman',
      serif;
    text-shadow: 0 2px 18px color-mix(in srgb, var(--fl-viewer-canvas) 67%, transparent);
  }
  .beat {
    position: absolute;
    right: 16px;
    top: 16px;
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: var(--fl-viewer-text);
  }
  .play {
    position: absolute;
    left: 16px;
    bottom: 16px;
    width: 44px;
    height: 44px;
    border: 0;
    border-radius: 50%;
    display: flex;
    align-items: center;
    justify-content: center;
    background: color-mix(in srgb, var(--fl-viewer-canvas) 53%, transparent);
    color: var(--fl-viewer-text);
    backdrop-filter: blur(8px);
  }
  .time {
    position: absolute;
    right: 16px;
    bottom: 16px;
    padding: var(--fl-space-1) var(--fl-space-3);
    border-radius: var(--fl-radius-pill);
    background: color-mix(in srgb, var(--fl-viewer-canvas) 53%, transparent);
    color: var(--fl-viewer-text);
    font-size: var(--fl-font-small);
    font-variant-numeric: tabular-nums;
  }
  .beatstrip {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-1);
  }
  .shots {
    position: relative;
    height: 40px;
    border-radius: var(--fl-radius-control);
    overflow: hidden;
    background: var(--fl-raised);
  }
  .shot {
    position: absolute;
    top: 0;
    bottom: 0;
    border-inline-end: 2px solid var(--fl-panel);
    overflow: hidden;
  }
  .shot img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .head {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 2px;
    background: var(--fl-viewer-text);
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--fl-viewer-canvas) 40%, transparent);
  }
  .beats {
    position: relative;
    height: 10px;
  }
  .beats i {
    position: absolute;
    top: 2px;
    width: 1px;
    height: 4px;
    background: var(--fl-muted);
    opacity: 0.6;
  }
  .beats i.is-bar {
    top: 0;
    height: 8px;
    opacity: 1;
  }
  .facts {
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-4);
  }
  .facts div {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-1);
  }
  .facts dt {
    font-size: var(--fl-font-micro);
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: var(--fl-muted);
    font-weight: 600;
  }
  .facts dd {
    margin: 0;
    font-size: 14px;
  }
  .templates {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--fl-space-2);
  }
  .tpl-chip {
    display: flex;
    align-items: flex-start;
    gap: var(--fl-space-2);
    padding: var(--fl-space-2) var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-raised);
    color: var(--fl-text);
    text-align: start;
    cursor: pointer;
    transition:
      border-color 140ms ease,
      background 140ms ease;
  }
  .tpl-chip.is-on {
    border-color: var(--fl-accent);
    background: color-mix(in srgb, var(--fl-accent) 12%, var(--fl-raised));
  }
  .tpl-dot {
    width: 10px;
    height: 10px;
    margin-top: var(--fl-space-1);
    border-radius: 50%;
    flex-shrink: 0;
  }
  .tpl-chip > span:last-child {
    display: flex;
    flex-direction: column;
    gap: calc(var(--fl-space-1) / 2);
    min-width: 0;
  }
  .tpl-chip b {
    font-size: 13px;
    font-weight: 600;
  }
  .tpl-chip small {
    font-size: 11px;
    color: var(--fl-muted);
    line-height: 1.3;
  }
  @media (max-width: 640px) {
    .choices,
    .moods,
    .templates,
    .result {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
