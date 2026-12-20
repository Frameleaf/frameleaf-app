import { AssetType } from 'src/enum.js';
import { getFilenameExtension } from 'src/utils/file.js';

const RAW_MIME_MAP = {
  '.3fr': ['image/3fr', 'image/x-hasselblad-3fr'],
  '.ari': ['image/ari', 'image/x-arriflex-ari'],
  '.arw': ['image/arw', 'image/x-sony-arw'],
  '.cap': ['image/cap', 'image/x-phaseone-cap'],
  '.cr2': ['image/cr2', 'image/x-canon-cr2'],
  '.cr3': ['image/cr3', 'image/x-canon-cr3'],
  '.crw': ['image/crw', 'image/x-canon-crw'],
  '.dcr': ['image/dcr', 'image/x-kodak-dcr'],
  '.dng': ['image/dng', 'image/x-adobe-dng'],
  '.erf': ['image/erf', 'image/x-epson-erf'],
  '.fff': ['image/fff', 'image/x-hasselblad-fff'],
  '.gpr': ['image/gpr', 'image/x-gopro-gpr'],
  '.iiq': ['image/iiq', 'image/x-phaseone-iiq'],
  '.k25': ['image/k25', 'image/x-kodak-k25'],
  '.kdc': ['image/kdc', 'image/x-kodak-kdc'],
  '.mef': ['image/mef', 'image/x-mamiya-mef'],
  '.mos': ['image/mos', 'image/x-leaf-mos'],
  '.mrw': ['image/mrw', 'image/x-minolta-mrw'],
  '.nef': ['image/nef', 'image/x-nikon-nef'],
  '.nrw': ['image/nrw', 'image/x-nikon-nrw'],
  '.orf': ['image/orf', 'image/x-olympus-orf'],
  '.ori': ['image/ori', 'image/x-olympus-ori'],
  '.pef': ['image/pef', 'image/x-pentax-pef'],
  '.raf': ['image/raf', 'image/x-fuji-raf'],
  '.raw': ['image/raw', 'image/x-panasonic-raw'],
  '.rw2': ['image/rw2', 'image/x-panasonic-rw2'],
  '.rwl': ['image/rwl', 'image/x-leica-rwl'],
  '.sr2': ['image/sr2', 'image/x-sony-sr2'],
  '.srf': ['image/srf', 'image/x-sony-srf'],
  '.srw': ['image/srw', 'image/x-samsung-srw'],
  '.x3f': ['image/x3f', 'image/x-sigma-x3f'],
};

const DESIGN_MIME_MAP: Record<string, string[]> = {
  '.ai': ['application/illustrator', 'application/postscript', 'application/pdf'],
  '.cdr': ['application/vnd.corel-draw', 'application/x-cdr'],
  '.eps': ['application/postscript', 'application/eps', 'image/x-eps'],
  '.fig': ['application/x-figma'],
  '.kra': ['application/x-krita'],
  '.ora': ['image/openraster'],
  '.pdf': ['application/pdf'],
  '.procreate': ['application/x-procreate'],
  '.psb': ['image/vnd.adobe.photoshop', 'application/x-photoshop'],
  '.psd': ['image/psd', 'image/vnd.adobe.photoshop'],
  '.sketch': ['application/x-sketch', 'application/zip'],
  '.xcf': ['image/x-xcf'],
  '.xd': ['application/vnd.adobe.xd', 'application/zip'],
};

const WEB_IMAGE_MIME_MAP = {
  '.apng': ['image/apng'],
  '.avif': ['image/avif'],
  '.avifs': ['image/avif'],
  '.bmp': ['image/bmp'],
  '.gif': ['image/gif'],
  '.jfi': ['image/jpeg'],
  '.jfif': ['image/jpeg'],
  '.jif': ['image/jpeg'],
  '.jpe': ['image/jpeg'],
  '.jpeg': ['image/jpeg'],
  '.jpg': ['image/jpeg'],
  '.pjp': ['image/jpeg'],
  '.pjpeg': ['image/jpeg'],
  '.png': ['image/png', 'image/apng'],
  '.webp': ['image/webp'],
};

