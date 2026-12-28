<script lang="ts">
  /**
   * Info for a video (FL-1051, FL-1054; prototype `VideoUnderstandingInfo`). Read, or part way: "People
   * in this video" (in place of the photo People section, owner decision 5) and "Chapters". Not read
   * yet or couldn't be read: one "People and chapters" section saying so, with Try again for anyone
   * who can edit the video (decision 14).
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import TimeChips from '$lib/components/frameleaf/video-understanding/TimeChips.svelte';
  import VideoChapterRow from '$lib/components/frameleaf/video-understanding/VideoChapterRow.svelte';
  import VideoNameFace from '$lib/components/frameleaf/video-understanding/VideoNameFace.svelte';
  import VideoPersonFace from '$lib/components/frameleaf/video-understanding/VideoPersonFace.svelte';
  import { formatMomentTime } from '$lib/frameleaf/enrichment';
  import {
    chapterAt,
    INFO_TIME_CHIPS,
    isRead,
    MIN_CHAPTER_MS,
    personKey,
    shownState,
    videoUnderstanding,
  } from '$lib/frameleaf/video-understanding.svelte';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { handleError } from '$lib/utils/handle-error';
  import { VideoUnderstandingState, type VideoPersonDto, type VideoUnderstandingResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiAlertCircleOutline, mdiClockOutline, mdiRefresh } from '@mdi/js';
  import { t } from 'svelte-i18n';

  type Props = {
    assetId: string;
    data: VideoUnderstandingResponseDto;
    canEdit: boolean;
    /** 2.0 has one People and Pets section, so it asks for the people and for the rest apart. */
    part?: 'people' | 'rest';
  };

  let { assetId, data, canEdit, part }: Props = $props();

  const shown = $derived(shownState(data));
  const reading = $derived(shown === VideoUnderstandingState.Reading);
  const playing = $derived(chapterAt(data.chapters, videoUnderstanding.timeMs));
  const chosenKey = $derived(videoUnderstanding.chosenIn(assetId));
  const named = $derived(videoUnderstanding.named?.assetId === assetId ? videoUnderstanding.named : null);

  let chaptersSection = $state<HTMLElement>();
  $effect(() => {
    if (assetViewerManager.focusRequest === 'chapters' && chaptersSection) {
      chaptersSection.scrollIntoView({ block: 'start' });
      assetViewerManager.focusRequest = null;
    }
  });

  const seek = (ms: number, person?: VideoPersonDto) => {
    if (person) {
      videoUnderstanding.choose(assetId, personKey(person));
    }
    videoUnderstanding.seek(assetId, ms);
  };

  let retrying = $state(false);
  const retry = async () => {
    retrying = true;
    try {
      await videoUnderstanding.retry(assetId);
    } catch (error) {
      handleError(error, $t('frameleaf_video_retry_failed'));
    } finally {
      retrying = false;
    }
  };

  const timesAt = (count: number) => $t('frameleaf_video_appears_times_at', { values: { count } });
</script>

