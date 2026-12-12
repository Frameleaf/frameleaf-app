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

/** A library tile knows its file only by name (FL-852), as Library care's rows do. */
export const isRawFileName = (name: string | null | undefined) =>
  !!name && RAW_EXTENSIONS.has(name.split('.').pop()?.toLowerCase() ?? '');
