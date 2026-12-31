/**
 * Importing a project from another video editor into Studio (FL-1544, FL-1545; approved mock
 * 2026-11-13). Pure helpers for the Import dialog and the notes in the editor: which files the person
 * chose, how the notes group, the media plan and its totals.
 *
 * The server says what happened by code; every sentence the person reads is phrased here, in their
 * language, from that code and its subject. Clip and file names are the person's own data.
 */

/** Project files the import reads, CDL and LUT files that go with them, and Frameleaf bundles. */
export const EDITOR_IMPORT_PROJECT_EXTENSIONS = [
  'prproj',
  'drp',
  'drt',
  'fcpxml',
  'fcpbundle',
  'imovielibrary',
  'xml',
  'otio',
  'otioz',
  'aaf',
  'edl',
  'imoviemobile',
] as const;
export const EDITOR_IMPORT_SIDECAR_EXTENSIONS = ['cdl', 'cc', 'ccc', 'cube'] as const;
export const EDITOR_IMPORT_ACCEPT = [...EDITOR_IMPORT_PROJECT_EXTENSIONS, ...EDITOR_IMPORT_SIDECAR_EXTENSIONS, 'zip']
  .map((extension) => `.${extension}`)
  .join(',');
/** FL-2042: a movie exported from the other editor, to compare the import with. */
/** The server keeps uploads up to 4 GiB. */
export const EDITOR_IMPORT_MOVIE_MAX_BYTES = 4 * 1024 ** 3 - 1;
export const EDITOR_IMPORT_MOVIE_ACCEPT = ['mov', 'mp4', 'm4v', 'mxf'].map((extension) => `.${extension}`).join(',');

export type EditorImportSource = 'premiere' | 'resolve' | 'finalcut' | 'imovie' | 'otio' | 'fcp7' | 'edl' | 'aaf';

const extensionOf = (name: string) => name.split('.').at(-1)?.toLowerCase() ?? '';
const nameOf = (file: File) => (file.webkitRelativePath || file.name).split('/').at(-1) ?? file.name;

/** Inside a folder, the document that is the project: a bundle's own first, then any project file. */
const PRIORITY = [
  /^info\.fcpxml$/i,
  /^content\.otio$/i,
  /\.fcpbundle$/i,
  /\.imovielibrary$/i,
  /\.prproj$/i,
  /\.dr[pt]$/i,
  /\.fcpxml$/i,
  /\.otioz?$/i,
  /\.aaf$/i,
  /\.imoviemobile$/i,
  /\.xml$/i,
  /\.edl$/i,
];

/** Folders inside a Final Cut Pro or iMovie library that the browser never needs to send. */
const APPLE_LIBRARY_IGNORED_SEGMENTS = new Set([
  '__macosx',
  'original media',
  'render files',
  'transcoded media',
  'analysis files',
  'shared items',
  'backups',
  'peaks data',
  'thumbnail media',
  'final cut backups',
]);

const isAppleLibraryMetadataFile = (file: File) => {
  const rel = file.webkitRelativePath || file.name;
  const parts = rel.split('/');
  if (parts.some((segment) => APPLE_LIBRARY_IGNORED_SEGMENTS.has(segment.trim().toLowerCase()))) {
    return false;
  }
  const base = parts.at(-1) ?? '';
  return /^(?:CurrentVersion\.(?:fcpevent|flexolibrary)|(?:Settings|Info)\.plist)$/i.test(base);
};

export type EditorImportChoice =
  | { kind: 'project'; project: File; sidecars: File[] }
  | { kind: 'library'; name: string; files: File[]; size: number; sidecars: File[] }
  | { kind: 'bundle'; bundle: File }
  | { kind: 'none' };

/**
 * Selects only the database and plist files the server needs from a chosen Final Cut Pro
 * (`.fcpbundle`) or iMovie (`.imovielibrary`) folder, leaving media and render caches on disk.
 */
