/**
 * FL-2021: the frame settings and pairing calls of the Frames settings page.
 *
 * ponytail: the SDK has not been regenerated for `frames/settings`, `frames/devices` and `frames/pair/*` yet
 * (FL-858, FL-2021). These are typed after the server's DTOs and called the way the generated client calls
 * the API (its base URL, headers and fetch). Once `@frameleaf/sdk` has `getFrameSettings`,
 * `updateFrameSettings`, `getFrameDevices`, `claimFramePairing`, `createFramePairOffer`, `getFramePairOffer`,
 * `updateFrameDevice` and `revokeFrameDevice`, swap these for them.
 */
import { defaults } from '@frameleaf/sdk';

export type FrameSettingsSources = { highlights: boolean; memories: boolean; albumIds: string[]; personIds: string[] };
export type FrameSettingsSkips = {
  videos: boolean;
  blurryAndNearCopies: boolean;
  archived: boolean;
  sharedWithYou: boolean;
  unnamedPeople: boolean;
};
export type FrameClock = 'off' | 'time' | 'timeAndDate';
export type FrameNightMode = 'off' | 'dim';
export type FrameSettings = {
  sources: FrameSettingsSources;
  skips: FrameSettingsSkips;
  look: {
    intervalSeconds: number;
    clock: FrameClock;
    captions: boolean;
    twoUp: boolean;
    night: { enabled: boolean; from: string; until: string; mode: FrameNightMode };
    depthMotion: boolean;
  };
};

export type FrameDevice = {
  id: string;
  name: string;
  /** Free text the frame sent when it paired (`tablet`, `appletv`, `androidtv`, `browser`, `frame`); may be empty. */
  kind: string;
  sources: FrameSettingsSources | null;
  pairedAt: string | null;
  pairedBy: { id: string; name: string };
  lastSeenAt: string | null;
};

export type FramePairOffer = { offerId: string; code: string; expiresAt: string };
export type FramePairOfferStatus = { status: string; device: FrameDevice | null };

/** The server's answer to a call that did not work: its status and, where it sent one, its `code`. */
export class FramesApiError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
    message?: string,
  ) {
    super(message ?? `Request failed with ${status}`);
  }
}

const request = async <T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> => {
  const { baseUrl, fetch: send = fetch, headers } = defaults;
  const response = await send(`${baseUrl}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      ...(headers as Record<string, string>),
      ...(init.body !== undefined && { 'Content-Type': 'application/json' }),
    },
    ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
  });
  const text = await response.text();
  const data = text ? (JSON.parse(text) as unknown) : undefined;
  if (!response.ok) {
    const { code, message } = (data ?? {}) as { code?: string; message?: string };
    throw new FramesApiError(response.status, code, typeof message === 'string' ? message : undefined);
  }
  return data as T;
};

export const framesApi = {
  getSettings: () => request<FrameSettings>('/frames/settings'),
  updateSettings: (settings: FrameSettings) =>
    request<FrameSettings>('/frames/settings', { method: 'PUT', body: settings }),
  getDevices: () => request<FrameDevice[]>('/frames/devices'),
  /** Empty `sources`: the frame shows the household mix. */
  claim: (code: string, name?: string) =>
    request<FrameDevice>('/frames/pair/claim', { method: 'POST', body: { code, ...(!!name && { name }) } }),
  createOffer: () => request<FramePairOffer>('/frames/pair/offer', { method: 'POST' }),
  getOffer: (id: string) => request<FramePairOfferStatus>(`/frames/pair/offer/${encodeURIComponent(id)}`),
  rename: (id: string, name: string) =>
    request<FrameDevice>(`/frames/devices/${encodeURIComponent(id)}`, { method: 'PATCH', body: { name } }),
  remove: (id: string) => request<void>(`/frames/devices/${encodeURIComponent(id)}`, { method: 'DELETE' }),
};

/** Owner decision 19. */
export const FRAME_LIMIT = 10;
export const PAIR_CODE_LENGTH = 6;
export const PAIR_CODE_MINUTES = 10;
/** Letters and digits that can't be mistaken for one another across a room: no O, 0, I, 1 or L. */
export const PAIR_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
/** Where a frame opens Frameleaf to type a code: this server's own frame page. */
export const framePairAddress = (origin: string) => `${origin}/frame`;

export const normalizeCode = (text: string) => text.toUpperCase().replaceAll(/[^A-Z0-9]/g, '');
export const looksLikeCode = (text: string) => {
  const code = normalizeCode(text);
  return code.length === PAIR_CODE_LENGTH && [...code].every((letter) => PAIR_CODE_ALPHABET.includes(letter));
};

/** The seven choices of "Change the photo every" (owner decision 7). */
export const FRAME_INTERVALS = [15, 30, 60, 300, 900, 3600, 86_400] as const;

/** Frame kinds the list names; anything else reads as a frame. */
export const FRAME_KINDS = ['tablet', 'browser', 'appletv', 'androidtv', 'frame'] as const;
export type FrameKind = (typeof FRAME_KINDS)[number];
export const frameKind = (kind: string): FrameKind =>
  (FRAME_KINDS as readonly string[]).includes(kind) ? (kind as FrameKind) : 'frame';
