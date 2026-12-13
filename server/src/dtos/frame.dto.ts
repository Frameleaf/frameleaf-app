import { createZodDto } from 'nestjs-zod';
import z from 'zod';

/** FL-815: how many photos one page of a frame feed holds. */
export const FRAME_FEED_PAGE_SIZE = 50;

const uuid = z.uuidv4();

/**
 * FL-815: what a frame shows. `highlights` is the whole library, best first; the rest narrow it to
 * memories, albums or people. A photo in any chosen source can show.
 */
export type FrameSources = {
  highlights: boolean;
  memories: boolean;
  albumIds: string[];
  personIds: string[];
};

export const defaultFrameSources = (): FrameSources => ({
  highlights: true,
  memories: false,
  albumIds: [],
  personIds: [],
});

const MAX_SOURCES = 50;

/** `highlights,memories,album:<id>,person:<id>` as `FrameSources`; nothing chosen means highlights. */
export const parseFrameSources = (value: string): FrameSources | undefined => {
  const sources: FrameSources = { highlights: false, memories: false, albumIds: [], personIds: [] };
  const tokens = value
    .split(',')
    .map((token) => token.trim())
    .filter(Boolean);
  if (tokens.length > MAX_SOURCES) {
    return undefined;
  }
  for (const token of tokens) {
    const [kind, id, ...rest] = token.split(':');
    if (rest.length > 0) {
      return undefined;
    }
    if (id === undefined && (kind === 'highlights' || kind === 'memories')) {
      sources[kind] = true;
    } else if (id !== undefined && (kind === 'album' || kind === 'person') && uuid.safeParse(id).success) {
      sources[kind === 'album' ? 'albumIds' : 'personIds'].push(id);
    } else {
      return undefined;
    }
  }
  return tokens.length === 0 ? defaultFrameSources() : sources;
};

const FrameFeedQuerySchema = z
  .object({
    cursor: z.string().max(512).optional().describe('`nextCursor` of the page before; leave out to start the feed'),
    sources: z
      .string()
      .max(4096)
      .optional()
      .describe(
        'What to show, comma separated: `highlights`, `memories`, `album:<album id>`, `person:<person id>`. A photo in any of them can show. Left out: what the household chose in frame settings.',
      ),
  })
  .meta({ id: 'FrameFeedQueryDto' });

const FrameItemSchema = z
  .object({
    assetId: z.uuidv4().describe('The photo'),
    width: z.int().min(0).describe('Width in pixels as displayed, 0 when unknown'),
    height: z.int().min(0).describe('Height in pixels as displayed, 0 when unknown'),
    takenAt: z.string().meta({ format: 'date-time' }).describe('When it was taken, in the local time of the photo'),
    caption: z.string().nullable().describe('Place and year, or the year alone'),
    isPortrait: z.boolean().describe('Taller than wide'),
    isFavorite: z.boolean().optional().describe('Whether the person the feed is for gave it their own heart'),
    reason: z
      .string()
      .optional()
      .describe('FL-858: why the photo was chosen, to show with the controls ("On this day, 3 years ago")'),
  })
  .meta({ id: 'FrameItemDto' });

const FrameFeedResponseSchema = z
  .object({
    items: z.array(FrameItemSchema),
    nextCursor: z
      .string()
      .nullable()
      .describe(
        'Pass as `cursor` for the next page. The feed starts over when it runs out; null only when it is empty',
      ),
  })
  .meta({ id: 'FrameFeedResponseDto' });

/** FL-858: how long a frame's pairing code works. */
export const FRAME_PAIR_MINUTES = 10;

/** FL-858: a household pairs at most this many frames. */
export const MAX_FRAMES = 10;

const frameKind = z
  .string()
  .trim()
  .max(40)
  .optional()
  .describe('What the frame is, as Settings lists it: free text such as `tablet`, `androidtv` or `browser`');

const FrameSourcesSchema = z
  .object({
    highlights: z.boolean().default(true).describe('The whole library, best first'),
    memories: z.boolean().default(true).describe('Photos in memories'),
    albumIds: z.array(uuid).max(MAX_SOURCES).default([]).describe('Albums'),
    personIds: z.array(uuid).max(MAX_SOURCES).default([]).describe('People'),
  })
  .meta({ id: 'FrameSourcesDto' });

const FramePairStartSchema = z.object({ kind: frameKind }).meta({ id: 'FramePairStartDto' });

const FramePairStartResponseSchema = z
  .object({
    code: z.string().describe('Six characters the frame shows; an adult types them into Settings'),
    pollId: z.string().describe('What the frame sends to `pair/poll`; keep it on the frame'),
    expiresAt: z.string().meta({ format: 'date-time' }).describe('When the code stops working'),
  })
  .meta({ id: 'FramePairStartResponseDto' });