export const selectAppleLibraryFiles = (
  files: readonly File[],
): { name: string; files: File[]; size: number } | null => {
  const meta = files.filter((file) => isAppleLibraryMetadataFile(file));
  const hasDatabase = meta.some((file) => /\.(?:fcpevent|flexolibrary)$/i.test(nameOf(file)));
  if (!hasDatabase) {
    return null;
  }
  const firstRel = meta[0]?.webkitRelativePath || '';
  const rootFolder = firstRel.split('/', 1)[0] || '';
  const isImovie =
    /\.imovielibrary$/i.test(rootFolder) || files.some((f) => /\.imovielibrary\//i.test(f.webkitRelativePath));
  const name = /\.(?:fcpbundle|imovielibrary)$/i.test(rootFolder)
    ? rootFolder
    : `${rootFolder || (isImovie ? 'iMovie Library' : 'Final Cut Pro Library')}.${isImovie ? 'imovielibrary' : 'fcpbundle'}`;
  const size = meta.reduce((sum, file) => sum + file.size, 0);
  return { name, files: meta, size };
};

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) === 1 ? 0xed_b8_83_20 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

const crc32Bytes = (bytes: Uint8Array): number => {
  let crc = 0xff_ff_ff_ff;
  for (const byte of bytes) {
    crc = CRC32_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xff_ff_ff_ff) >>> 0;
};

/**
 * Packs only the selected metadata/SQLite files of a `.fcpbundle` or `.imovielibrary` folder into
 * a lightweight store-only ZIP archive so the browser never uploads the whole library.
 */
export const packAppleLibraryArchive = async (name: string, files: readonly File[]): Promise<File> => {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const file of files) {
    const entryPath = (file.webkitRelativePath || file.name).replace(/^\/+/, '');
    const nameBytes = encoder.encode(entryPath);
    const data = new Uint8Array(await file.arrayBuffer());
    const crc = crc32Bytes(data);

    const local = new Uint8Array(30);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04_03_4b_50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x08_00, true);
    lv.setUint16(8, 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    localParts.push(local, nameBytes, data);

    const central = new Uint8Array(46);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02_01_4b_50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x08_00, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    centralParts.push(central, nameBytes);

    offset += local.length + nameBytes.length + data.length;
  }

  let centralSize = 0;
  for (const part of centralParts) {
    centralSize += part.length;
  }
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06_05_4b_50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  return new File([...localParts, ...centralParts, eocd] as BlobPart[], name, { type: 'application/zip' });
};

/**
 * What the person chose: one project file (or the project inside a chosen folder) with any CDL and
 * LUT files beside it, a Final Cut Pro / iMovie library folder (sending only its databases), or a
 * Frameleaf bundle, which goes to the bundle import.
 */
export const chooseEditorImportFiles = (files: readonly File[]): EditorImportChoice => {
  const sidecars = files
    .filter((file) => (EDITOR_IMPORT_SIDECAR_EXTENSIONS as readonly string[]).includes(extensionOf(nameOf(file))))
    .slice(0, 6);
  const library = selectAppleLibraryFiles(files);
  if (library) {
    return { kind: 'library', ...library, sidecars };
  }
  const candidates = files.filter((file) =>
    (EDITOR_IMPORT_PROJECT_EXTENSIONS as readonly string[]).includes(extensionOf(nameOf(file))),
  );
  const ranked = [...candidates].sort((a, b) => {
    const rank = (file: File) => {
      const index = PRIORITY.findIndex((pattern) => pattern.test(nameOf(file)));
      return index === -1 ? PRIORITY.length : index;
    };
    return (
      rank(a) - rank(b) ||
      (a.webkitRelativePath || a.name).split('/').length - (b.webkitRelativePath || b.name).split('/').length
    );
  });
  const project = ranked[0];
  if (project) {
    return { kind: 'project', project, sidecars };
  }
  const bundle = files.find((file) => extensionOf(nameOf(file)) === 'zip');
  return bundle ? { kind: 'bundle', bundle } : { kind: 'none' };
};

/** Notes Studio cannot carry at all; everything else came over differently. */
const CANT_CODES = new Set([
  'media-missing',
  'effect-dropped',
  'generator-dropped',
  'transition-dropped',
  'closed-engine',
]);
const NOTE_CODES = new Set([
  'frame-rate',
  'media-missing',
  'media-shorter',
  'transition-unmatched',
  'transition-shortened',
  'transition-dropped',
  'transition-recentred',
  'audio-crossfade',
  'speed-out-of-range',
  'speed-ramp',
  'font-missing',
  'effect-dropped',
  'generator-dropped',
  'closed-engine',
  'stand-in',
  'marker-range',
  'grade-approximated',
]);
const NOTICE_CODES = new Set([
  'version-untested',
  'clips-disabled',
  'items-unknown',
  'edl-limits',
  'edl-frame-rate',
  'lut-resampled',
  'sidecar-unused',
  'sidecar-unreadable',
]);

