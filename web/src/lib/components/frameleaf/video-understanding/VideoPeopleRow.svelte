<script lang="ts">
  /**
   * On the player bar, desktop only (owner decision 4, prototype `VuPeopleRow`): "In this video" and
   * a rounded-square face per person, brighter while they are on screen (decision 15). Pressing a
   * face chooses the person and opens a small panel with every time they appear; a face with no
   * name offers "Add a name".
   */
  import TimeChips from '$lib/components/frameleaf/video-understanding/TimeChips.svelte';
  import VideoNameFace from '$lib/components/frameleaf/video-understanding/VideoNameFace.svelte';
  import VideoPersonFace from '$lib/components/frameleaf/video-understanding/VideoPersonFace.svelte';
  import { personKey, presentAt, videoUnderstanding } from '$lib/frameleaf/video-understanding.svelte';
  import type { VideoPersonDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiClose } from '@mdi/js';
  import { t } from 'svelte-i18n';

  type Props = {
    assetId: string;
    people: VideoPersonDto[];
    timeMs: number;
    canEdit: boolean;
    onseek: (ms: number) => void;
  };

  let { assetId, people, timeMs, canEdit, onseek }: Props = $props();

  const chosenKey = $derived(videoUnderstanding.chosenIn(assetId));
  const chosen = $derived(people.find((person) => personKey(person) === chosenKey) ?? null);
  const named = $derived(
    videoUnderstanding.named?.assetId === assetId && videoUnderstanding.named.key === chosenKey
      ? videoUnderstanding.named.name
      : null,
  );
  const nameOf = (person: VideoPersonDto) => person.name || $t('frameleaf_video_who_is_this');
  const timesLabel = (count: number) => $t('frameleaf_video_appears_times_here', { values: { count } });
</script>

{#if people.length > 0}
  <div class="row" role="group" aria-label={$t('frameleaf_video_people_in_video')}>
    <span class="caption">{$t('frameleaf_video_in_this_video')}</span>
    {#each people as person (personKey(person))}
      {@const key = personKey(person)}
      <button
        type="button"
        class="face"
        class:is-on={chosenKey === key}
        class:is-present={presentAt(person, timeMs)}
        aria-pressed={chosenKey === key}
        aria-label="{nameOf(person)}. {timesLabel(person.appearances.length)}"
        title={nameOf(person)}
        onclick={() => videoUnderstanding.choose(assetId, key, true)}
      >
        <VideoPersonFace {person} size={30} />
        {#if !person.personId}<span class="badge" aria-hidden="true">?</span>{/if}
      </button>
    {/each}
    {#if chosen}
      <div class="popover" role="dialog" aria-label={nameOf(chosen)}>
        <header>
          <VideoPersonFace person={chosen} size={44} />
          <span>
            <strong>{nameOf(chosen)}</strong>
            <small>{timesLabel(chosen.appearances.length)}</small>
          </span>
          <button
            type="button"
            class="close"
            aria-label={$t('close')}
            onclick={() => videoUnderstanding.choose(assetId, null)}
          >
            <Icon icon={mdiClose} size="16" aria-hidden />
          </button>
        </header>
        <div class="times">
          <small>{$t('frameleaf_video_appears_at')}</small>
          <TimeChips times={chosen.appearances.map((appearance) => appearance.startMs)} onpick={onseek} />
        </div>
        {#if !chosen.personId && chosen.clusterKey && canEdit}
          <VideoNameFace {assetId} clusterKey={chosen.clusterKey} />
        {/if}
        {#if named}
          <p class="named" role="status">{$t('frameleaf_video_named', { values: { name: named } })}</p>
        {/if}
      </div>
    {/if}
  </div>
{/if}

<style>
  .row {
    --vu-text: var(--fl-viewer-text);
    --vu-muted: var(--fl-viewer-muted);
    --vu-line: var(--fl-viewer-border);
    --vu-raised: var(--fl-viewer-raised);
    position: relative;
    display: flex;
    flex: none;
    align-items: center;
    gap: var(--fl-space-2);
    margin-inline-end: var(--fl-space-2);
  }
  .caption {
    margin-inline-end: var(--fl-space-1);
    color: var(--fl-viewer-text);
    font-size: var(--fl-font-small);
    opacity: 0.75;
    white-space: nowrap;
  }
  .face {
    position: relative;
    display: grid;
    place-items: center;
    width: 38px;
    height: 38px;
    padding: 0;
    border: 2px solid transparent;
    border-radius: var(--fl-radius-card);
    background: transparent;
    cursor: pointer;
    opacity: 0.7;
    transition:
      opacity var(--fl-motion-fast) var(--fl-ease),
      border-color var(--fl-motion-fast) var(--fl-ease);
  }
  /* Brighter while that person is on screen. */
  .face.is-present,
  .face:hover,
  .face.is-on {
    opacity: 1;
  }
  .face.is-on {
    border-color: var(--fl-accent);
  }
  .face:focus-visible,
  .close:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .badge {
    position: absolute;
    right: -2px;
    bottom: -2px;
    display: grid;
    place-items: center;
    width: 16px;
    height: 16px;
    border-radius: var(--fl-radius-xs);
    background: var(--fl-warning);
    color: #000; /* fl-tokens-allow: dark text on the warning colour, in either theme */
    font-size: var(--fl-font-micro);
    font-weight: 600;
    line-height: 1;
  }
  .popover {
    position: absolute;
    right: 0;
    bottom: calc(100% + var(--fl-space-4));
    z-index: 3;
    display: grid;
    gap: var(--fl-space-3);
    width: 320px;
    padding: var(--fl-space-4);
    border: 1px solid var(--fl-viewer-border);
    border-radius: var(--fl-radius-card);
    background: var(--fl-viewer-panel);
    color: var(--fl-viewer-text);
    box-shadow: 0 12px 32px rgb(0 0 0 / 50%);
  }
  .popover header {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
  }
  .popover header > span {
    display: grid;
    flex: 1;
    gap: var(--fl-space-half);
    min-width: 0;
  }
  .popover strong {
    font-weight: 600;
  }
  .popover small {
    color: var(--fl-viewer-muted);
    font-size: var(--fl-font-small);
  }
  .times {
    display: grid;
    gap: var(--fl-space-2);
  }
  .close {
    display: grid;
    flex: none;
    place-items: center;
    width: 32px;
    height: 32px;
    border: 0;
    border-radius: var(--fl-radius-control);
    background: transparent;
    color: var(--fl-viewer-muted);
    cursor: pointer;
  }
  .close:hover {
    background: var(--fl-viewer-raised);
    color: var(--fl-viewer-text);
  }
  .named {
    margin: 0;
    color: var(--fl-viewer-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  /* Phones show the people in Info instead. */
  @media (max-width: 700px) {
    .row {
      display: none;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .face {
      transition: none;
    }
  }
</style>
