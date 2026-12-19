/**
 * FL-1051 / FL-1054 (epic FL-761, prototype `VideoUnderstanding.jsx`): what Frameleaf found reading a
 * video, the people through it and its scene chapters, shared by the player bar and the Info panel.
 * Times are milliseconds throughout.
 */
import {
  getVideoUnderstanding,
  nameVideoFace,
  retryVideoUnderstanding,
  updateVideoChapter,
  VideoUnderstandingState,
  type VideoChapterDto,
  type VideoFaceNameResponseDto,
  type VideoPersonDto,
  type VideoUnderstandingResponseDto,
} from '@frameleaf/sdk';
import { untrack } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { goto } from '$app/navigation';
import { inPlayedTime, keptMs, type PlayedPart } from '$lib/frameleaf/video-played-time';
import { videoSeek } from '$lib/frameleaf/video-seek.svelte';
import { currentUrlReplaceAssetId, VIEWER_MOMENT_PARAMS } from '$lib/utils/navigation';

/** Owner decision 1: chapters are made for videos of two minutes or more. */
export const MIN_CHAPTER_MS = 120_000;
/** Owner decision 10: previous chapter goes back a chapter only in the first three seconds of one. */
export const RESTART_WINDOW_MS = 3000;
/** Owner decision 6: time chips before "+n" in Info and on a person's video card. */
export const INFO_TIME_CHIPS = 5;
export const CARD_TIME_CHIPS = 2;

type Chapter = Pick<VideoChapterDto, 'startMs' | 'endMs'>;

/** The chapter playing at `ms`, or null with no chapters. */
export const chapterAt = <T extends Chapter>(chapters: T[], ms: number): T | null => {
  let found: T | null = null;
  for (const chapter of chapters) {
    if (chapter.startMs <= ms && ms < chapter.endMs) {
      found = chapter;
    }
  }
  const last = chapters.at(-1);
  return found ?? (last && ms >= last.endMs ? last : null);
};

/** Where the next chapter starts, or null on the last one. */
export const nextChapterStart = (chapters: Chapter[], ms: number): number | null =>
  chapters.find((chapter) => chapter.startMs > ms + 250)?.startMs ?? null;

/** The start of this chapter, or, in its first three seconds, of the one before (as music players do). */
export const previousChapterStart = (chapters: Chapter[], ms: number): number | null => {
  const current = chapterAt(chapters, ms);
  if (!current) {
    return chapters.length > 0 ? 0 : null;
  }
  if (ms - current.startMs > RESTART_WINDOW_MS) {
    return current.startMs;
  }
  const index = chapters.indexOf(current);
  return chapters[Math.max(0, index - 1)].startMs;
};

/** Whether the person is on screen at `ms`. */
export const presentAt = (person: Pick<VideoPersonDto, 'appearances'>, ms: number) =>
  person.appearances.some(({ startMs, endMs }) => startMs <= ms && ms <= endMs);

/** The first `max` times, and how many more there are: "0:12 · 1:40 · +3". */
export const timeChips = (times: number[], max: number) => ({
  shown: times.slice(0, max),
  more: Math.max(0, times.length - max),
});

/** One key for a person in a video: their own id, or the group of an unknown face. */
export const personKey = (person: Pick<VideoPersonDto, 'personId' | 'clusterKey'>) =>
  person.personId ?? `face:${person.clusterKey ?? ''}`;

/** The state to show: a server that does not read videos says "not read yet". */
export const shownState = (data: VideoUnderstandingResponseDto) =>
  data.enabled ? data.state : VideoUnderstandingState.Waiting;

/**
 * Read far enough to show people (and chapters, if any): ready, short, part way, or waiting for or failed at
 * another go with what an earlier read found still there.
 */
export const isRead = (data: VideoUnderstandingResponseDto) =>
  [VideoUnderstandingState.Ready, VideoUnderstandingState.Short, VideoUnderstandingState.Reading].includes(
    shownState(data),
  ) ||
  (data.enabled && (data.people.length > 0 || data.chapters.length > 0));

