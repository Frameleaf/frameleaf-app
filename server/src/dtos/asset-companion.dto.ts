import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { ASSET_COMPANION_KINDS } from 'src/utils/asset-companion.js';

export class AssetCompanionParamDto extends createZodDto(
  z.object({ id: z.uuid(), kind: z.enum(ASSET_COMPANION_KINDS) }),
) {}

export class AssetCompanionFileResponseDto extends createZodDto(
  z
    .object({
      // a plain string, so a kind added later never breaks a client's generated enum
      kind: z.string().describe('ios-adjustment (Photos adjustment data, AAE) or ios-unadjusted (unedited original)'),
      fileName: z.string().describe('Suggested file name'),
      size: z.int().min(0).describe('Size in bytes'),
      checksum: z.string().describe('Base64 SHA-256 of the file'),
      createdAt: z.string().describe('When it was stored'),
    })
    .meta({ id: 'AssetCompanionFileResponseDto' }),
) {}
