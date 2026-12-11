/**
 * FL-848: how frame mode looks. The household Frames settings page (FL-858) will own these; until
 * it exists every frame uses the approved defaults (FL-812 mock, owner decisions 7, 8 and 18).
 */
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

/** The household's Frames settings page; frame settings controls stay hidden until there is one. */
export const FRAME_SETTINGS_URL: string | undefined = undefined;

/** The options for this frame. A settings endpoint plugs in here. */
export const loadFrameOptions = (): Promise<FrameOptions> => Promise.resolve({ ...DEFAULT_FRAME_OPTIONS });
