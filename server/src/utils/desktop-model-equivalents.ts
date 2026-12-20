import { type RawBuilder, sql } from 'kysely';
import { type DesktopClipSpace, type DesktopClipSpaces, loadDesktopClipSpaces } from 'src/utils/desktop-clip-space.js';
import { type DesktopModelCatalogue, loadDesktopModelCatalogue } from 'src/utils/desktop-model-catalogue.js';
import { canonicalJson } from 'src/utils/object.js';

const signatures = new WeakMap<DesktopModelCatalogue, Map<string, string>>();
const spaceSignatures = new WeakMap<DesktopModelCatalogue, WeakMap<DesktopClipSpace, string>>();
/**
 * A desktop runtime revision gets model keys of its own, because a key covers the runtime's preprocessing
 * source. Two CLIP spaces are still the same embedding space when the release shows it: the same model
 * files and, for each request, the same answer to the same fixture. Vectors from either can share an index.
 */
const signature = (catalogue: DesktopModelCatalogue, key: string) => {
  let known = signatures.get(catalogue);
  if (!known) {
    // once for the whole catalogue: comparing every space with every other asks for each of these many times.
    // Reversed, so the first profile of a key that several providers or revisions share is the one kept.
    known = new Map(
      catalogue.profiles.toReversed().map((profile) => [
        profile.modelKey,
        canonicalJson({
          modelName: profile.modelName,
          snapshot: profile.modelSnapshotRevision,
          dimensions: profile.embeddingDimensions ?? null,
          entries: profile.spec.entries,
          models: profile.spec.models,
          fixture: profile.spec.fixtureSha256,
          expected: profile.spec.expectedOutput,
        }),
      ]),
    );
    signatures.set(catalogue, known);
  }
  return known.get(key);
};
const spaceSignature = (catalogue: DesktopModelCatalogue, space: DesktopClipSpace) => {
  const known = spaceSignatures.get(catalogue) ?? new WeakMap<DesktopClipSpace, string>();
  spaceSignatures.set(catalogue, known);
  let found = known.get(space);
  if (found === undefined) {
    found = canonicalJson(
      [space.visualModelKey, ...space.textModelKeys].map((key) => signature(catalogue, key) ?? key).sort(),
    );
    known.set(space, found);
  }
  return found;
};

/** Every released space that is the same embedding space as `space`, itself included. */
export const compatibleClipSpaces = (
  spaces: DesktopClipSpaces,
  catalogue: DesktopModelCatalogue,
  space: DesktopClipSpace,
): DesktopClipSpace[] => {
  const wanted = spaceSignature(catalogue, space);
  return spaces.spaces.filter((item) => item.spaceKey === space.spaceKey || spaceSignature(catalogue, item) === wanted);
};

let released: { catalogue: DesktopModelCatalogue; spaces: DesktopClipSpaces } | undefined;
const load = () => {
  released ??= { catalogue: loadDesktopModelCatalogue(), spaces: loadDesktopClipSpaces() };
  return released;
};

const equivalents = new Map<string, readonly string[]>();
/**
 * The keys a desktop may hold to run a task made for `modelKey`: the key itself and, for CLIP, the same
 * encoder (same request, same space) under other desktop runtime revisions. Face and OCR have one key.
 * Only known catalogue keys are cached so arbitrary inputs cannot grow the map unboundedly.
 */
export const equivalentDesktopModelKeys = (modelKey: string): readonly string[] => {
  const known = equivalents.get(modelKey);
  if (known) return known;
  const { catalogue, spaces } = load();
  const inCatalogue = catalogue.profiles.some((item) => item.modelKey === modelKey);
  let keys = [modelKey];
  if (inCatalogue && modelKey.startsWith('clip:')) {
    const own = signature(catalogue, modelKey);
    const space = spaces.spaces.find((item) => [item.visualModelKey, ...item.textModelKeys].includes(modelKey));
    if (own && space)
      keys = [
        ...new Set([
          modelKey,
          ...compatibleClipSpaces(spaces, catalogue, space)
            .flatMap((item) => [item.visualModelKey, ...item.textModelKeys])
            .filter((key) => signature(catalogue, key) === own),
        ]),
      ];
  } else if (inCatalogue && modelKey.startsWith('description:')) {
    const currentProfile = catalogue.profiles.find((item) => item.modelKey === modelKey);
    if (currentProfile)
      keys = [
        ...new Set([
          modelKey,
          ...catalogue.profiles
            .filter((item) => item.workload === 'description' && item.modelName === currentProfile.modelName)
            .map((item) => item.modelKey),
        ]),
      ];
  } else if (inCatalogue) {
    const currentProfile = catalogue.profiles.find((item) => item.modelKey === modelKey);
    if (
      currentProfile &&
      currentProfile.spec.protocolVersion === 3 &&
      currentProfile.workload !== 'face' &&
      currentProfile.workload !== 'ocr'
    ) {
      keys = [
        ...new Set([
          modelKey,
          ...catalogue.profiles
            .filter(
              (item) =>
                item.spec.protocolVersion === 3 &&
                item.workload === currentProfile.workload &&
                item.modelName === currentProfile.modelName,
            )
            .map((item) => item.modelKey),
        ]),
      ];
    }
  }
  const frozen = Object.freeze(keys);
  if (inCatalogue) equivalents.set(modelKey, frozen);
  return frozen;
};

let spaceOfKey: string | undefined;
/**
 * SQL for the embedding space a stored vector's producer key (`column`) stands for: one value for every key
 * of the same encoder, whichever runtime revision made the vector. Photos are compared by this, not by the
 * key itself, so vectors a library holds under two keys of one encoder still match each other.
 */
export const clipSpaceOf = (column: string): RawBuilder<string | null> => {
  if (spaceOfKey === undefined) {
    const { catalogue } = load();
    const map: Record<string, string> = {};
    for (const profile of catalogue.profiles) {
      if (profile.workload !== 'clip') continue;
      const first = [...equivalentDesktopModelKeys(profile.modelKey)].sort()[0];
      if (first !== profile.modelKey) map[profile.modelKey] = first;
    }
    spaceOfKey = JSON.stringify(map);
  }
  return sql<string | null>`coalesce(${spaceOfKey}::text::jsonb ->> ${sql.ref(column)}, ${sql.ref(column)})`;
};