{#snippet peopleInVideo()}
  {#if data.people.length > 0}
    <ul class="people">
      {#each data.people as person (personKey(person))}
        {@const key = personKey(person)}
        <li class:is-selected={chosenKey === key}>
          <div class="person-head">
            <button
              type="button"
              class="pick"
              aria-pressed={chosenKey === key}
              title={$t('frameleaf_video_show_on_seek_bar')}
              onclick={() => videoUnderstanding.choose(assetId, key, true)}
            >
              <VideoPersonFace {person} size={40} />
              <span>
                <strong>{person.name || $t('frameleaf_video_who_is_this')}</strong>
                <small>{timesAt(person.appearances.length)}</small>
              </span>
            </button>
          </div>
          <div class="indent">
            <TimeChips
              times={person.appearances.map((appearance) => appearance.startMs)}
              max={INFO_TIME_CHIPS}
              onpick={(ms) => seek(ms, person)}
            />
          </div>
          {#if !person.personId && person.clusterKey && canEdit}
            <div class="indent"><VideoNameFace {assetId} clusterKey={person.clusterKey} /></div>
          {/if}
          {#if named?.key === key}
            <p class="quiet indent" role="status">{$t('frameleaf_video_named', { values: { name: named.name } })}</p>
          {/if}
        </li>
      {/each}
    </ul>
  {:else}
    <p class="quiet">{$t(reading ? 'frameleaf_video_no_people_yet' : 'frameleaf_video_no_people')}</p>
  {/if}
{/snippet}

{#if part !== 'people' && (shown === VideoUnderstandingState.Waiting || shown === VideoUnderstandingState.Failed)}
  <section aria-label={$t('frameleaf_video_people_and_chapters')}>
    <div class="fl-info-heading-row">
      <h3 class="fl-info-heading">{$t('frameleaf_video_people_and_chapters')}</h3>
    </div>
    <div class="status">
      <Icon
        icon={shown === VideoUnderstandingState.Waiting ? mdiClockOutline : mdiAlertCircleOutline}
        size="20"
        aria-hidden
      />
      <div>
        {#if shown === VideoUnderstandingState.Waiting}
          <strong>{$t('frameleaf_video_not_read_yet')}</strong>
          <p>{$t('frameleaf_video_not_read_yet_body')}</p>
        {:else}
          <strong>{$t('frameleaf_video_could_not_read')}</strong>
          <p>{$t('frameleaf_video_could_not_read_body')}</p>
          {#if canEdit}
            <Button disabled={retrying} onclick={() => void retry()}>
              <Icon icon={mdiRefresh} size="16" aria-hidden />
              {$t('frameleaf_video_try_again')}
            </Button>
          {/if}
        {/if}
      </div>
    </div>
  </section>
{/if}
{#if isRead(data)}
  {#if reading && part !== 'people'}
    <section aria-label={$t('frameleaf_video_reading_this')}>
      <div class="reading" role="status">
        <span class="reading-head">
          <strong>{$t('frameleaf_video_reading_this')}</strong>
          <span>{Math.round(data.progress * 100)}%</span>
        </span>
        <span class="progress"><span style:width="{data.progress * 100}%"></span></span>
        <p>
          {$t('frameleaf_video_read_up_to', {
            values: { read: formatMomentTime(data.readUpToMs ?? 0), length: formatMomentTime(data.durationMs) },
          })}
        </p>
      </div>
    </section>
  {/if}

  {#if part === 'people'}
    {#if data.people.length > 0 || reading}
      {@render peopleInVideo()}
    {/if}
  {:else if !part}
    <section aria-label={$t('frameleaf_video_people_in_video')}>
      <div class="fl-info-heading-row">
        <h3 class="fl-info-heading">
          {$t('frameleaf_video_people_in_video')}
          {#if data.people.length > 0}<span class="count">{data.people.length}</span>{/if}
        </h3>
      </div>
      {@render peopleInVideo()}
    </section>
  {/if}

  <!-- A read video with no chapters has no Chapters section; reading shows that more are coming. -->
  {#if part !== 'people' && (shown === VideoUnderstandingState.Short || reading || data.chapters.length > 0)}
    <section aria-label={$t('frameleaf_video_chapters')} bind:this={chaptersSection}>
      <div class="fl-info-heading-row">
        <h3 class="fl-info-heading">
          {$t('frameleaf_video_chapters')}
          {#if data.chapters.length > 0}<span class="count">{data.chapters.length}</span>{/if}
        </h3>
      </div>
      {#if shown === VideoUnderstandingState.Short}
        <p class="quiet">
          {$t('frameleaf_video_chapters_short', {
            values: { minutes: MIN_CHAPTER_MS / 60_000, length: formatMomentTime(data.durationMs) },
          })}
        </p>
      {:else}
        {#if data.chapters.length > 0}
          <ol class="chapters">
            {#each data.chapters as chapter (chapter.id)}
              <VideoChapterRow
                {assetId}
                {chapter}
                playing={playing?.id === chapter.id}
                canRename={canEdit}
                onseek={(ms) => seek(ms)}
              />
            {/each}
          </ol>
        {/if}
        <p class="quiet footer">
          {$t(reading ? 'frameleaf_video_chapters_more_coming' : 'frameleaf_video_chapters_footer')}
        </p>
      {/if}
    </section>
  {/if}
{/if}

<style>
  .count {
    margin-inline-start: var(--fl-space-1);
    padding: 0 var(--fl-space-2);
    border-radius: var(--fl-radius-pill);
    background: var(--fl-viewer-raised);
    color: var(--fl-viewer-text);
    letter-spacing: 0;
  }
  .people,
  .chapters {
    display: grid;
    gap: var(--fl-space-3);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .people > li {
    display: grid;
    gap: var(--fl-space-2);
    margin-inline: calc(var(--fl-space-2) * -1);
    padding: var(--fl-space-2);
    border-radius: var(--fl-radius-card);
  }
  .people > li.is-selected {
    background: var(--fl-accent-soft);
  }
  .person-head {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
  }
  .pick {
    display: flex;
    flex: 1;
    align-items: center;
    gap: var(--fl-space-3);
    min-width: 0;
    padding: 0;
    border: 0;
    border-radius: var(--fl-radius-control);
    background: transparent;
    color: var(--fl-viewer-text);
    font: inherit;
    text-align: start;
    cursor: pointer;
  }
  .pick:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .pick > span {
    display: grid;
    gap: var(--fl-space-half);
    min-width: 0;
  }
  .pick strong {
    font-weight: 600;
  }
  .pick small {
    color: var(--fl-viewer-muted);
    font-size: var(--fl-font-small);
  }
  .indent {
    padding-inline-start: 52px; /* fl-tokens-allow: lines up past the face */
  }
  .quiet {
    margin: 0;
    color: var(--fl-viewer-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  .footer {
    margin-top: var(--fl-space-3);
  }
  .status {
    display: flex;
    align-items: flex-start;
    gap: var(--fl-space-3);
    color: var(--fl-viewer-muted);
  }
  .status > :global(svg) {
    flex: none;
    margin-top: 1px; /* fl-tokens-allow: lines the icon up with the first line of text */
  }
  .status > div {
    display: grid;
    gap: var(--fl-space-2);
    justify-items: start;
  }
  .status strong {
    color: var(--fl-viewer-text);
    font-weight: 600;
  }
  .status p,
  .reading p {
    margin: 0;
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  .reading {
    display: grid;
    gap: var(--fl-space-2);
    color: var(--fl-viewer-muted);
  }
  .reading-head {
    display: flex;
    justify-content: space-between;
    gap: var(--fl-space-3);
    font-variant-numeric: tabular-nums;
  }
  .reading-head strong {
    color: var(--fl-viewer-text);
    font-weight: 600;
  }
  .progress {
    display: block;
    height: 4px;
    overflow: hidden;
    border-radius: var(--fl-radius-pill);
    background: var(--fl-viewer-raised);
  }
  .progress > span {
    display: block;
    height: 100%;
    border-radius: inherit;
    background: var(--fl-accent);
  }
</style>
