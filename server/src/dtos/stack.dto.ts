import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { Stack } from 'src/database.js';
import { AssetResponseSchema, mapAsset } from 'src/dtos/asset-response.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { getLockedOwnerId, isLockedAssetRow } from 'src/utils/locked-visibility.js';

// ============================================================================
// Stack Request & Response Schemas
// ============================================================================

const StackSearchSchema = z
  .object({
    primaryAssetId: z.uuidv4().optional().describe('Filter by primary asset ID'),
  })
  .meta({ id: 'StackSearchDto' });

const StackCreateSchema = z
  .object({
    assetIds: z.array(z.uuidv4()).min(2).describe('Asset IDs (first becomes primary, min 2)'),
  })
  .meta({ id: 'StackCreateDto' });

const StackUpdateSchema = z
  .object({
    primaryAssetId: z.uuidv4().optional().describe('Primary asset ID'),
  })
  .meta({ id: 'StackUpdateDto' });

const StackResponseSchema = z
  .object({
    id: z.uuidv4().describe('Stack ID'),
    primaryAssetId: z.uuidv4().describe('Primary asset ID'),
    assets: z.array(AssetResponseSchema),
    // Always emitted at runtime; kept optional in the schema for backward client compatibility.
    isAutomatic: z.boolean().optional().describe('Whether automatic burst stacking made this stack'),
  })
  .describe('Stack response')
  .meta({ id: 'StackResponseDto' });

// ============================================================================
// DTO Classes
// ============================================================================

export class StackSearchDto extends createZodDto(StackSearchSchema) {}
export class StackCreateDto extends createZodDto(StackCreateSchema) {}
export class StackUpdateDto extends createZodDto(StackUpdateSchema) {}
export class StackResponseDto extends createZodDto(StackResponseSchema) {}

// ============================================================================
// Mappers
// ============================================================================

function collectVisibleStackAssets(stack: Stack, auth?: AuthDto): Stack['assets'] {
  const elevatedOwnerId = auth ? getLockedOwnerId(auth) : undefined;
  const primaryAssets: Stack['assets'] = [];
  const memberAssets: Stack['assets'] = [];

  for (let i = 0; i < stack.assets.length; i++) {
    // Preserve sparse-array skipping semantics.
    if (!(i in stack.assets)) {
      continue;
    }

    const item = stack.assets[i];
    if (isLockedAssetRow(item) && item.ownerId !== elevatedOwnerId) {
      continue;
    }

    if (item.id === stack.primaryAssetId) {
      primaryAssets.push(item);
    } else {
      memberAssets.push(item);
    }
  }

  return [...primaryAssets, ...memberAssets];
}

export const mapStack = (stack: Stack, { auth }: { auth?: AuthDto }) => {
  const orderedAssets = collectVisibleStackAssets(stack, auth);

  return {
    id: stack.id,
    primaryAssetId: stack.primaryAssetId,
    assets: orderedAssets.map((asset) => mapAsset(asset, { auth })),
    isAutomatic: stack.isAutomatic ?? false,
  };
};