const NON_WEB_IMAGE_MIME_MAP = {
  ...RAW_MIME_MAP,
  ...DESIGN_MIME_MAP,
  '.btf': ['image/tiff'],
  '.cin': ['image/cin', 'image/cineon'],
  '.cur': ['image/vnd.microsoft.icon'],
  '.dds': ['image/vnd-ms.dds'],
  '.dpx': ['image/dpx'],
  '.exr': ['image/x-exr'],
  '.fits': ['image/fits'],
  '.hdp': ['image/vnd.ms-photo'],
  '.hdr': ['image/vnd.radiance'],
  '.heic': ['image/heic'],
  '.heics': ['image/heic-sequence'],
  '.heif': ['image/heif'],
  '.hif': ['image/hif'],
  '.ico': ['image/vnd.microsoft.icon', 'image/x-icon'],
  '.insp': ['image/jpeg'],
  '.j2c': ['image/j2c'],
  '.j2k': ['image/j2c'],
  '.jp2': ['image/jp2'],
  '.jpc': ['image/j2c'],
  '.jpf': ['image/jpx'],
  '.jps': ['image/jpeg'],
  '.jpx': ['image/jpx'],
  '.jxl': ['image/jxl'],
  '.jxr': ['image/jxr', 'image/vnd.ms-photo'],
  '.mpo': ['image/jpeg'],
  '.pam': ['image/x-portable-arbitrarymap'],
  '.pbm': ['image/x-portable-bitmap'],
  '.pct': ['image/x-pict'],
  '.pcx': ['image/vnd.zbrush.pcx', 'image/x-pcx'],
  '.pfm': ['image/x-portable-floatmap'],
  '.pgm': ['image/x-portable-graymap'],
  '.pict': ['image/x-pict'],
  '.pnm': ['image/x-portable-anymap'],
  '.ppm': ['image/x-portable-pixmap'],
  '.qoi': ['image/qoi'],
  '.sgi': ['image/sgi'],
  '.svg': ['image/svg'],
  '.svgz': ['image/svg'],
  '.tga': ['image/x-tga', 'image/x-targa'],
  '.tif': ['image/tiff'],
  '.tiff': ['image/tiff'],
  '.wdp': ['image/vnd.ms-photo'],
};

const ALL_IMAGE_MIME_MAP: Record<string, string[]> = {
  ...WEB_IMAGE_MIME_MAP,
  ...NON_WEB_IMAGE_MIME_MAP,
};

const ANIMATED_CANDIDATE_EXTENSIONS = new Set([
  '.apng',
  '.avif',
  '.avifs',
  '.gif',
  '.heic',
  '.heics',
  '.heif',
  '.jxl',
  '.png',
  '.webp',
]);

const HEIF_FAMILY_EXTENSIONS = new Set(['.avif', '.avifs', '.heic', '.heics', '.heif', '.hif']);

const ALPHA_CAPABLE_EXTENSIONS = new Set([
  '.apng',
  '.avif',
  '.avifs',
  '.bmp',
  '.cur',
  '.gif',
  '.heic',
  '.heics',
  '.heif',
  '.hif',
  '.ico',
  '.jxl',
  '.png',
  '.qoi',
  '.svg',
  '.svgz',
  '.tga',
  '.tif',
  '.tiff',
  '.webp',
]);

const HEIC_EXTENSIONS = new Set(['.heic', '.heics', '.heif', '.hif']);

const PROFILE_ALLOWED_EXTENSIONS = new Set([
  '.avif',
  '.dng',
  '.heic',
  '.heif',
  '.jpeg',
  '.jpg',
  '.png',
  '.webp',
  '.svg',
]);

const PROFILE_MIME_MAP: Record<string, string[]> = Object.fromEntries(
  Object.entries(ALL_IMAGE_MIME_MAP).filter(([ext]) => PROFILE_ALLOWED_EXTENSIONS.has(ext)),
);

const CINEMA_RAW_EXTENSIONS = new Set(['.arx', '.braw', '.crm', '.nev', '.r3d']);

