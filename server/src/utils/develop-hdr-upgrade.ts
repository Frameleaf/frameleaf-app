import { BadRequestException } from '@nestjs/common';
import {
  AssetDevelopCleanupMethod,
  type AssetDevelopRecipe,
  HdrAssetDevelopRecipeSchema,
  KnownAssetDevelopRecipeFields,
} from 'src/dtos/asset-develop.dto.js';
import { developEnvelope } from 'src/utils/develop-envelope.js';

// The HDR renderer has no motion keyframe, no Redact, and no darktable replay; every other field carries over unchanged.
const CARRIED_KEYS = Object.keys(KnownAssetDevelopRecipeFields.shape).filter((key) => key !== 'keyFrame');

/**
 * An SDR recipe (version 1) on an HDR photo renders as its HDR twin (version 6): the same edits, pinned to the
 * current HDR renderer. A darktable recipe (version 2) is SDR-only and has no twin, so it is refused on an HDR
 * photo rather than flattened. Any other recipe, and any recipe on an SDR photo, comes back unchanged.
 */
export function hdrRecipeFor(recipe: AssetDevelopRecipe, hdrSource: boolean): AssetDevelopRecipe {
  if (!hdrSource) return recipe;
  if (recipe.version === 2)
    throw new BadRequestException('Darktable recipes are SDR; this HDR photo needs a current develop recipe');
  if (recipe.version !== 1) return recipe;
  const source = recipe as Record<string, unknown>;
  const carried: Record<string, unknown> = {};
  for (const key of CARRIED_KEYS) if (key in source) carried[key] = source[key];
  // A darktable replay renders RAW originals only, and an HDR photo is never RAW: the history stays with the
  // version under `unrendered`, where no renderer reads it, so the edits are kept without being applied.
  const imported = carried.imported as { darktable?: Record<string, unknown> } | undefined;
  if (imported?.darktable && typeof imported.darktable === 'object' && 'replay' in imported.darktable) {
    const { replay, ...darktable } = imported.darktable;
    carried.imported = { ...imported, darktable: { ...darktable, unrendered: replay } };
  }
  if (Array.isArray(carried.cleanup))
    carried.cleanup = carried.cleanup.filter(
      (operation) => (operation as { method?: unknown } | null)?.method !== AssetDevelopCleanupMethod.Redact,
    );
  const parsed = HdrAssetDevelopRecipeSchema.safeParse({
    ...carried,
    version: 6,
    renderer: 'frameleaf-develop-hdr/4',
    hdr: { version: 4, intent: 'preserve', referenceWhite: 203, sdrToneMapper: 'libultrahdr/2.0.2-frameleaf.4' },
  });
  if (!parsed.success)
    throw new BadRequestException('This recipe cannot be carried to HDR; edit it in the current editor');
  return developEnvelope(parsed.data);
}