/** Reading is done with: nothing more will arrive unless asked to read it again. */
const isSettled = (data: VideoUnderstandingResponseDto) =>
  data.enabled && [VideoUnderstandingState.Ready, VideoUnderstandingState.Short].includes(data.state);

/** How often to look again while a video waits to be read or is being read, or null when it won't change. */
export const pollEvery = (data: VideoUnderstandingResponseDto): number | null => {
  if (!data.enabled) {
    return null;
  }
  if (data.state === VideoUnderstandingState.Reading) {
    return 15_000;
  }
  return data.state === VideoUnderstandingState.Waiting ? 60_000 : null;
};

const vttTime = (ms: number) => {
  const total = Math.max(0, Math.round(ms));
  const pad = (value: number, size = 2) => String(value).padStart(size, '0');
  return `${pad(Math.floor(total / 3_600_000))}:${pad(Math.floor((total % 3_600_000) / 60_000))}:${pad(
    Math.floor((total % 60_000) / 1000),
  )}.${pad(total % 1000, 3)}`;
};

/** A WebVTT chapters track, which media-chrome shows as the chapter title over the seek-bar thumbnail. */
export const chaptersToVtt = (chapters: Pick<VideoChapterDto, 'startMs' | 'endMs' | 'title'>[]) =>
  [
    'WEBVTT',
    '',
    ...chapters.flatMap((chapter) => [
      `${vttTime(chapter.startMs)} --> ${vttTime(chapter.endMs)}`,
      chapter.title.replaceAll('\n', ' '),
      '',
    ]),
  ].join('\n');

type Entry = { loading: boolean; failed: boolean; data?: VideoUnderstandingResponseDto };

class VideoUnderstandingStore {
  #entries = new SvelteMap<string, Entry>();
  /** The open video's playhead. */
  timeMs = $state(0);
  /** The person chosen in a video: a person id, or `face:<cluster>` for an unknown face. */
  chosen = $state<{ assetId: string; key: string } | null>(null);
  /** A face just named, for "Named X. Frameleaf will look for them in your other videos too." */
  named = $state<{ assetId: string; key: string; name: string } | null>(null);
  /** The open video when it plays an edited file: the parts of the original that file plays, null while not known. */
  #edited = $state.raw<{ assetId: string; parts: PlayedPart[] | null } | null>(null);
  #player: { assetId: string; seek: (ms: number) => void } | null = null;

  /** What was read, at the times the open player shows; without data while an edited file's times are not known. */
  entry(assetId: string): Entry | undefined {
    const entry = this.#entries.get(assetId);
    if (!entry?.data || this.#edited?.assetId !== assetId) {
      return entry;
    }
    const { parts } = this.#edited;
    return { ...entry, data: parts ? inPlayedTime(entry.data, parts) : undefined };
  }

  /** Where the open player shows a moment of the original; null when its edited file cut it away or cannot tell. */
  playedAt(assetId: string, ms: number): number | null {
    if (this.#edited?.assetId !== assetId) {
      return ms;
    }
    const { parts } = this.#edited;
    return parts && keptMs(parts, ms);
  }

  /** The open player plays an edited file made of these parts of the original. */
  playEdited(assetId: string, parts: PlayedPart[] | null) {
    const edited = { assetId, parts };
    this.#edited = edited;
    return () => {
      if (this.#edited === edited) {
        this.#edited = null;
      }
    };
  }

  /**
   * Loads a video's reading, again whenever it may have moved on (not settled as ready or short) or when
   * forced; safe to call from an effect.
   */
  async load(assetId: string, force = false) {
    const known = untrack(() => this.#entries.get(assetId));
    if (known && !force && (known.loading || (known.data && isSettled(known.data)))) {
      return;
    }
    this.#entries.set(assetId, { loading: true, failed: false, data: known?.data });
    try {
      const data = await getVideoUnderstanding({ id: assetId });
      this.#entries.set(assetId, { loading: false, failed: false, data });
    } catch {
      // the video still plays as usual; the sections stay away
      this.#entries.set(assetId, { loading: false, failed: true, data: known?.data });
    }
  }

  #replace(assetId: string, change: (data: VideoUnderstandingResponseDto) => VideoUnderstandingResponseDto) {
    const known = this.#entries.get(assetId);
    if (known?.data) {
      this.#entries.set(assetId, { ...known, data: change(known.data) });
    }
  }

