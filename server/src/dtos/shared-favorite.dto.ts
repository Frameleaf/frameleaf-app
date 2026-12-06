import { createZodDto } from 'nestjs-zod';
import z from 'zod';

/**
 * FL-786: the caller's own hearts on items someone else owns, grouped by the shared space or album
 * the caller sees them through. `isSpace` is a plain flag rather than a kind, so no client meets a
 * new enum value.
 */
const SharedFavoriteGroupSchema = z
  .object({
    albumId: z.uuidv4().describe('The shared space or album the items are seen through'),
    name: z.string().describe('Its name'),
    isSpace: z.boolean().describe('True for a shared space, false for a shared album'),
    ownerId: z.uuidv4().describe('The person who shares it: the caller, for a space or album of their own'),
    ownerName: z.string().describe('Name of the person who shares it'),
    assetIds: z
      .array(z.uuidv4())
      .describe('The items hearted here, newest first. Each item is listed in one group only'),
  })
  .meta({ id: 'SharedFavoriteGroupDto' });

const SharedFavoritesResponseSchema = z
  .object({
    total: z.int().min(0).describe('How many different items the groups hold'),
    groups: z.array(SharedFavoriteGroupSchema).describe('Spaces first, then albums, each by name'),
  })
  .meta({ id: 'SharedFavoritesResponseDto' });

export class SharedFavoriteGroupDto extends createZodDto(SharedFavoriteGroupSchema) {}
export class SharedFavoritesResponseDto extends createZodDto(SharedFavoritesResponseSchema) {}
