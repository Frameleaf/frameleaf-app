import { FrameClockStyle, FrameNightMode, getFrameSettings, getPairedFrameLook } from '@frameleaf/sdk';
import { commandCenterUrl } from '$lib/frameleaf/settings-areas';

/** FL-848: how frame mode looks, from the household's Frames settings (FL-2021). */
export type FrameClock = 'off' | 'time' | 'date';

export type FrameOptions = {
  /** Seconds each photo stays on screen. */
  intervalSeconds: number;
  clock: FrameClock;
  captions: boolean;
  /** Two upright photos side by side on a wide screen. */
  twoUp: boolean;
  night: boolean;
  /** Night hours as HH:MM by the device clock; they may run past midnight. */
  nightFrom: string;
  nightTo: string;
  /** `sleep` turns the screen off (a faint clock), `dim` darkens the photos. */
  nightStyle: 'sleep' | 'dim';
  /** Gentle depth motion; drawn by FL-1029. */
  depth: boolean;
};

export const DEFAULT_FRAME_OPTIONS: FrameOptions = {
  intervalSeconds: 60,
  clock: 'time',
  captions: true,
  twoUp: true,
  night: true,
  nightFrom: '23:00',
  nightTo: '07:00',
  nightStyle: 'sleep',
  depth: true,
};

/** The household's Frames settings page (FL-2021). */
export const FRAME_SETTINGS_URL: string | undefined = commandCenterUrl('sharing', 'frames');

/** Photos wait for the settings this long; then the frame starts with the defaults. */
const SETTINGS_TIMEOUT_MS = 5000;

const CLOCKS: Record<FrameClockStyle, FrameClock> = {
  [FrameClockStyle.Off]: 'off',
  [FrameClockStyle.Time]: 'time',
  [FrameClockStyle.TimeAndDate]: 'date',
};

/**
 * How the household set its frames to look, asked with a paired frame's token; `fallback` when the server can't
 * say, which `onError` hears about.
 */
export const loadFrameOptions = async (
  token?: string,
  fallback = DEFAULT_FRAME_OPTIONS,
  onError?: (error: unknown) => void,
): Promise<FrameOptions> => {
  try {
    const signal = AbortSignal.timeout(SETTINGS_TIMEOUT_MS);
    const look = token
      ? await getPairedFrameLook({ xFrameleafFrameToken: token }, { signal })
      : (await getFrameSettings({ signal })).look;
    return {
      intervalSeconds: look.intervalSeconds,
      clock: CLOCKS[look.clock],
      captions: look.captions,
      twoUp: look.twoUp,
      night: look.night.enabled,
      nightFrom: look.night.from,
      nightTo: look.night.until,
      nightStyle: look.night.mode === FrameNightMode.Dim ? 'dim' : 'sleep',
      depth: look.depthMotion,
    };
  } catch (error) {
    onError?.(error);
    return { ...fallback };
  }
};
