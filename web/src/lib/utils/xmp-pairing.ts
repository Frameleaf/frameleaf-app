const droppedPaths = new WeakMap<File, string>();
export const rememberDroppedPath = (file: File, fullPath: string) => {
  if (fullPath) {
    droppedPaths.set(file, fullPath.replace(/^\//, ''));
  }
};
export const uploadRelativePath = (file: File) => file.webkitRelativePath || droppedPaths.get(file) || '';

const isXmp = (file: File) => /\.xmp$/i.test(file.name);

export const pairXmpSidecars = (files: File[], accepts: (file: File) => boolean) => {
  const originals = files.filter((file) => !isXmp(file) && accepts(file));
  const sidecars = files.filter((file) => isXmp(file));
  const paths = (file: File) => (uploadRelativePath(file) || file.name).toLowerCase();
  const indexes = new Map<string, File[]>();
  const stems = new Map<string, File[]>();
  for (const original of originals) {
    const path = paths(original);
    const stem = path.replace(/\.[^./]+$/, '');
    for (const [map, key] of [
      [indexes, path],
      [stems, stem],
    ] as const) {
      const matches = map.get(key) ?? [];
      matches.push(original);
      map.set(key, matches);
    }
  }
  const pairs = new Map<File, File>();
  const unmatched = new Set(sidecars);
  for (const lookup of [indexes, stems]) {
    for (const sidecar of unmatched) {
      const matches = lookup.get(paths(sidecar).slice(0, -4));
      if (matches?.length !== 1 || pairs.has(matches[0])) {
        continue;
      }
      pairs.set(matches[0], sidecar);
      unmatched.delete(sidecar);
    }
  }
  return { pairs, unmatched, originals: files.filter((file) => !isXmp(file)) };
};

export const isAdjustmentData = (file: File) => /\.aae$/i.test(file.name);

/**
 * FL-2188: the Photos adjustment data (`IMG_1234.AAE`) copied off an iPhone or a Mac goes with the photo it shows in
 * the same folder: Apple's edit (`IMG_E1234.HEIC`, `IMG_E1234.MOV`) when the folder has it, else `IMG_1234` itself.
 * A Live Photo's still wins over its video. An AAE with no such photo, or two, is left out; it is never an asset.
 */
export const pairAdjustmentData = (files: File[], accepts: (file: File) => boolean) => {
  const key = (file: File) => (uploadRelativePath(file) || file.name).toLowerCase().replace(/\.[^./]+$/, '');
  const media = new Map<string, File[]>();
  for (const file of files) {
    if (!isAdjustmentData(file) && !/\.xmp$/i.test(file.name) && accepts(file)) {
      media.set(key(file), [...(media.get(key(file)) ?? []), file]);
    }
  }
  const pairs = new Map<File, File>();
  for (const adjustment of files) {
    if (!isAdjustmentData(adjustment)) {
      continue;
    }
    const stem = key(adjustment);
    const edit = stem.replace(/(^|\/)img_(\d+)$/, '$1img_e$2');
    const matches = (edit === stem ? undefined : media.get(edit)) ?? media.get(stem) ?? [];
    const stills = matches.filter((file) => !/\.(mov|mp4|m4v)$/i.test(file.name));
    const photo = stills.length === 1 ? stills[0] : matches.length === 1 ? matches[0] : undefined;
    if (photo && !pairs.has(photo)) {
      pairs.set(photo, adjustment);
    }
  }
  return pairs;
};
