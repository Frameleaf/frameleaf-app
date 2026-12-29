/**
 * Sync in the 2.0 photo editor (FL-2490): one photo's edits, or parts of them, onto others as a new version on each.
 * The server decides what may be changed (only the signed-in person's own photos, Locked ones only while Locked is
 * open); a photo it refuses, or whose picture was made elsewhere, is left as it is and counted.
 */
import {
  AssetDevelopRevisionKind,
  AssetTypeEnum,
  cancelAssetDevelopRender,
  getAssetDevelop,
  getAssetInfo,
  isHttpError,
  revertAssetDevelop,
} from '@frameleaf/sdk';
import type { Translations } from 'svelte-i18n';
import { aspectRatioValue, developSourceSize, fitCropRect, normalizeRect, paramsInGroup } from '$lib/frameleaf/develop';
import { saveDevelopVersion } from '$lib/frameleaf/develop-api';
import {
  clearEditorContinuity,
  readEditorContinuity,
  saveEditorContinuity,
  type EditorContinuity,
} from '$lib/frameleaf/editor-continuity';
import {
  draftBase,
  isRevisionBusy,
  normalizeRecipe,
  openingRecipe,
  sameRecipe,
  type EditorDraft,
  type EditorRecipe,
} from '$lib/frameleaf/editor-draft';
import { isRawName } from '$lib/frameleaf/library-care';
import { colourOf, withColour } from '$lib/frameleaf/photo-colour';
import { authManager } from '$lib/managers/auth-manager.svelte';

export type SyncGroupId = 'light' | 'color' | 'detail' | 'masks' | 'crop';
const params = (...groups: Parameters<typeof paramsInGroup>[0][]) =>
  groups.flatMap((group) => paramsInGroup(group).map(({ id }) => id));

export const SYNC_GROUPS: { id: SyncGroupId; label: Translations; keys: (keyof EditorRecipe)[] }[] = [
  { id: 'light', label: 'frameleaf_edit2_sync_light', keys: params('light') },
  { id: 'color', label: 'frameleaf_edit2_sync_color', keys: [...params('color'), 'preset', 'presetStrength'] },
  { id: 'detail', label: 'frameleaf_edit2_sync_detail', keys: params('effects', 'detail') },
  { id: 'masks', label: 'frameleaf_develop_sync_masks', keys: ['masks'] },
  {
    id: 'crop',
    label: 'frameleaf_edit2_sync_crop',
    keys: ['crop', 'aspect', 'straighten', 'perspective', 'rotation', 'flipHorizontal', 'flipVertical'],
  },
];

type Size = { w: number; h: number };

/** The crop as it was framed, on a photo of another size: a square stays square, as large and as far to the side. */
function cropFor({ crop, aspect, rotation }: EditorRecipe, from: Size, to: Size) {
  if (aspect === 'Free') {
    return crop;
  }
  const largest = ({ w, h }: Size) => {
    const [width, height] = rotation % 180 === 0 ? [w, h] : [h, w];
    return fitCropRect(aspectRatioValue(aspect, width, height), width, height);
  };
  const scale = Math.min(1, crop.w / largest(from).w);
  const next = largest(to);
  const w = next.w * scale;
  const h = next.h * scale;
  return normalizeRect({ x: crop.x + (crop.w - w) / 2, y: crop.y + (crop.h - h) / 2, w, h });
}

/** `target` with the chosen parts of `from`; everything else about it stays its own. */
export function syncRecipe(
  target: EditorRecipe,
  from: EditorRecipe,
  groups: readonly SyncGroupId[],
  sizes?: { from: Size; to: Size },
): EditorRecipe {
  const keys = SYNC_GROUPS.filter(({ id }) => groups.includes(id)).flatMap((group) => group.keys);
  const own = colourOf(target);
  const theirs = colourOf(from);
  return normalizeRecipe(
    {
      ...target,
      ...Object.fromEntries(keys.map((key) => [key, from[key]])),
      ...(sizes && groups.includes('crop') && { crop: cropFor(from, sizes.from, sizes.to) }),
      ...withColour(target.opaqueRecipe, {
        curve: groups.includes('light') ? theirs.curve : own.curve,
        hsl: groups.includes('color') ? theirs.hsl : own.hsl,
      }),
    },
    false,
  );
}

type Synced = {
  id: string;
  revisionId: string;
  revision: number;
  /** What the edits went onto; the original when absent. It may never have been finished. */
  previousId?: string;
  /** What was on show then; the original when absent. */
  shownId?: string;
  draft: EditorContinuity<EditorDraft> | null;
};

