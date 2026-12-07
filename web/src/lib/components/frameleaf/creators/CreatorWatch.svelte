<script lang="ts">
  import { updateMediaWatch, type MediaCreatorItemResponse, type MediaCreatorResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiArrowLeft, mdiClosedCaptionOutline, mdiFullscreen, mdiMagnify, mdiPause, mdiPlay } from '@mdi/js';
  import { onDestroy } from 'svelte';
  import { locale, t } from 'svelte-i18n';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import {
    chapterAt,
    clock,
    creatorCaptionUrl,
    creatorItemImage,
    creatorPlatform,
    findSaid,
    platformName,
    postedDate,
    saidLines,
    type SaidLine,
  } from '$lib/frameleaf/creators';
  import { videoSeek } from '$lib/frameleaf/video-seek.svelte';
  import { getAssetPlaybackUrl } from '$lib/utils';

  /**
   * A saved video playing offline (prototype `Watch`, FL-1900): the captions and chapters it came
   * with, and a find box over what was said. The browser reads the WebVTT; nothing leaves the Library.
   */
  let {
    item,
    creator,
    onClose,
    onChange,
    autoplay = false,
    onEnded,
  }: {
    item: MediaCreatorItemResponse;
    creator: MediaCreatorResponseDto;
    onClose: () => void;
    /** The item with its new watched state and position. */
    onChange: (item: MediaCreatorItemResponse) => void;
    /** FL-1966: start playing once the video can (a playlist's Play button). */
    autoplay?: boolean;
    /** The video played to its end, after that was saved. */
    onEnded?: () => void;
  } = $props();

  let video = $state<HTMLVideoElement>();
  let at = $state(0);
  let length = $state(0);
  let paused = $state(true);
  let find = $state('');
  let line = $state('');
  let said = $state<SaidLine[]>([]);
  /** The track captions turn on with: the creator's own, else the first. */
  const preferred = $derived(
    Math.max(
      0,
      item.captions.findIndex(({ automatic }) => !automatic),
    ),
  );
  /** The caption track shown, by index; none when the site had none. */
  // svelte-ignore state_referenced_locally
  let shown = $state<number | null>(item.captions.length === 0 ? null : preferred);

  const platform = $derived(creatorPlatform(creator.provider, creator.url));
  const site = $derived(platformName(platform, creator.provider) || $t('frameleaf_creators_platform_website'));
  const duration = $derived(length || item.duration || 0);
  const chapters = $derived(item.chapters);
  const current = $derived(chapterAt(chapters, at * 1000));
  const found = $derived(findSaid(said, find));
  const words = $derived(find.trim());
  const languageName = (language: string) => {
    try {
      return new Intl.DisplayNames([$locale ?? 'en'], { type: 'language' }).of(language) ?? language;
    } catch {
      return language;
    }
  };
  /** The scrubber is split at each chapter; a video without chapters is one part. */
  const parts = $derived(
    (chapters.length > 0 ? chapters : [{ startMs: 0, title: '' }]).map((chapter, index, all) => {
      const start = chapter.startMs / 1000;
      const end = (all[index + 1]?.startMs ?? duration * 1000) / 1000;
      return { ...chapter, start, end, filled: Math.min(1, Math.max(0, (at - start) / Math.max(end - start, 0.001))) };
    }),
  );

  const seek = (ms: number) => {
    if (video) {
      video.currentTime = ms / 1000;
      at = ms / 1000;
    }
  };

  /** The words of the track the transcript reads: the shown one, else the first. */
  const readTrack = () => {
    const tracks = video?.textTracks;
    if (!tracks || tracks.length === 0) {
      return;
    }
    const index = shown ?? 0;
    for (const [position, track] of [...tracks].entries()) {
      // Hidden keeps cues loaded without the browser drawing them; the overlay below draws the line.
      track.mode = position === index ? 'hidden' : 'disabled';
    }
    const track = tracks[index];
    line = '';
    const cues = [...(track.cues ?? [])] as VTTCue[];
    said = saidLines(cues.map((cue) => ({ startTime: cue.startTime, text: cue.getCueAsHTML().textContent ?? '' })));
    track.oncuechange = () => {
      const active = [...(track.activeCues ?? [])] as VTTCue[];
      line = active
        .map((cue) => cue.getCueAsHTML().textContent ?? '')
        .join('\n')
        .trim();
    };
  };

  $effect(() => {
    void shown;
    readTrack();
  });

  let saved = 0;
  /** Where you stopped, so Carry on watching starts there; the end marks it watched. */
  const remember = async (watched = item.watched) => {
    const position = Math.round(at);
    if (!watched && Math.abs(position - saved) < 5) {
      return;
    }
    saved = position;
    try {
      const result = await updateMediaWatch({ assetId: item.assetId, mediaWatchUpdateDto: { watched, position } });
      onChange({ ...item, watched: result.watched, position: result.position });
    } catch {
      // Playback carries on; the position is only a convenience.
    }
  };

  const loaded = () => {
    length = video?.duration && Number.isFinite(video.duration) ? video.duration : 0;
    // FL-1901: a moment Library search found starts there; otherwise carry on where you stopped.
    const moment = videoSeek.take(item.assetId);
    if (video && moment !== null) {
      video.currentTime = moment;
    } else if (video && !item.watched && item.position > 0 && item.position < length - 5) {
      video.currentTime = item.position;
    }
    saved = item.position;
  };

  onDestroy(() => void remember());