const FramePairPollSchema = z.object({ pollId: z.string().min(1).max(128) }).meta({ id: 'FramePairPollDto' });

const FramePairPollResponseSchema = z
  .object({
    paired: z.boolean().describe('False while nobody has entered the code yet'),
    token: z
      .string()
      .nullable()
      .describe('The frame token, given once: send it as `x-frameleaf-frame-token`. Null while not paired'),
  })
  .meta({ id: 'FramePairPollResponseDto' });

const frameName = z.string().trim().min(1).max(40).describe('What the household calls this frame');
const pairCode = z.string().min(1).max(32);

const FramePairClaimSchema = z
  .object({
    code: pairCode.describe('The code the frame shows'),
    name: frameName.optional().describe('Left out, the frame is called "Frame" until it is renamed'),
    sources: FrameSourcesSchema.optional().describe('What this frame shows; left out, the household mix'),
  })
  .meta({ id: 'FramePairClaimDto' });

const FramePairOfferResponseSchema = z
  .object({
    offerId: z.uuidv4().describe('Poll `frames/pair/offer/{offerId}` to learn when the frame entered the code'),
    code: z.string().describe('Six characters to type, or scan, on the frame'),
    expiresAt: z.string().meta({ format: 'date-time' }).describe('When the code stops working'),
  })
  .meta({ id: 'FramePairOfferResponseDto' });

const FramePairRedeemSchema = z
  .object({
    code: pairCode.describe('The code Settings shows'),
    name: frameName.optional().describe('Left out, the frame is called "Frame" until it is renamed'),
    kind: frameKind,
  })
  .meta({ id: 'FramePairRedeemDto' });

const FramePairRedeemResponseSchema = z
  .object({ token: z.string().describe('The frame token: send it as `x-frameleaf-frame-token`') })
  .meta({ id: 'FramePairRedeemResponseDto' });

const FrameDeviceUpdateSchema = z
  .object({
    name: frameName.optional(),
    sources: FrameSourcesSchema.nullable().optional().describe('What this frame shows; null for the household mix'),
  })
  .meta({ id: 'FrameDeviceUpdateDto' });

const FrameDeviceSchema = z
  .object({
    id: z.uuidv4(),
    name: z.string(),
    kind: z.string().describe('What the frame said it is, empty when it did not say'),
    sources: FrameSourcesSchema.nullable().describe('What this frame shows; null when it shows the household mix'),
    pairedAt: z.string().meta({ format: 'date-time' }).nullable().describe('When it was paired'),
    pairedBy: z.object({ id: z.uuidv4(), name: z.string() }).describe('Who paired it: the frame shows their library'),
    lastSeenAt: z.string().meta({ format: 'date-time' }).nullable().describe('When the frame last asked for photos'),
  })
  .meta({ id: 'FrameDeviceDto' });

const FramePairOfferStatusSchema = z
  .object({
    status: z.string().describe('`pending` until the frame entered the code, then `paired`; `expired` once it ran out'),
    device: FrameDeviceSchema.nullable().describe('The paired frame, once `status` is `paired`'),
  })
  .meta({ id: 'FramePairOfferStatusDto' });

const FrameImageQuerySchema = z
  .object({
    size: z
      .enum(['preview', 'thumbnail'])
      .describe('`preview` fills a screen; `thumbnail` is small')
      .meta({ id: 'FrameImageSize' })
      .default('preview'),
  })
  .meta({ id: 'FrameImageQueryDto' });

/** FL-2021: how often a frame may change the photo, in seconds. */
export const FRAME_INTERVALS = [15, 30, 60, 300, 900, 3600, 86_400] as const;

const timeOfDay = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
  .describe('A time of day, `HH:MM` on a 24-hour clock');