const VIDEO_MIME_MAP: Record<string, string[]> = {
  '.360': ['video/mp4'],
  '.3g2': ['video/3gpp2'],
  '.3gp': ['video/3gpp'],
  '.3gpp': ['video/3gpp'],
  '.apv': ['video/x-apv'],
  '.arx': ['video/x-arri-arx'],
  '.asf': ['video/x-ms-asf'],
  '.avi': ['video/avi', 'video/msvideo', 'video/vnd.avi', 'video/x-msvideo'],
  '.braw': ['video/x-braw'],
  '.cine': ['video/x-phantom-cine'],
  '.crm': ['video/x-canon-crm'],
  '.dif': ['video/x-dv', 'video/dv'],
  '.divx': ['video/divx'],
  '.dv': ['video/x-dv', 'video/dv'],
  '.dvr-ms': ['video/x-ms-dvr'],
  '.evo': ['video/mpeg'],
  '.f4v': ['video/x-f4v', 'video/mp4'],
  '.flv': ['video/x-flv'],
  '.gxf': ['video/x-gxf'],
  '.h264': ['video/h264'],
  '.h265': ['video/h265'],
  '.hevc': ['video/h265'],
  '.insv': ['video/mp4'],
  '.ivf': ['video/x-ivf'],
  '.m1v': ['video/mpeg'],
  '.m2p': ['video/mp2p'],
  '.m2t': ['video/mp2t'],
  '.m2ts': ['video/mp2t'],
  '.m2v': ['video/mpeg'],
  '.m4v': ['video/x-m4v'],
  '.mj2': ['video/mj2'],
  '.mjpeg': ['video/x-motion-jpeg'],
  '.mjpg': ['video/x-motion-jpeg'],
  '.mk3d': ['video/x-matroska'],
  '.mkv': ['video/x-matroska'],
  '.mlv': ['video/x-magic-lantern'],
  '.mod': ['video/mpeg'],
  '.mov': ['video/quicktime'],
  '.mp4': ['video/mp4'],
  '.mpe': ['video/mpeg'],
  '.mpeg': ['video/mpeg'],
  '.mpg': ['video/mpeg'],
  '.mts': ['video/mp2t'],
  '.mxf': ['application/mxf'],
  '.nev': ['video/x-nikon-nev'],
  '.nut': ['video/x-nut'],
  '.ogm': ['video/ogg'],
  '.ogv': ['video/ogg'],
  '.osv': ['video/mp4'],
  '.qt': ['video/quicktime'],
  '.r3d': ['video/x-red-r3d'],
  '.rm': ['video/vnd.rn-realvideo'],
  '.rmvb': ['video/vnd.rn-realvideo'],
  '.tod': ['video/mp2t'],
  '.tp': ['video/mp2t'],
  '.trp': ['video/mp2t'],
  '.ts': ['video/mp2t'],
  '.vc1': ['video/vc1'],
  '.vob': ['video/mpeg'],
  '.vro': ['video/mpeg'],
  '.webm': ['video/webm'],
  '.wmv': ['video/x-ms-wmv'],
  '.wtv': ['video/x-ms-wtv'],
  '.y4m': ['video/x-yuv4mpeg'],
};

const SIDECAR_MIME_MAP: Record<string, string[]> = {
  '.xmp': ['application/xml', 'text/xml'],
};

const FONT_MIME_MAP: Record<string, string[]> = {
  '.dfont': ['application/x-dfont'],
  '.otc': ['font/collection'],
  '.otf': ['font/otf'],
  '.pfa': ['application/x-font-type1'],
  '.pfb': ['application/x-font-type1'],
  '.ttc': ['font/collection'],
  '.ttf': ['font/ttf'],
  '.woff': ['font/woff'],
  '.woff2': ['font/woff2'],
};

const BOARD_AUDIO_MAP: Record<string, string> = {
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
};

const COMBINED_MIME_MAP: Record<string, string[]> = {
  ...ALL_IMAGE_MIME_MAP,
  ...VIDEO_MIME_MAP,
  ...SIDECAR_MIME_MAP,
  ...FONT_MIME_MAP,
};