</script>

<div class="cr-watch">
  <div class="cr-watch-main">
    <Button onclick={onClose}>
      <Icon icon={mdiArrowLeft} size="18" aria-hidden={true} />{creator.name}
    </Button>
    <div class="cr-player">
      <!-- svelte-ignore a11y_media_has_caption -->
      <video
        bind:this={video}
        src={getAssetPlaybackUrl({ id: item.assetId })}
        poster={creatorItemImage(item)}
        playsinline
        {autoplay}
        bind:currentTime={at}
        bind:paused
        onloadedmetadata={loaded}
        onpause={() => {
          // Ending also pauses: only the end's save, which marks it watched, should run.
          if (!video?.ended) {
            void remember();
          }
        }}
        onended={() => void remember(true).finally(() => onEnded?.())}
        onclick={() => (paused ? video?.play() : video?.pause())}
      >
        {#each item.captions as caption, index (index)}
          <track
            kind="captions"
            srclang={caption.language}
            label={languageName(caption.language)}
            src={creatorCaptionUrl(item, index)}
            onload={readTrack}
          />
        {/each}
      </video>
      {#if line && shown !== null}<p class="cr-caption">{line}</p>{/if}
      <div class="cr-controls">
        <button
          type="button"
          class="cr-control"
          aria-label={$t(paused ? 'play' : 'pause')}
          onclick={() => (paused ? video?.play() : video?.pause())}
        >
          <Icon icon={paused ? mdiPlay : mdiPause} size="22" aria-hidden={true} />
        </button>
        <span class="cr-time">{clock(at)} / {clock(duration)}</span>
        <div
          class="cr-scrub"
          role="slider"
          tabindex="0"
          aria-label={$t('frameleaf_creators_position')}
          aria-valuemin={0}
          aria-valuemax={Math.round(duration)}
          aria-valuenow={Math.round(at)}
          aria-valuetext={clock(at)}
          onkeydown={(event) => {
            const step = { ArrowLeft: -5, ArrowRight: 5 }[event.key];
            if (step) {
              event.preventDefault();
              seek((at + step) * 1000);
            }
          }}
        >
          {#each parts as part (part.startMs)}
            <button
              type="button"
              class="cr-scrub-part"
              tabindex="-1"
              style:flex-grow={Math.max(part.end - part.start, 0.001)}
              title={part.title}
              aria-label={part.title || clock(part.start)}
              onclick={(event) => {
                const box = event.currentTarget.getBoundingClientRect();
                const share = box.width > 0 ? (event.clientX - box.left) / box.width : 0;
                seek((part.start + share * (part.end - part.start)) * 1000);
              }}
            >
              <span style:width="{part.filled * 100}%"></span>
            </button>
          {/each}
        </div>
        {#if current}<span class="cr-chapter-now">{current.title}</span>{/if}
        <button
          type="button"
          class="cr-control"
          class:on={shown !== null}
          aria-pressed={shown !== null}
          aria-label={$t(shown === null ? 'frameleaf_creators_captions_on' : 'frameleaf_creators_captions_off')}
          disabled={item.captions.length === 0}
          onclick={() => (shown = shown === null ? preferred : null)}
        >
          <Icon icon={mdiClosedCaptionOutline} size="22" aria-hidden={true} />
        </button>
        <button
          type="button"
          class="cr-control"
          aria-label={$t('frameleaf_viewer_enter_fullscreen')}
          onclick={() => void video?.requestFullscreen?.()}
        >
          <Icon icon={mdiFullscreen} size="22" aria-hidden={true} />
        </button>
      </div>
    </div>
    <h1>{item.title}</h1>
    <div class="cr-watch-meta">
      <span class="cr-muted">{creator.name}{item.publishedAt ? ` · ${postedDate(item.publishedAt, $locale)}` : ''}</span
      >
      {#if item.captions.length > 0}
        <div class="cr-seg" role="radiogroup" aria-label={$t('frameleaf_creators_fact_captions')}>
          <label>
            <input type="radio" name="cr-cc" checked={shown === null} onchange={() => (shown = null)} />
            <span>{$t('frameleaf_creators_captions_none_shown')}</span>
          </label>
          {#each item.captions as caption, index (index)}
            <label>
              <input type="radio" name="cr-cc" checked={shown === index} onchange={() => (shown = index)} />
              <span>
                {caption.automatic
                  ? $t('frameleaf_creators_caption_automatic', { values: { language: languageName(caption.language) } })
                  : languageName(caption.language)}
              </span>
            </label>
          {/each}
        </div>
      {/if}
    </div>
    {#if item.captions.length === 0}
      <p class="cr-muted">{$t('frameleaf_creators_no_captions', { values: { name: site } })}</p>
    {/if}
  </div>
  <aside class="cr-watch-side" aria-label={$t('frameleaf_creators_chapters_and_said')}>
    <section>
      <h2>{$t('frameleaf_creators_fact_chapters')}</h2>
      {#if chapters.length > 0}
        <ol class="cr-chapters">
          {#each parts as part (part.startMs)}
            <li>
              <button
                type="button"
                class:on={current?.startMs === part.startMs}
                aria-current={current?.startMs === part.startMs ? 'true' : undefined}
                onclick={() => seek(part.startMs)}
              >
                <strong>{part.title}</strong>
                <small>{clock(part.start)} · {clock(part.end - part.start)}</small>
              </button>
            </li>
          {/each}
        </ol>
      {:else}
        <p class="cr-muted">{$t('frameleaf_creators_no_chapters')}</p>
      {/if}
    </section>
    {#if item.captions.length > 0}
      <section>
        <h2>{$t('frameleaf_creators_said')}</h2>
        <label class="cr-search cr-find">
          <Icon icon={mdiMagnify} size="16" aria-hidden={true} />
          <input
            type="search"
            placeholder={$t('frameleaf_creators_find_said')}
            aria-label={$t('frameleaf_creators_find_said')}
            bind:value={find}
          />
        </label>
        {#if words}
          <p class="cr-muted cr-found" role="status">
            {$t('frameleaf_creators_found_said', { values: { count: found.length } })}
          </p>
          <p class="cr-muted">{$t('frameleaf_creators_library_finds_said')}</p>
        {/if}
        <ol class="cr-said">
          {#each found as said_line, index (index)}
            {@const start = said_line.text.toLocaleLowerCase().indexOf(words.toLocaleLowerCase())}
            <li>
              <button
                type="button"
                class:on={chapterAt(said, at * 1000)?.startMs === said_line.startMs}
                onclick={() => seek(said_line.startMs)}
              >
                <span class="cr-said-time">{clock(said_line.startMs / 1000)}</span>
                <span>
                  {#if words && start >= 0}
                    {said_line.text.slice(0, start)}<mark>{said_line.text.slice(start, start + words.length)}</mark
                    >{said_line.text.slice(start + words.length)}
                  {:else}
                    {said_line.text}
                  {/if}
                </span>
              </button>
            </li>
          {/each}
        </ol>
      </section>
    {/if}
  </aside>
</div>