/** The renderers this editor writes for: an ordinary version and the HDR ones. */
const EDITABLE_VERSIONS = new Set([1, 3, 4, 5, 6]);

async function syncOne(
  id: string,
  from: EditorRecipe,
  groups: readonly SyncGroupId[],
  size?: Size,
): Promise<Synced | null> {
  const asset = await getAssetInfo({ id });
  if (
    asset.ownerId !== authManager.user.id ||
    asset.isTrashed ||
    asset.type !== AssetTypeEnum.Image ||
    isRawName(asset.originalFileName)
  ) {
    return null;
  }
  const develop = await getAssetDevelop({ id });
  // a version still being made is what the person last saved there, so it is what the edits land on
  const newest = [...develop.revisions].sort((a, b) => b.revision - a.revision)[0];
  const base =
    newest && isRevisionBusy(newest.status)
      ? newest
      : develop.revisions.find((revision) => revision.id === develop.currentRevisionId);
  if (base?.kind === AssetDevelopRevisionKind.External) {
    return null;
  }
  const saved = openingRecipe(
    base ? { currentRevisionId: base.id, revisions: [base] } : null,
    asset.imageEncoding?.dynamicRange === 'hdr',
  );
  if (!EDITABLE_VERSIONS.has(saved.version)) {
    return null;
  }
  // unsaved edits left on that photo go into the version, so they are not lost to it
  const kept = readEditorContinuity<EditorDraft>(id);
  const draft = kept?.base === draftBase(asset.ownerId, saved) ? kept : null;
  const next = syncRecipe(
    draft ? normalizeRecipe(draft.draft.recipe, false) : saved,
    from,
    groups,
    size && { from: size, to: developSourceSize(asset) },
  );
  if (sameRecipe(next, saved)) {
    return null;
  }
  const { revision } = await saveDevelopVersion(id, next, base?.id, develop.currentRevisionId ?? null);
  if (draft) {
    clearEditorContinuity(id);
  }
  return {
    id,
    revisionId: revision.id,
    revision: revision.revision,
    previousId: base?.id,
    shownId: develop.currentRevisionId ?? undefined,
    draft,
  };
}

/** `failed` photos can be tried again. `skipped` photos were left as they were: not the person's own, closed in Locked, or nothing to change. */
export async function syncEdits(
  ids: readonly string[],
  from: EditorRecipe,
  groups: readonly SyncGroupId[],
  /** The size of the photo the edits come from, so a framed crop keeps its shape on the others. */
  size?: Size,
) {
  const isCurrent = authManager.captureSession();
  const changed: Synced[] = [];
  const failed: string[] = [];
  // ponytail: one after another; a few at a time if long selections turn out slow
  for (const id of ids) {
    if (!isCurrent()) {
      break;
    }
    try {
      const one = await syncOne(id, from, groups, size);
      if (one) {
        changed.push(one);
      }
    } catch (error) {
      if (!(isHttpError(error) && [400, 403, 404, 409].includes(error.status))) {
        failed.push(id);
      }
    }
  }
  return { changed, failed, skipped: ids.length - changed.length - failed.length };
}

/**
 * Puts back what was on show before. Nothing is deleted: the synced versions stay in each photo's list. A photo counts
 * only when the server's answer shows it as it was, with no later version on it or on its way.
 */
export async function undoSync(changed: readonly Synced[]) {
  let undone = 0;
  for (const { id, revisionId, revision, previousId, shownId, draft } of changed) {
    const show = (target?: string) =>
      revertAssetDevelop({
        id,
        assetDevelopRevertDto: { ...(target && { revisionId: target }), onlyIfCurrent: [revisionId] },
      });
    try {
      // one that is not finished is stopped; one that is on show gives way
      await cancelAssetDevelopRender({ id, revisionId });
      const now = await show(previousId).catch((error: unknown) => {
        // what the edits went onto was never finished
        if (previousId === shownId || !isHttpError(error) || ![400, 404].includes(error.status)) {
          throw error;
        }
        return show(shownId);
      });
      const current = now.currentRevisionId ?? undefined;
      const later = now.revisions.some(
        (item) => item.revision > revision && (item.id === current || isRevisionBusy(item.status)),
      );
      if (later || ![previousId, shownId].includes(current)) {
        continue;
      }
      if (draft && !readEditorContinuity(id)) {
        saveEditorContinuity(draft);
      }
      undone++;
    } catch {
      // counted by the caller
    }
  }
  return undone;
}
