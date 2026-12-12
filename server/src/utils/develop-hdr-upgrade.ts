import { BadRequestException } from '@nestjs/common';
import {
  AssetDevelopCleanupMethod,
  type AssetDevelopRecipe,
  HdrAssetDevelopRecipeSchema,
} from 'src/dtos/asset-develop.dto.js';
import { developEnvelope } from 'src/utils/develop-envelope.js';

/**
 * An SDR recipe (version 1) on an HDR photo renders as its HDR twin (version 6): the same edits, pinned to the
 * current HDR renderer. Only the fields the recipe names are carried, so a partial recipe stays partial. Left as
 * they are: a recipe with a motion key frame (its source is a frame of the clip, not the HDR
 * still), any other version, and any recipe on an SDR photo. Refused rather than flattened or weakened: a darktable
 * recipe (version 2), and Redact Clean Up, which the HDR renderer cannot do. An imported sidecar drops Redact instead
 * (`dropRedact`, owner 2026-12-12), since nobody is there to be told.
 */
export function hdrRecipeFor(
  recipe: AssetDevelopRecipe,
  hdrSource: boolean,
  { dropRedact = false } = {},
): AssetDevelopRecipe {
  if (!hdrSource) return recipe;
  if (recipe.version === 2)
    throw new BadRequestException('Darktable recipes are SDR; this HDR photo needs a current develop recipe');
  if (recipe.version !== 1) return recipe;
  const { version: _version, renderer: _renderer, keyFrame, ...carried } = recipe as Record<string, unknown>;
  if (keyFrame) return recipe;
  // A darktable replay renders RAW originals only, and an HDR photo is never RAW: the history stays with the
  // version under `unrendered`, where no renderer reads it, so the edits are kept without being applied.
  const imported = carried.imported as { darktable?: Record<string, unknown> } | undefined;
  if (imported?.darktable && typeof imported.darktable === 'object' && 'replay' in imported.darktable) {
    const { replay, ...darktable } = imported.darktable;
    carried.imported = { ...imported, darktable: { ...darktable, unrendered: replay } };
  }
  if (Array.isArray(carried.cleanup)) {
    const kept = carried.cleanup.filter(
      (operation) => (operation as { method?: unknown } | null)?.method !== AssetDevelopCleanupMethod.Redact,
    );
    if (kept.length !== carried.cleanup.length && !dropRedact)
      throw new BadRequestException('Redact is not available for HDR versions yet');
    carried.cleanup = kept;
  }
  const upgraded = {
    ...carried,
    version: 6,
    renderer: 'frameleaf-develop-hdr/4',
    hdr: { version: 4, intent: 'preserve', referenceWhite: 203, sdrToneMapper: 'libultrahdr/2.0.2-frameleaf.4' },
  };
  // Checked against the HDR contract, but returned as sent: parsing would fill every omitted field with its default.
  if (!HdrAssetDevelopRecipeSchema.safeParse(upgraded).success)
    throw new BadRequestException('This recipe cannot be carried to HDR; edit it in the current editor');
  return developEnvelope(upgraded);
}
