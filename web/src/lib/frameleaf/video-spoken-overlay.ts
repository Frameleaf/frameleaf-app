/**
 * Persistent preference for the on-video Spoken Words & Moments overlay.
 *
 * The info panel's Spoken Words / Moments section always stays visible; this setting controls only
 * the floating caption and clickable phrase-chip strip rendered over the video player, and is
 * remembered across every video and browser session.
 */

export const SPOKEN_OVERLAY_STORAGE_KEY = 'frameleaf.video.spokenOverlay';
export const SPOKEN_OVERLAY_EVENT = 'frameleaf:spoken-overlay-changed';

export type SpokenOverlayCue = {
  id: string;
  timeSeconds: number;
  label: string;
  quote: string;
  isMoment: boolean;
};

const defaultStorage = (): Storage | undefined => (typeof localStorage === 'undefined' ? undefined : localStorage);

export const readSpokenOverlayEnabled = (storage: Pick<Storage, 'getItem'> | undefined = defaultStorage()): boolean => {
  try {
    return storage?.getItem(SPOKEN_OVERLAY_STORAGE_KEY) !== 'off';
  } catch {
    return true;
  }
};

export const writeSpokenOverlayEnabled = (
  enabled: boolean,
  storage: Pick<Storage, 'setItem'> | undefined = defaultStorage(),
): void => {
  try {
    storage?.setItem(SPOKEN_OVERLAY_STORAGE_KEY, enabled ? 'on' : 'off');
  } catch {
    // Ignore storage failures in restricted browsing modes.
  }
  if (typeof dispatchEvent === 'function') {
    dispatchEvent(new CustomEvent<boolean>(SPOKEN_OVERLAY_EVENT, { detail: enabled }));
  }
};

export const formatCueTime = (seconds: number): string => {
  const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
};

type RawMoment = {
  id: string;
  timestampMs?: number | null;
  caption?: string | null;
  transcript?: string | null;
};

/**
 * Extracts up to 6 concise clickable overlay cues from a video's moments & transcript items.
 */
export const buildSpokenOverlayCues = (moments: readonly RawMoment[] | undefined): SpokenOverlayCue[] => {
  if (!moments?.length) {
    return [];
  }
  const cues: SpokenOverlayCue[] = [];
  for (const moment of moments) {
    const transcript = moment.transcript?.trim() ?? '';
    const caption = moment.caption?.trim() ?? '';
    if (!transcript && !caption) {
      continue;
    }
    const timeSeconds = Math.max(0, Math.round(((moment.timestampMs ?? 0) / 1000) * 10) / 10);
    const isMoment = !transcript && Boolean(caption);
    const rawText = transcript || caption;
    const label = rawText.length > 36 ? `${rawText.slice(0, 35).trimEnd()}…` : rawText;
    cues.push({
      id: moment.id,
      timeSeconds,
      label,
      quote: rawText,
      isMoment,
    });
    if (cues.length >= 6) {
      break;
    }
  }
  return cues.sort((a, b) => a.timeSeconds - b.timeSeconds);
};