const underscored = (code: string) => code.replaceAll('-', '_');

/** The message for a note's kind; a kind this release does not know reads as "brought over differently". */
export const editorImportNoteKey = (code: string) =>
  NOTE_CODES.has(code)
    ? `frameleaf_studio_editor_import_note_${underscored(code)}`
    : 'frameleaf_studio_editor_import_note_other';
export const editorImportNoticeKey = (code: string) =>
  NOTICE_CODES.has(code)
    ? `frameleaf_studio_editor_import_notice_${underscored(code)}`
    : 'frameleaf_studio_editor_import_notice_other';

export type EditorImportNote = { code: string; clip: string; atSeconds: number };
export type EditorImportNoteGroup = { code: string; names: string[] };

/** Notes grouped by kind, each naming the clips it is about once, in timeline order. */
export const groupEditorImportNotes = (notes: readonly EditorImportNote[]) => {
  const groups = new Map<string, Set<string>>();
  for (const note of [...notes].sort((a, b) => a.atSeconds - b.atSeconds)) {
    const names = groups.get(note.code) ?? new Set<string>();
    names.add(note.clip);
    groups.set(note.code, names);
  }
  const all = [...groups].map(([code, names]) => ({ code, names: [...names] }));
  return {
    differently: all.filter((group) => !CANT_CODES.has(group.code)),
    cant: all.filter((group) => CANT_CODES.has(group.code)),
  };
};

export type EditorImportMediaItem = {
  key: string;
  name: string;
  match: 'found' | 'very-likely' | 'likely' | 'possible' | 'missing';
  assetId: string | null;
  carried: boolean;
};

/** How many trailing parts (file name, folder, folder above it…) a project's path and a chosen file share. */
const sharedTail = (key: string, file: File) => {
  let path = key;
  try {
    path = decodeURIComponent(key);
  } catch {
    // Not a URL: a file name may hold a bare percent sign.
  }
  const wanted = path.toLowerCase().split(/[/\\]/);
  const given = (file.webkitRelativePath || file.name).toLowerCase().split('/');
  let shared = 0;
  while (shared < given.length && shared < wanted.length && wanted.at(-1 - shared) === given.at(-1 - shared)) {
    shared++;
  }
  return shared;
};

/**
 * The files of a chosen folder that the import needs: those not in the library, and likely matches
 * the person did not use. Matched by file name, without regard to case; other files are left alone.
 * Cameras reuse names, so where the project or the folder holds a name twice the folders around it must
 * tell which is which; a file they cannot tell stays missing rather than being replaced by another.
 */
export const filesForMissingMedia = (
  media: readonly EditorImportMediaItem[],
  uses: ReadonlySet<string>,
  folder: readonly File[],
) => {
  const byName = new Map<string, File[]>();
  for (const file of folder) {
    const name = nameOf(file).toLowerCase();
    byName.set(name, [...(byName.get(name) ?? []), file]);
  }
  const fileFor = (item: EditorImportMediaItem) => {
    const files = byName.get(item.name.toLowerCase()) ?? [];
    const items = media.filter((other) => other.name.toLowerCase() === item.name.toLowerCase());
    if (files.length <= 1 && items.length === 1) {
      return files[0];
    }
    const best = Math.max(...files.map((file) => sharedTail(item.key, file)));
    const closest = files.filter((file) => sharedTail(item.key, file) === best);
    // The folder must agree too, and no other file of the project may fit this one better.
    return best > 1 && closest.length === 1 && items.every((other) => sharedTail(other.key, closest[0]) <= best)
      ? closest[0]
      : undefined;
  };
  const needed = new Map<string, File>();
  for (const item of media) {
    const unresolved = item.match === 'missing' || (item.match !== 'found' && !uses.has(item.key));
    const file = unresolved && !item.carried ? fileFor(item) : undefined;
    if (file) {
      needed.set(item.key, file);
    }
  }
  return needed;
};