  async retry(assetId: string) {
    const data = await retryVideoUnderstanding({ id: assetId });
    this.#entries.set(assetId, { loading: false, failed: false, data });
  }

  /** A title, or null to put Frameleaf's back. */
  async rename(assetId: string, chapterId: string, title: string | null) {
    const chapter = await updateVideoChapter({ id: assetId, chapterId, videoChapterUpdateDto: { title } });
    this.#replace(assetId, (data) => ({
      ...data,
      chapters: data.chapters.map((item) => (item.id === chapter.id ? chapter : item)),
    }));
  }

  async nameFace(assetId: string, clusterKey: string, who: { personId: string } | { name: string }) {
    const named: VideoFaceNameResponseDto = await nameVideoFace({
      id: assetId,
      videoFaceNameDto: { clusterKey, ...who },
    });
    this.#replace(assetId, (data) => {
      const people: VideoPersonDto[] = [];
      for (const person of data.people) {
        const entry =
          person.clusterKey === clusterKey && !person.personId
            ? { ...person, personId: named.personId, name: named.name, clusterKey: null }
            : person;
        const same = people.find((other) => other.personId && other.personId === entry.personId);
        if (same) {
          same.appearances = [...same.appearances, ...entry.appearances].sort((a, b) => a.startMs - b.startMs);
        } else {
          people.push({ ...entry });
        }
      }
      return { ...data, people };
    });
    // the person is now looked for in the owner's other videos, so what is kept for those is out of date
    for (const id of this.#entries.keys()) {
      if (id !== assetId) {
        this.#entries.delete(id);
      }
    }
    this.chosen = { assetId, key: named.personId };
    this.named = { assetId, key: named.personId, name: named.name };
    return named;
  }

  chosenIn(assetId: string): string | null {
    return this.chosen?.assetId === assetId ? this.chosen.key : null;
  }

  /** Chooses the person, or clears the choice with null; choosing the chosen one again clears it. */
  choose(assetId: string, key: string | null, toggle = false) {
    this.chosen = key && !(toggle && this.chosenIn(assetId) === key) ? { assetId, key } : null;
  }

  /** The open player answers seeks from the Info panel and the bar. */
  bindPlayer(assetId: string, seek: (ms: number) => void) {
    const player = { assetId, seek };
    this.#player = player;
    return () => {
      if (this.#player === player) {
        this.#player = null;
      }
      // a choice made in this video does not follow to the next one
      if (this.chosen?.assetId === assetId) {
        this.chosen = null;
      }
      if (this.named?.assetId === assetId) {
        this.named = null;
      }
    };
  }

  seek(assetId: string, ms: number) {
    if (this.#player?.assetId === assetId) {
      this.#player.seek(ms);
    }
  }
}

export const videoUnderstanding = new VideoUnderstandingStore();

/**
 * Opens a video at a moment with the person already chosen. The viewer's address carries both
 * (`?t=<seconds>&person=<id>`), so the link can be shared or reloaded.
 */
export const openVideoAt = async (assetId: string, ms: number, personId?: string | null) => {
  videoSeek.request(assetId, ms);
  videoUnderstanding.choose(assetId, personId ?? null);
  const [path, search = ''] = currentUrlReplaceAssetId(assetId).split('?', 2);
  const params = new URLSearchParams(search);
  params.set(VIEWER_MOMENT_PARAMS.time, String(Math.floor(ms / 1000)));
  if (personId) {
    params.set(VIEWER_MOMENT_PARAMS.person, personId);
  }
  await goto(`${path}?${params}`);
};
