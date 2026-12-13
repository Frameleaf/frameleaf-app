/** FL-2021: the frame settings and pairing calls of the Frames settings page, with the server's error code at hand. */
import {
  claimFramePairing,
  createFramePairOffer,
  getFrameDevices,
  getFramePairOffer,
  getFrameSettings,
  isHttpError,
  revokeFrameDevice,
  updateFrameDevice,
  updateFrameSettings,
  type FrameDeviceDto,
  type FrameSettingsDto,
} from '@frameleaf/sdk';

export type FrameSettings = FrameSettingsDto;
export type FrameDevice = FrameDeviceDto;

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

const request = async <T>(call: Promise<T>): Promise<T> => {
  try {
    return await call;
  } catch (error) {
    if (isHttpError(error)) {
      const { code, message } = (error.data ?? {}) as { code?: string; message?: string };
      throw new FramesApiError(error.status, code, typeof message === 'string' ? message : undefined);
    }
    throw error;
  }
};

export const framesApi = {
  getSettings: () => request(getFrameSettings()),
  updateSettings: (settings: FrameSettings) => request(updateFrameSettings({ frameSettingsDto: settings })),
  getDevices: () => request(getFrameDevices()),
  /** Without a name the server calls it Frame; it shows the household mix. */
  claim: (code: string, name?: string) =>
    request(claimFramePairing({ framePairClaimDto: { code, ...(name && { name }) } })),
  createOffer: () => request(createFramePairOffer()),
  getOffer: (id: string) => request(getFramePairOffer({ id })),
  rename: (id: string, name: string) => request(updateFrameDevice({ id, frameDeviceUpdateDto: { name } })),
  remove: (id: string) => request(revokeFrameDevice({ id })),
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