const normalizedExt = (filename: string): string => getFilenameExtension(filename).toLowerCase();

const hasMatchingExt = (filename: string, table: Record<string, string[]>): boolean =>
  Object.hasOwn(table, normalizedExt(filename));

const lookupMimeType = (filename: string): string =>
  COMBINED_MIME_MAP[normalizedExt(filename)]?.[0] ?? 'application/octet-stream';

const isBoardOriginalFile = (filename: string): boolean => {
  const ext = normalizedExt(filename);
  return (
    !Object.hasOwn(ALL_IMAGE_MIME_MAP, ext) && !Object.hasOwn(VIDEO_MIME_MAP, ext) && !Object.hasOwn(FONT_MIME_MAP, ext)
  );
};

export const mimeTypes = {
  image: ALL_IMAGE_MIME_MAP,
  profile: PROFILE_MIME_MAP,
  sidecar: SIDECAR_MIME_MAP,
  video: VIDEO_MIME_MAP,
  raw: RAW_MIME_MAP,
  font: FONT_MIME_MAP,
  design: DESIGN_MIME_MAP,
  webUnsupportedImage: NON_WEB_IMAGE_MIME_MAP,

  isAsset: (filename: string): boolean => {
    const ext = normalizedExt(filename);
    return Object.hasOwn(ALL_IMAGE_MIME_MAP, ext) || Object.hasOwn(VIDEO_MIME_MAP, ext);
  },
  isImage: (filename: string): boolean => hasMatchingExt(filename, ALL_IMAGE_MIME_MAP),
  isWebSupportedImage: (filename: string): boolean => hasMatchingExt(filename, WEB_IMAGE_MIME_MAP),
  isHeifImage: (filename: string): boolean => HEIF_FAMILY_EXTENSIONS.has(normalizedExt(filename)),
  isPossiblyAnimatedImage: (filename: string): boolean => ANIMATED_CANDIDATE_EXTENSIONS.has(normalizedExt(filename)),
  isProfile: (filename: string): boolean => hasMatchingExt(filename, PROFILE_MIME_MAP),
  isSidecar: (filename: string): boolean => hasMatchingExt(filename, SIDECAR_MIME_MAP),
  isVideo: (filename: string): boolean => hasMatchingExt(filename, VIDEO_MIME_MAP),
  isBoardOriginal: isBoardOriginalFile,
  boardAudioType: (filename: string): string | undefined => BOARD_AUDIO_MAP[normalizedExt(filename)],
  uploadExtension: (filename: string): string =>
    isBoardOriginalFile(filename) ? '.bin' : getFilenameExtension(filename),
  isFont: (filename: string): boolean => hasMatchingExt(filename, FONT_MIME_MAP),
  canBeTransparent: (filename: string): boolean => ALPHA_CAPABLE_EXTENSIONS.has(normalizedExt(filename)),
  isRaw: (filename: string): boolean => hasMatchingExt(filename, RAW_MIME_MAP),
  isDesign: (filename: string): boolean => hasMatchingExt(filename, DESIGN_MIME_MAP),
  isCinemaRaw: (filename: string): boolean => CINEMA_RAW_EXTENSIONS.has(normalizedExt(filename)),
  isHeic: (filename: string): boolean => HEIC_EXTENSIONS.has(normalizedExt(filename)),
  lookup: lookupMimeType,
  assetType: (filename: string): AssetType => {
    const mime = lookupMimeType(filename);
    if (mime.startsWith('image/') || hasMatchingExt(filename, DESIGN_MIME_MAP)) {
      return AssetType.Image;
    }
    if (mime === 'application/mxf' || mime.startsWith('video/')) {
      return AssetType.Video;
    }
    return AssetType.Other;
  },
  getSupportedFileExtensions: (): string[] => [
    ...Object.keys(ALL_IMAGE_MIME_MAP).filter((ext) => ext === '.psd' || !Object.hasOwn(DESIGN_MIME_MAP, ext)),
    ...Object.keys(VIDEO_MIME_MAP),
  ],
};