const FrameSettingsSchema = z
  .object({
    sources: z
      .object({
        highlights: z.boolean().describe('The best recent photos of the library'),
        memories: z.boolean().describe('On this day in past years, trips and other memories'),
        albumIds: z.array(uuid).max(MAX_SOURCES).describe('Albums whose every photo can show'),
        personIds: z.array(uuid).max(MAX_SOURCES).describe('People to show more of'),
      })
      .meta({ id: 'FrameSettingsSourcesDto' }),
    skips: z
      .object({
        videos: z.boolean().describe('Leave out videos'),
        blurryAndNearCopies: z.boolean().describe('Leave out blurry photos and near-copies'),
        archived: z.boolean().describe('Leave out archived photos'),
        sharedWithYou: z.boolean().describe('Leave out photos someone else shared with the viewer'),
        unnamedPeople: z.boolean().describe('Leave out photos of people who have no name'),
      })
      .meta({ id: 'FrameSettingsSkipsDto' }),
    look: z
      .object({
        intervalSeconds: z
          .int()
          .refine((value) => (FRAME_INTERVALS as readonly number[]).includes(value), {
            message: `One of ${FRAME_INTERVALS.join(', ')}`,
          })
          .describe(`Seconds between photos: one of ${FRAME_INTERVALS.join(', ')}`),
        clock: z
          .enum(['off', 'time', 'timeAndDate'])
          .describe('A small clock on the photo')
          .meta({ id: 'FrameClockStyle' }),
        captions: z.boolean().describe('The place and the year under the photo'),
        twoUp: z.boolean().describe('Two upright photos side by side on a wide screen'),
        night: z
          .object({
            enabled: z.boolean(),
            from: timeOfDay,
            until: timeOfDay,
            mode: z
              .enum(['off', 'dim'])
              .describe('`off`: the screen sleeps with a faint clock; `dim`: much darker')
              .meta({ id: 'FrameNightMode' }),
          })
          .meta({ id: 'FrameSettingsNightDto' })
          .describe('Night hours, by each frame’s own clock'),
        depthMotion: z.boolean().describe('Gentle depth motion, where the device does not ask for reduced motion'),
      })
      .meta({ id: 'FrameSettingsLookDto' }),
  })
  .meta({ id: 'FrameSettingsDto' });

export type FrameSettings = z.infer<typeof FrameSettingsSchema>;

/** FL-2021: the household's frame settings before anyone changed them (owner decisions 6, 7, 8, 13 and 18). */
export const defaultFrameSettings = (): FrameSettings => ({
  sources: { highlights: true, memories: true, albumIds: [], personIds: [] },
  skips: { videos: true, blurryAndNearCopies: true, archived: true, sharedWithYou: false, unnamedPeople: false },
  look: {
    intervalSeconds: 60,
    clock: 'time',
    captions: true,
    twoUp: true,
    night: { enabled: true, from: '23:00', until: '07:00', mode: 'off' },
    depthMotion: true,
  },
});

type SavedFrameSettings = {
  sources?: Partial<FrameSettings['sources']>;
  skips?: Partial<FrameSettings['skips']>;
  look?: Partial<Omit<FrameSettings['look'], 'night'>> & { night?: Partial<FrameSettings['look']['night']> };
};

/** Saved settings over the defaults, so a value added later has its default until someone saves. */
export const mergeFrameSettings = (saved?: SavedFrameSettings | null): FrameSettings => {
  const defaults = defaultFrameSettings();
  return {
    sources: { ...defaults.sources, ...saved?.sources },
    skips: { ...defaults.skips, ...saved?.skips },
    look: {
      ...defaults.look,
      ...saved?.look,
      night: { ...defaults.look.night, ...saved?.look?.night },
    },
  };
};

export class FrameSettingsDto extends createZodDto(FrameSettingsSchema) {}
export class FrameSettingsLookDto extends createZodDto(FrameSettingsSchema.shape.look) {}
export class FrameSourcesDto extends createZodDto(FrameSourcesSchema) {}
export class FramePairStartDto extends createZodDto(FramePairStartSchema) {}
export class FramePairOfferResponseDto extends createZodDto(FramePairOfferResponseSchema) {}
export class FramePairOfferStatusDto extends createZodDto(FramePairOfferStatusSchema) {}
export class FramePairRedeemDto extends createZodDto(FramePairRedeemSchema) {}
export class FramePairRedeemResponseDto extends createZodDto(FramePairRedeemResponseSchema) {}
export class FramePairStartResponseDto extends createZodDto(FramePairStartResponseSchema) {}
export class FramePairPollDto extends createZodDto(FramePairPollSchema) {}
export class FramePairPollResponseDto extends createZodDto(FramePairPollResponseSchema) {}
export class FramePairClaimDto extends createZodDto(FramePairClaimSchema) {}
export class FrameDeviceUpdateDto extends createZodDto(FrameDeviceUpdateSchema) {}
export class FrameDeviceDto extends createZodDto(FrameDeviceSchema) {}
export class FrameImageQueryDto extends createZodDto(FrameImageQuerySchema) {}
export class FrameFeedQueryDto extends createZodDto(FrameFeedQuerySchema) {}
export class FrameItemDto extends createZodDto(FrameItemSchema) {}
export class FrameFeedResponseDto extends createZodDto(FrameFeedResponseSchema) {}