/** Every file ends found, matched, added or as a placeholder; the four always add up. */
export const editorImportMediaPlan = (
  media: readonly EditorImportMediaItem[],
  uses: ReadonlySet<string>,
  sending: ReadonlyMap<string, File>,
) => {
  const plan = { files: media.length, found: 0, matched: 0, upload: 0, carried: 0, placeholders: 0, uploadBytes: 0 };
  for (const item of media) {
    const file = sending.get(item.key);
    if (item.match === 'found') {
      plan.found++;
    } else if (item.match !== 'missing' && uses.has(item.key)) {
      plan.matched++;
    } else if (file) {
      plan.upload++;
      plan.uploadBytes += file.size;
    } else if (item.carried) {
      plan.carried++;
    } else {
      plan.placeholders++;
    }
  }
  return plan;
};

/** What to send when starting the import: each file's choice. */
export const editorImportMediaChoices = (
  media: readonly EditorImportMediaItem[],
  uses: ReadonlySet<string>,
  sent: ReadonlyMap<string, string>,
) =>
  media.map((item) => {
    const added = sent.get(item.key);
    if (added) {
      return { key: item.key, assetId: added, added: true };
    }
    if (item.match === 'found') {
      return { key: item.key, assetId: item.assetId };
    }
    return { key: item.key, assetId: item.match !== 'missing' && uses.has(item.key) ? item.assetId : null };
  });

/** Likely matches start ticked, except a "possible" one, which the person ticks themselves. */
export const defaultEditorImportUses = (media: readonly EditorImportMediaItem[]) =>
  new Set(media.filter((item) => item.match === 'very-likely' || item.match === 'likely').map((item) => item.key));

/** The app's name for a source, which stays in English like every product name; interchange formats have none. */
export const EDITOR_IMPORT_APPS: Partial<Record<EditorImportSource, string>> = {
  premiere: 'Premiere Pro',
  resolve: 'DaVinci Resolve',
  finalcut: 'Final Cut Pro',
  imovie: 'iMovie',
};

type TimelineCounts = { clips: number; transitions: number; titles: number; sound: number; markers: number };

/** What the picked timelines hold, added up. */
export const sumEditorImportCounts = (timelines: readonly TimelineCounts[]) => {
  const sum: TimelineCounts = { clips: 0, transitions: 0, titles: 0, sound: 0, markers: 0 };
  for (const timeline of timelines) {
    sum.clips += timeline.clips;
    sum.transitions += timeline.transitions;
    sum.titles += timeline.titles;
    sum.sound += timeline.sound;
    sum.markers += timeline.markers;
  }
  return sum;
};

/** Where the built projects' media came from, added up. */
export const sumEditorImportMedia = (
  builds: readonly { media: { found: number; matched: number; added: number; placeholders: number } }[],
) => {
  const sum = { used: 0, added: 0, placeholders: 0 };
  for (const { media } of builds) {
    sum.used += media.found + media.matched;
    sum.added += media.added;
    sum.placeholders += media.placeholders;
  }
  return sum;
};

/** Aggregate match check results across built timelines (FL-1565). */
export const sumEditorImportMatchCheck = (
  builds: readonly {
    matchCheck?: {
      movieName: string;
      clips: number;
      close: number;
      low: readonly { clip: string; atSeconds: number; score: number; reasonCode?: string | null }[];
      standIns: readonly { clip: string; atSeconds: number; what: string }[];
      unavailable?: boolean;
    } | null;
  }[],
) => {
  const checks = builds.flatMap((build) => (build.matchCheck ? [build.matchCheck] : []));
  if (checks.length === 0) {
    return null;
  }
  return {
    movieName: checks[0].movieName,
    clips: checks.reduce((sum, item) => sum + item.clips, 0),
    close: checks.reduce((sum, item) => sum + item.close, 0),
    low: checks.flatMap((item) => item.low),
    standIns: checks.flatMap((item) => item.standIns),
    unavailable: checks.every((item) => item.unavailable),
  };
};

/** A timeline time as the editor shows it: m:ss, or h:mm:ss past an hour. */
export const editorImportClock = (seconds: number) => {
  const whole = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const rest = String(whole % 60).padStart(2, '0');
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`;
};
