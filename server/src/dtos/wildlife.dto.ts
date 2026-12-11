import { createZodDto } from 'nestjs-zod';
import z from 'zod';

/** FL-1002 species tags. Names and groups are plain strings in responses (no enum), so a new group never breaks a native decoder. */

const WildlifeStatusSchema = z
  .object({
    enabled: z.boolean().describe('Name birds and wildlife is on for this server'),
    scope: z.string().describe('all or birds'),
    running: z.boolean().describe('Looking through photos already in the library'),
    checked: z.int().min(0),
    total: z.int().min(0),
    named: z.int().min(0).describe('Your photos with a wildlife name'),
    kinds: z.int().min(0).describe('Different names among your photos'),
  })
  .meta({ id: 'WildlifeStatusDto' });

const WildlifeCountSchema = z
  .object({ name: z.string(), group: z.string(), count: z.int().min(0) })
  .meta({ id: 'WildlifeCountDto' });

const WildlifeSummarySchema = z
  .object({
    groups: z.array(z.object({ group: z.string(), count: z.int().min(0) }).meta({ id: 'WildlifeGroupCountDto' })),
    species: z.array(WildlifeCountSchema).describe('Each name found among your photos, most photos first'),
  })
  .meta({ id: 'WildlifeSummaryDto' });

const WildlifeNameSchema = z.object({ name: z.string(), group: z.string() }).meta({ id: 'WildlifeNameDto' });

const WildlifeAssetSchema = z
  .object({
    name: z.string().nullable().describe('The wildlife name on this photo, if any'),
    group: z.string().nullable(),
    source: z.string().nullable().describe('auto (named by Frameleaf), user (you chose it) or none (you removed it)'),
    canEdit: z.boolean().describe('Only the owner corrects a name'),
  })
  .meta({ id: 'WildlifeAssetDto' });

const WildlifeAssetUpdateSchema = z
  .object({
    name: z.string().min(1).nullable().describe('A name from the list, or null: it isn’t wildlife, remove the name'),
  })
  .meta({ id: 'WildlifeAssetUpdateDto' });

const WildlifeAssetsQuerySchema = z
  .object({
    name: z.string().min(1).optional(),
    group: z.string().min(1).optional(),
    page: z.coerce.number().int().min(1).default(1),
    size: z.coerce.number().int().min(1).max(500).default(200),
  })
  .meta({ id: 'WildlifeAssetsQueryDto' });

const WildlifeAssetsPageSchema = z
  .object({ total: z.int().min(0), assetIds: z.array(z.string()), nextPage: z.int().nullable() })
  .meta({ id: 'WildlifeAssetsPageDto' });

export class WildlifeStatusDto extends createZodDto(WildlifeStatusSchema) {}
export class WildlifeSummaryDto extends createZodDto(WildlifeSummarySchema) {}
export class WildlifeNameDto extends createZodDto(WildlifeNameSchema) {}
export class WildlifeAssetDto extends createZodDto(WildlifeAssetSchema) {}
export class WildlifeAssetUpdateDto extends createZodDto(WildlifeAssetUpdateSchema) {}
export class WildlifeAssetsQueryDto extends createZodDto(WildlifeAssetsQuerySchema) {}
export class WildlifeAssetsPageDto extends createZodDto(WildlifeAssetsPageSchema) {}
