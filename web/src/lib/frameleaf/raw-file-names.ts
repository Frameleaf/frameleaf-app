/** RAW originals, by the extensions the server reads as RAW (server/src/utils/mime-types.ts `raw`). */
const RAW_EXTENSIONS: ReadonlySet<string> = new Set([
  '3fr',
  'ari',
  'arw',
  'cap',
  'cr2',
  'cr3',
  'crw',
  'dcr',
  'dng',
  'erf',
  'fff',
  'gpr',
  'iiq',
  'k25',
  'kdc',
  'mef',
  'mos',
  'mrw',
  'nef',
  'nrw',
  'orf',
  'ori',
  'pef',
  'raf',
  'raw',
  'rw2',
  'rwl',
  'sr2',
  'srf',
  'srw',
  'x3f',
]);

/** Design files and documents, by the extensions the server keeps whole (server/src/utils/mime-types.ts `design`). */
const DESIGN_EXTENSIONS: ReadonlySet<string> = new Set([
  'ai',
  'cdr',
  'eps',
  'fig',
  'kra',
  'ora',
  'pdf',
  'procreate',
  'psb',
  'psd',
  'sketch',
  'xcf',
  'xd',
]);

const extensionOf = (name: string | null | undefined) => name?.split('.').pop()?.toLowerCase() ?? '';

export const isDesignFileName = (name: string | null | undefined) => DESIGN_EXTENSIONS.has(extensionOf(name));

/** A library tile knows its file only by name (FL-852), as Library care's rows do. */
export const isRawFileName = (name: string | null | undefined) => RAW_EXTENSIONS.has(extensionOf(name));
