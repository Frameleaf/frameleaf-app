import { readFileSync, readdirSync } from 'node:fs';
import { expect, suite, test } from 'vitest';
import { AssetType } from 'src/enum.js';
import { mimeTypes as mimeRegistry } from 'src/utils/mime-types.js';

const LEGACY_UNPROVEN_STILLS = new Set(
  '.hdr .heic .heics .heif .hif .insp .jxl .mpo .pbm .pfm .pgm .pnm .ppm .svg .tiff'.split(' '),
);

const assertLowercaseRegistry = (registry: Record<string, string[]>) => {
  const extensions = Object.keys(registry);
  expect(extensions).toEqual(extensions.map((ext) => ext.toLowerCase()));
  const values = Object.values(registry).flat();
  expect(values).toEqual(values.map((mime) => mime.toLowerCase()));
};

const assertSortedRegistryKeys = (registry: Record<string, string[]>) => {
  const extensions = Object.keys(registry);
  expect(extensions).toStrictEqual(extensions.toSorted());
};

const EXPECTED_EXTENSION_MIMES: Array<[string, string]> = [
  ['.3fr', 'image/3fr'],
  ['.ari', 'image/ari'],
  ['.apng', 'image/apng'],
  ['.arw', 'image/arw'],
  ['.avif', 'image/avif'],
  ['.avifs', 'image/avif'],
  ['.bmp', 'image/bmp'],
  ['.cap', 'image/cap'],
  ['.cin', 'image/cin'],
  ['.cr2', 'image/cr2'],
  ['.cr3', 'image/cr3'],
  ['.crw', 'image/crw'],
  ['.dcr', 'image/dcr'],
  ['.dng', 'image/dng'],
  ['.erf', 'image/erf'],
  ['.fff', 'image/fff'],
  ['.gif', 'image/gif'],
  ['.gpr', 'image/gpr'],
  ['.heic', 'image/heic'],
  ['.heics', 'image/heic-sequence'],
  ['.heif', 'image/heif'],
  ['.hif', 'image/hif'],
  ['.iiq', 'image/iiq'],
  ['.jp2', 'image/jp2'],
  ['.jpe', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.jfif', 'image/jpeg'],
  ['.jpg', 'image/jpeg'],
  ['.mpo', 'image/jpeg'],
  ['.pjp', 'image/jpeg'],
  ['.pjpeg', 'image/jpeg'],
  ['.jxl', 'image/jxl'],
  ['.k25', 'image/k25'],
  ['.kdc', 'image/kdc'],
  ['.mef', 'image/mef'],
  ['.mos', 'image/mos'],
  ['.mrw', 'image/mrw'],
  ['.nef', 'image/nef'],
  ['.nrw', 'image/nrw'],
  ['.orf', 'image/orf'],
  ['.ori', 'image/ori'],
  ['.pef', 'image/pef'],
  ['.png', 'image/png'],
  ['.psd', 'image/psd'],
  ['.raf', 'image/raf'],
  ['.raw', 'image/raw'],
  ['.rwl', 'image/rwl'],
  ['.sr2', 'image/sr2'],
  ['.srf', 'image/srf'],
  ['.srw', 'image/srw'],
  ['.svg', 'image/svg'],
  ['.tif', 'image/tiff'],
  ['.tiff', 'image/tiff'],
  ['.hdr', 'image/vnd.radiance'],
  ['.webp', 'image/webp'],
  ['.psd', 'image/vnd.adobe.photoshop'],
  ['.dng', 'image/x-adobe-dng'],
  ['.ari', 'image/x-arriflex-ari'],
  ['.cr2', 'image/x-canon-cr2'],
  ['.cr3', 'image/x-canon-cr3'],
  ['.crw', 'image/x-canon-crw'],
  ['.erf', 'image/x-epson-erf'],
  ['.raf', 'image/x-fuji-raf'],
  ['.gpr', 'image/x-gopro-gpr'],
  ['.3fr', 'image/x-hasselblad-3fr'],
  ['.fff', 'image/x-hasselblad-fff'],
  ['.dcr', 'image/x-kodak-dcr'],
  ['.k25', 'image/x-kodak-k25'],
  ['.kdc', 'image/x-kodak-kdc'],
  ['.mos', 'image/x-leaf-mos'],
  ['.rwl', 'image/x-leica-rwl'],
  ['.mef', 'image/x-mamiya-mef'],
  ['.mrw', 'image/x-minolta-mrw'],
  ['.nef', 'image/x-nikon-nef'],
  ['.orf', 'image/x-olympus-orf'],
  ['.ori', 'image/x-olympus-ori'],
  ['.raw', 'image/x-panasonic-raw'],
  ['.pef', 'image/x-pentax-pef'],
  ['.cap', 'image/x-phaseone-cap'],
  ['.iiq', 'image/x-phaseone-iiq'],
  ['.pnm', 'image/x-portable-anymap'],
  ['.pbm', 'image/x-portable-bitmap'],
  ['.pfm', 'image/x-portable-floatmap'],
  ['.pgm', 'image/x-portable-graymap'],
  ['.ppm', 'image/x-portable-pixmap'],
  ['.srw', 'image/x-samsung-srw'],
  ['.x3f', 'image/x-sigma-x3f'],
  ['.arw', 'image/x-sony-arw'],
  ['.sr2', 'image/x-sony-sr2'],
  ['.srf', 'image/x-sony-srf'],
  ['.x3f', 'image/x3f'],
  ['.mxf', 'application/mxf'],
  ['.3gp', 'video/3gpp'],
  ['.3gpp', 'video/3gpp'],
  ['.3g2', 'video/3gpp2'],
  ['.avi', 'video/avi'],
  ['.divx', 'video/divx'],
  ['.dv', 'video/dv'],
  ['.m2t', 'video/mp2t'],
  ['.m2ts', 'video/mp2t'],
  ['.mts', 'video/mp2t'],
  ['.tod', 'video/mp2t'],
  ['.ts', 'video/mp2t'],
  ['.360', 'video/mp4'],
  ['.f4v', 'video/mp4'],
  ['.insv', 'video/mp4'],
  ['.mp4', 'video/mp4'],
  ['.osv', 'video/mp4'],
  ['.mod', 'video/mpeg'],
  ['.mpe', 'video/mpeg'],
  ['.mpeg', 'video/mpeg'],
  ['.mpg', 'video/mpeg'],
  ['.avi', 'video/msvideo'],
  ['.ogv', 'video/ogg'],
  ['.mov', 'video/quicktime'],
  ['.qt', 'video/quicktime'],
  ['.rm', 'video/vnd.rn-realvideo'],
  ['.rmvb', 'video/vnd.rn-realvideo'],
  ['.avi', 'video/vnd.avi'],
  ['.webm', 'video/webm'],
  ['.dv', 'video/x-dv'],
  ['.f4v', 'video/x-f4v'],
  ['.flv', 'video/x-flv'],
  ['.mk3d', 'video/x-matroska'],
  ['.mkv', 'video/x-matroska'],
  ['.asf', 'video/x-ms-asf'],
  ['.wmv', 'video/x-ms-wmv'],
  ['.avi', 'video/x-msvideo'],
  ['.vob', 'video/mpeg'],
  ['.vro', 'video/mpeg'],
];

suite('mimeTypes registry', () => {
  test('classifies extensions consistently regardless of casing or directory dots', () => {
    const animatedSet = new Set('.apng .avif .avifs .gif .heic .heics .heif .jxl .png .webp'.split(' '));
    const heifSet = new Set('.avif .avifs .heic .heics .heif .hif'.split(' '));

    for (const ext of [...mimeRegistry.getSupportedFileExtensions(), '.xmp', '.unknown']) {
      for (const candidate of [ext, `photo${ext.toUpperCase()}`, `/media.with.dots/photo${ext}`]) {
        expect(mimeRegistry.isAsset(candidate)).toBe(
          Object.hasOwn(mimeRegistry.image, ext) || Object.hasOwn(mimeRegistry.video, ext),
        );
        expect(mimeRegistry.isPossiblyAnimatedImage(candidate)).toBe(animatedSet.has(ext));
        expect(mimeRegistry.isHeifImage(candidate)).toBe(heifSet.has(ext));
      }
    }

    for (const nonAsset of ['', 'photo', 'photo.', '/media.jpg/photo', '/media.jpg/.hidden']) {
      expect(mimeRegistry.isAsset(nonAsset)).toBe(false);
      expect(mimeRegistry.isPossiblyAnimatedImage(nonAsset)).toBe(false);
      expect(mimeRegistry.isHeifImage(nonAsset)).toBe(false);
    }
  });

  test('reflects live mutations in isAsset while keeping animated/HEIF classification sets static', () => {
    mimeRegistry.image['.frameleaf-test-image'] = ['image/frameleaf-test'];
    mimeRegistry.video['.frameleaf-test-video'] = ['video/frameleaf-test'];
    try {
      expect(mimeRegistry.isAsset('photo.FRAMELEAF-TEST-IMAGE')).toBe(true);
      expect(mimeRegistry.isAsset('movie.FRAMELEAF-TEST-VIDEO')).toBe(true);
      expect(mimeRegistry.isPossiblyAnimatedImage('photo.frameleaf-test-image')).toBe(false);
      expect(mimeRegistry.isHeifImage('photo.frameleaf-test-image')).toBe(false);
    } finally {
      delete mimeRegistry.image['.frameleaf-test-image'];
      delete mimeRegistry.video['.frameleaf-test-video'];
    }
  });

  test.each(EXPECTED_EXTENSION_MIMES)('associates extension %s with MIME type %s', (ext, expectedMime) => {
    const combined = { ...mimeRegistry.image, ...mimeRegistry.video };
    expect(combined[ext]).toContain(expectedMime);
  });

  suite('profile map', () => {
    test('stores lowercase keys and values', () => assertLowercaseRegistry(mimeRegistry.profile));
    test.each(Object.entries(mimeRegistry.profile))(
      'resolves primary MIME type for profile extension %s',
      (ext, mimes) => expect(mimeRegistry.lookup(`test.${ext}`)).toBe(mimes[0]),
    );
  });

  suite('image map', () => {
    test('stores lowercase keys and values', () => assertLowercaseRegistry(mimeRegistry.image));
    test('uses image/* MIME types for all non-design image extensions', () => {
      const nonDesignMimes = Object.entries(mimeRegistry.image)
        .filter(([ext]) => !mimeRegistry.isDesign(`file${ext}`))
        .flatMap(([, mimes]) => mimes);
      expect(nonDesignMimes).toEqual(nonDesignMimes.filter((m) => m.startsWith('image/')));
    });
    test.each(Object.entries(mimeRegistry.image))('resolves primary MIME type for image extension %s', (ext, mimes) =>
      expect(mimeRegistry.lookup(`test.${ext}`)).toBe(mimes[0]),
    );
  });

  suite('transparency detection (canBeTransparent)', () => {
    const alphaCapable =
      's.apng s.avif s.avifs s.bmp s.gif s.heic s.heics s.heif s.hif s.jxl s.png s.svg s.svgz s.cur s.ico s.qoi s.tga s.tif s.tiff s.webp'.split(
        ' ',
      );
    const opaqueOnly = 's.jpg s.jpeg s.jpe s.jfif s.insp s.jp2 s.hdr s.pfm s.cr3 s.dng s.mef s.mos s.nef s.arw'.split(
      ' ',
    );

    test.each(alphaCapable)('returns true for alpha-capable format %s', (name) =>
      expect(mimeRegistry.canBeTransparent(name)).toBe(true),
    );
    test.each(opaqueOnly)('returns false for opaque format %s', (name) =>
      expect(mimeRegistry.canBeTransparent(name)).toBe(false),
    );
  });

  suite('isPossiblyAnimatedImage', () => {
    test.each('s.apng s.avif s.avifs s.gif s.heics s.webp'.split(' '))(
      'flags potentially animated image %s as truthy',
      (name) => expect(mimeRegistry.isPossiblyAnimatedImage(name)).toBe(true),
    );
    test.each('s.cr3 s.hdr s.jfif s.jpg s.pbm s.tiff'.split(' '))('flags static image %s as falsy', (name) =>
      expect(mimeRegistry.isPossiblyAnimatedImage(name)).toBe(false),
    );
    test.each(Object.keys(mimeRegistry.video))('never flags video extension %s as animated image', (ext) =>
      expect(mimeRegistry.isPossiblyAnimatedImage(ext)).toBe(false),
    );
  });

  suite('video map', () => {
    test('stores lowercase keys and values', () => assertLowercaseRegistry(mimeRegistry.video));
    test('keeps video extension keys sorted alphabetically', () => assertSortedRegistryKeys(mimeRegistry.video));
    test('contains only video/* or application/mxf MIME types', () => {
      const allVideoMimes = Object.values(mimeRegistry.video).flat();
      expect(allVideoMimes).toEqual(allVideoMimes.filter((m) => m.startsWith('video/') || m === 'application/mxf'));
    });
    test.each(Object.entries(mimeRegistry.video))('resolves primary MIME type for video extension %s', (ext, mimes) =>
      expect(mimeRegistry.lookup(`test.${ext}`)).toBe(mimes[0]),
    );
  });

  suite('360-degree camera formats (FL-968)', () => {
    test.each(['VID_20250101_120000_00_001.insv', 'CAM_20250801120000_0001_D.OSV', 'GS010001.360'])(
      'imports %s as an MP4 video asset',
      (file) => {
        expect(mimeRegistry.isVideo(file)).toBe(true);
        expect(mimeRegistry.isAsset(file)).toBe(true);
        expect(mimeRegistry.lookup(file)).toBe('video/mp4');
        expect(mimeRegistry.assetType(file)).toBe(AssetType.Video);
      },
    );

    test.each(['DJI_0001.LRF', 'GL010001.LRV', 'GS010001.THM', 'GX010001.thm', 'DJI_0001.SRT'])(
      'ignores camera proxy and telemetry file %s',
      (file) => {
        expect(mimeRegistry.isAsset(file)).toBe(false);
        expect(mimeRegistry.isSidecar(file)).toBe(false);
        expect(mimeRegistry.assetType(file)).toBe(AssetType.Other);
        expect(mimeRegistry.getSupportedFileExtensions()).not.toContain(file.slice(-4).toLowerCase());
      },
    );
  });

  suite('extended video containers and cinema RAW (FL-1357)', () => {
    const standardVideos =
      'clip.mjpeg clip.mjpg clip.m1v clip.m2v clip.m2p clip.tp clip.trp clip.ogm clip.wtv clip.DVR-MS clip.nut clip.gxf clip.mj2 clip.ivf clip.h264 clip.h265 clip.hevc clip.y4m clip.dif clip.evo clip.apv clip.cine M19-0333.MLV clip.vc1'.split(
        ' ',
      );

    test.each(standardVideos)('classifies %s as a non-cinema-RAW video', (file) => {
      expect(mimeRegistry.isVideo(file)).toBe(true);
      expect(mimeRegistry.assetType(file)).toBe(AssetType.Video);
      expect(mimeRegistry.isCinemaRaw(file)).toBe(false);
    });

    test.each(['A001_C001.braw', 'A001_C001_0101AB_001.R3D', 'A001C001.crm', 'DSC_0001.NEV', 'A001.arx'])(
      'classifies %s as a cinema RAW video',
      (file) => {
        expect(mimeRegistry.isVideo(file)).toBe(true);
        expect(mimeRegistry.assetType(file)).toBe(AssetType.Video);
        expect(mimeRegistry.isCinemaRaw(file)).toBe(true);
      },
    );

    test('keeps ARRIRAW .ari categorized as still RAW rather than cinema RAW', () => {
      expect(mimeRegistry.isRaw('A001C001.ari')).toBe(true);
      expect(mimeRegistry.isCinemaRaw('A001C001.ari')).toBe(false);
    });

    test('returns false from isCinemaRaw for ordinary QuickTime clips', () =>
      expect(mimeRegistry.isCinemaRaw('clip.mov')).toBe(false));
  });

  suite('sidecar map', () => {
    test('stores lowercase keys and values', () => assertLowercaseRegistry(mimeRegistry.sidecar));
    test('keeps sidecar extension keys sorted alphabetically', () => assertSortedRegistryKeys(mimeRegistry.sidecar));
    test('contains only XML MIME types', () => {
      const sidecarMimes = Object.values(mimeRegistry.sidecar).flat();
      expect(sidecarMimes).toStrictEqual(['application/xml', 'text/xml']);
    });
    test.each(Object.entries(mimeRegistry.sidecar))(
      'resolves primary MIME type for sidecar extension %s',
      (ext, mimes) => expect(mimeRegistry.lookup(`it.${ext}`)).toBe(mimes[0]),
    );
  });

  suite('FL-1286 format coverage', () => {
    test('marks JFIF, PJPEG, PJP, APNG, and AVIFS as browser-supported images', () => {
      for (const file of ['a.jfif', 'a.pjpeg', 'a.pjp', 'a.apng', 'a.avifs']) {
        expect(mimeRegistry.isWebSupportedImage(file)).toBe(true);
        expect(mimeRegistry.assetType(file)).toBe(AssetType.Image);
      }
    });

    test('routes Radiance, Netpbm, and HEIF sequence stills through preview transcoding', () => {
      for (const file of ['a.hdr', 'a.heics', 'a.pbm', 'a.pfm', 'a.pgm', 'a.pnm', 'a.ppm']) {
        expect(mimeRegistry.isImage(file)).toBe(true);
        expect(mimeRegistry.isWebSupportedImage(file)).toBe(false);
        expect(Object.hasOwn(mimeRegistry.webUnsupportedImage, file.slice(1))).toBe(true);
        expect(mimeRegistry.isRaw(file)).toBe(false);
      }
      expect(mimeRegistry.isHeic('a.heics')).toBe(true);
    });

    test('recognizes Mamiya (.mef) and Leaf (.mos) files as RAW stills', () => {
      for (const file of ['a.mef', 'a.MOS']) {
        expect(mimeRegistry.isRaw(file)).toBe(true);
        expect(mimeRegistry.assetType(file)).toBe(AssetType.Image);
      }
    });

    test('recognizes camcorder, disc, and legacy video containers', () => {
      for (const ext of ['.3g2', '.asf', '.divx', '.dv', '.f4v', '.mk3d', '.mod', '.ogv', '.qt', '.rm']) {
        expect(mimeRegistry.assetType(`clip${ext}`)).toBe(AssetType.Video);
        expect(mimeRegistry.isVideo(`clip${ext.toUpperCase()}`)).toBe(true);
      }
      for (const ext of ['.rmvb', '.tod', '.vro']) {
        expect(mimeRegistry.assetType(`clip${ext}`)).toBe(AssetType.Video);
      }
      expect(mimeRegistry.getSupportedFileExtensions()).toEqual(
        expect.arrayContaining(['.mod', '.tod', '.heics', '.mos']),
      );
    });

    test.each(['a.ogg'])('excludes unsupported container %s from asset intake', (file) => {
      expect(mimeRegistry.isAsset(file)).toBe(false);
      expect(mimeRegistry.assetType(file)).toBe(AssetType.Other);
    });
  });

  suite('design formats (FL-1358)', () => {
    test.each(Object.keys(mimeRegistry.design))(
      'treats design extension %s as a non-RAW, non-web image asset',
      (ext) => {
        const file = `board${ext.toUpperCase()}`;
        expect(mimeRegistry.isDesign(file)).toBe(true);
        expect(mimeRegistry.isAsset(file)).toBe(true);
        expect(mimeRegistry.isImage(file)).toBe(true);
        expect(mimeRegistry.isRaw(file)).toBe(false);
        expect(mimeRegistry.isWebSupportedImage(file)).toBe(false);
        expect(mimeRegistry.assetType(file)).toBe(AssetType.Image);
      },
    );

    test('backs every registered design extension with a fixture file', () => {
      const fixtureExts = new Set(
        readdirSync('test/fixtures/formats/design').map((name) => name.slice(name.lastIndexOf('.'))),
      );
      expect(Object.keys(mimeRegistry.design).filter((ext) => !fixtureExts.has(ext))).toEqual([]);
    });

    test('keeps .psd outside the RAW registry while resolving image/psd', () => {
      expect(Object.keys(mimeRegistry.raw)).not.toContain('.psd');
      expect(mimeRegistry.lookup('layers.psd')).toBe('image/psd');
    });

    test('excludes design formats other than .psd from default folder crawl extensions', () => {
      const crawledExts = mimeRegistry.getSupportedFileExtensions();
      expect(crawledExts).toContain('.psd');
      expect(crawledExts).toContain('.jpg');
      expect(crawledExts.filter((ext) => ext !== '.psd' && mimeRegistry.isDesign(`file${ext}`))).toEqual([]);
    });
  });

  suite('extended still formats (FL-1356)', () => {
    test('serves JPEG extension aliases directly to browsers', () => {
      for (const file of ['a.jpe', 'a.jfi', 'a.JIF']) {
        expect(mimeRegistry.isWebSupportedImage(file)).toBe(true);
        expect(mimeRegistry.lookup(file)).toBe('image/jpeg');
      }
    });

    test('classifies Cineon (.cin) as a non-RAW image', () => {
      expect(mimeRegistry.isRaw('scan.cin')).toBe(false);
      expect(mimeRegistry.isImage('scan.CIN')).toBe(true);
    });

    const previewOnlyStills =
      '.jps .j2k .j2c .jpc .jpf .jpx .jxr .wdp .hdp .exr .tga .ico .cur .pcx .dds .dpx .cin .sgi .pict .pct .fits .qoi .pam .btf .svgz'.split(
        ' ',
      );

    test.each(previewOnlyStills)('routes %s through preview rendering as a non-RAW image', (ext) => {
      expect(mimeRegistry.assetType(`a${ext}`)).toBe(AssetType.Image);
      expect(mimeRegistry.isWebSupportedImage(`a${ext}`)).toBe(false);
      expect(mimeRegistry.isRaw(`a${ext}`)).toBe(false);
    });

    test.each(['a.thm', 'a.avci', 'a.avcs'])('rejects unsupported still file %s', (file) =>
      expect(mimeRegistry.isAsset(file)).toBe(false),
    );

    test('verifies every non-legacy preview-only still extension has a passing format fixture', () => {
      const manifest = JSON.parse(
        readFileSync(new URL('../../test/fixtures/formats/manifest.json', import.meta.url), 'utf8'),
      ) as { fixtures: { file: string; expectedFailure?: string }[] };
      const provenExts = new Set(
        manifest.fixtures
          .filter((entry) => !entry.expectedFailure)
          .map(({ file }) => file.slice(file.lastIndexOf('.')).toLowerCase()),
      );
      const addedExts = Object.keys(mimeRegistry.webUnsupportedImage).filter(
        (ext) => !mimeRegistry.isRaw(`a${ext}`) && !LEGACY_UNPROVEN_STILLS.has(ext),
      );
      expect(addedExts.filter((ext) => !provenExts.has(ext))).toEqual([]);
    });
  });

  suite('raw map', () => {
    test('stores lowercase keys and values', () => assertLowercaseRegistry(mimeRegistry.raw));
    test.each(Object.entries(mimeRegistry.raw))('resolves primary MIME type for RAW extension %s', (ext, mimes) =>
      expect(mimeRegistry.lookup(`test.${ext}`)).toBe(mimes[0]),
    );
  });
});
