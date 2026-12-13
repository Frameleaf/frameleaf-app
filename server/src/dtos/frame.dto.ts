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
        'What to show, comma separated: `highlights` (the default), `memories`, `album:<album id>`, `person:<person id>`. A photo in any of them can show.',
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

export class FrameFeedQueryDto extends createZodDto(FrameFeedQuerySchema) {}
export class FrameItemDto extends createZodDto(FrameItemSchema) {}
export class FrameFeedResponseDto extends createZodDto(FrameFeedResponseSchema) {}
