import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { InterchangeMedia, mapInterchangeTimeline } from 'src/utils/studio-interchange/map.js';
import { Clip, InterchangeProject, Stack, Track, TrackChild } from 'src/utils/studio-interchange/model.js';
import { readAppleLibrary } from 'src/utils/studio-interchange/readers/apple-library.js';
import { InterchangeReadError } from 'src/utils/studio-interchange/readers/common.js';
import { readInterchangeFile } from 'src/utils/studio-interchange/readers/index.js';
import {
  PLIST_UID,
  readArchiveBinaryPlist,
  unarchiveKeyedArchive,
} from 'src/utils/studio-interchange/readers/keyed-archive.js';

const repoRoot = fileURLToPath(new URL('../../../../../', import.meta.url));
const schema = JSON.parse(readFileSync(join(repoRoot, 'studio', 'graph-schema-v1.json'), 'utf8'));
const catalogue = JSON.parse(readFileSync(join(repoRoot, 'studio', 'graph-parameters-v1.json'), 'utf8'));
const protocolPath = join(repoRoot, 'studio', 'tools', 'graph-protocol.mjs');
const loadProtocol = (): Promise<{ validate: (schema: unknown, value: unknown) => string[] }> => import(protocolPath);
const fonts = new Set<string>(catalogue.fonts.families.map((family: { family: string }) => family.family));

const media = (assetId: string, kind: InterchangeMedia['kind'], durationSeconds: number): InterchangeMedia => ({
  assetId,
  kind,
  width: kind === 'audio' ? 0 : 1920,
  height: kind === 'audio' ? 0 : 1080,
  fps: kind === 'image' ? 0 : 30,
  frameCount: kind === 'image' ? null : durationSeconds * 30,
  durationSeconds,
});

const library: Record<string, InterchangeMedia> = {
  'Lake morning.mov': media('0198a1c2-0000-7000-8000-000000000001', 'video', 60),
  'Kayak.mp4': media('0198a1c2-0000-7000-8000-000000000002', 'video', 30),
  'Campfire.wav': media('0198a1c2-0000-7000-8000-000000000004', 'audio', 120),
};

// --- Minimal bplist00 encoder + NSKeyedArchiver builder + store-only ZIP builder for test fixtures ---

type Encodable =
  boolean | number | string | Buffer | Encodable[] | { [PLIST_UID]: number } | { [key: string]: Encodable } | null;

const encodeLength = (markerHigh: number, len: number): Buffer => {
  if (len < 15) {
    return Buffer.from([(markerHigh << 4) | len]);
  }
  if (len <= 0xff) {
    return Buffer.from([(markerHigh << 4) | 0xf, 0x10, len]);
  }
  if (len <= 0xff_ff) {
    const buf = Buffer.alloc(4);
    buf[0] = (markerHigh << 4) | 0xf;
    buf[1] = 0x11;
    buf.writeUInt16BE(len, 2);
    return buf;
  }
  const buf = Buffer.alloc(6);
  buf[0] = (markerHigh << 4) | 0xf;
  buf[1] = 0x12;
  buf.writeUInt32BE(len, 2);
  return buf;
};

const encodeBinaryPlist = (root: Encodable): Buffer => {
  const objects: Buffer[] = [];
  const add = (value: Encodable): number => {
    const ref = objects.length;
    objects.push(Buffer.alloc(0));
    if (value === null) {
      objects[ref] = Buffer.from([0x00]);
    } else if (typeof value === 'boolean') {
      objects[ref] = Buffer.from([value ? 0x09 : 0x08]);
    } else if (typeof value === 'number') {
      if (Number.isSafeInteger(value) && value >= 0 && value <= 0xff_ff_ff_ff) {
        if (value <= 0xff) {
          objects[ref] = Buffer.from([0x10, value]);
        } else if (value <= 0xff_ff) {
          const b = Buffer.alloc(3);
          b[0] = 0x11;
          b.writeUInt16BE(value, 1);
          objects[ref] = b;
        } else {
          const b = Buffer.alloc(5);
          b[0] = 0x12;
          b.writeUInt32BE(value, 1);
          objects[ref] = b;
        }
      } else {
        const b = Buffer.alloc(9);
        b[0] = 0x23;
        b.writeDoubleBE(value, 1);
        objects[ref] = b;
      }
    } else if (typeof value === 'string') {
      const ascii = [...value].every((ch) => (ch.codePointAt(0) ?? 0x80) <= 0x7f);
      if (ascii) {
        const payload = Buffer.from(value, 'latin1');
        objects[ref] = Buffer.concat([encodeLength(0x5, payload.length), payload]);
      } else {
        const payload = Buffer.from(value, 'utf16le').swap16();
        objects[ref] = Buffer.concat([encodeLength(0x6, value.length), payload]);
      }
    } else if (Buffer.isBuffer(value)) {
      objects[ref] = Buffer.concat([encodeLength(0x4, value.length), value]);
    } else if (PLIST_UID in value) {
      const uid = value[PLIST_UID];
      if (uid <= 0xff) {
        objects[ref] = Buffer.from([0x80, uid]);
      } else {
        const b = Buffer.alloc(3);
        b[0] = 0x81;
        b.writeUInt16BE(uid, 1);
        objects[ref] = b;
      }
    } else if (Array.isArray(value)) {
      const refs = value.map((item) => add(item));
      const payload = Buffer.alloc(refs.length * 2);
      for (const [idx, r] of refs.entries()) {
        payload.writeUInt16BE(r, idx * 2);
      }
      objects[ref] = Buffer.concat([encodeLength(0xa, refs.length), payload]);
    } else {
      const entries = Object.entries(value);
      const keyRefs = entries.map(([k]) => add(k));
      const valRefs = entries.map(([, v]) => add(v));
      const payload = Buffer.alloc(entries.length * 4);
      for (const [idx, r] of keyRefs.entries()) {
        payload.writeUInt16BE(r, idx * 2);
      }
      for (const [idx, r] of valRefs.entries()) {
        payload.writeUInt16BE(r, (entries.length + idx) * 2);
      }
      objects[ref] = Buffer.concat([encodeLength(0xd, entries.length), payload]);
    }
    return ref;
  };

  add(root);
  const header = Buffer.from('bplist00', 'latin1');
  const offsets: number[] = [];
  let cursor = header.length;
  for (const obj of objects) {
    offsets.push(cursor);
    cursor += obj.length;
  }
  const offsetTable = Buffer.alloc(offsets.length * 4);
  for (const [idx, off] of offsets.entries()) offsetTable.writeUInt32BE(off, idx * 4);
  const trailer = Buffer.alloc(32);
  trailer[6] = 4; // offsetSize
  trailer[7] = 2; // refSize
  trailer.writeBigUInt64BE(BigInt(objects.length), 8);
  trailer.writeBigUInt64BE(0n, 16);
  trailer.writeBigUInt64BE(BigInt(cursor), 24);
  return Buffer.concat([header, ...objects, offsetTable, trailer]);
};

const encodeKeyedArchive = (root: unknown): Buffer => {
  const objects: Encodable[] = ['$null'];
  const classUids = new Map<string, number>();

  const classRef = (name: string): { [PLIST_UID]: number } => {
    let uid = classUids.get(name);
    if (uid === undefined) {
      uid = objects.length;
      objects.push({ $classname: name, $classes: [name, 'NSObject'] });
      classUids.set(name, uid);
    }
    return { [PLIST_UID]: uid };
  };

  const intern = (value: unknown): Encodable => {
    if (value === null || value === undefined) {
      return { [PLIST_UID]: 0 };
    }
    if (typeof value === 'boolean' || typeof value === 'number') {
      return value;
    }
    if (typeof value === 'string' || Buffer.isBuffer(value)) {
      const uid = objects.length;
      objects.push(value);
      return { [PLIST_UID]: uid };
    }
    if (Array.isArray(value)) {
      const uid = objects.length;
      objects.push(null);
      const encodedItems = value.map((item) => intern(item));
      objects[uid] = { $class: classRef('NSArray'), 'NS.objects': encodedItems };
      return { [PLIST_UID]: uid };
    }
    if (typeof value === 'object') {
      const record = value as Record<string, unknown>;
      const uid = objects.length;
      objects.push(null);
      const className = typeof record['$class'] === 'string' ? record['$class'] : undefined;
      if (className) {
        const dict: { [key: string]: Encodable } = { $class: classRef(className) };
        for (const [k, v] of Object.entries(record)) {
          if (k !== '$class') {
            dict[k] = intern(v);
          }
        }
        objects[uid] = dict;
      } else {
        const keys: Encodable[] = [];
        const vals: Encodable[] = [];
        for (const [k, v] of Object.entries(record)) {
          keys.push(intern(k));
          vals.push(intern(v));
        }
        objects[uid] = { $class: classRef('NSDictionary'), 'NS.keys': keys, 'NS.objects': vals };
      }
      return { [PLIST_UID]: uid };
    }
    return { [PLIST_UID]: 0 };
  };

  const rootRef = intern(root);
  return encodeBinaryPlist({
    $version: 100_000,
    $archiver: 'NSKeyedArchiver',
    $top: { root: rootRef },
    $objects: objects,
  });
};

const crc32Table = (() => {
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

const crc32 = (data: Buffer): number => {
  let crc = 0xff_ff_ff_ff;
  for (const byte of data) {
    crc = crc32Table[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xff_ff_ff_ff) >>> 0;
};

const buildZip = (entries: readonly { name: string; data: Buffer }[]): Buffer => {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04_03_4b_50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x08_00, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    localParts.push(local, nameBytes, entry.data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02_01_4b_50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x08_00, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(entry.data.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);

    offset += local.length + nameBytes.length + entry.data.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06_05_4b_50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralDir, eocd]);
};

const buildSqliteBuffer = (populate: (db: DatabaseSync) => void): Buffer => {
  const dir = mkdtempSync(join(tmpdir(), 'fl-1553-test-'));
  const file = join(dir, 'CurrentVersion.fcpevent');
  try {
    const db = new DatabaseSync(file);
    try {
      populate(db);
    } finally {
      db.close();
    }
    return readFileSync(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const zipSourceOf = (bytes: Buffer) => ({
  size: bytes.length,
  read: (position: number, length: number) => Promise.resolve(bytes.subarray(position, position + length)),
});

const allClips = (tracks: readonly Track[]): Clip[] =>
  tracks.flatMap((track) =>
    track.children.flatMap((item: TrackChild) =>
      item.type === 'clip' ? [item] : item.type === 'stack' ? allClips((item as Stack).tracks) : [],
    ),
  );

const expectValidGraph = async (project: InterchangeProject, allowMissing = false) => {
  const { validate } = await loadProtocol();
  for (const timeline of project.timelines) {
    const { graph, losses } = mapInterchangeTimeline(timeline, {
      source: project.source,
      seed: `fixture:${project.source}`,
      now: 1_763_000_000_000,
      resolveMedia: (reference) => library[reference.name] ?? null,
      fonts,
    });
    expect(validate(schema, graph)).toEqual([]);
    expect(JSON.stringify(graph)).not.toContain('/Volumes');
    if (!allowMissing) {
      expect(losses.filter((loss) => loss.code === 'media-missing')).toEqual([]);
    }
  }
};

describe('keyed-archive reader', () => {
  it('reads binary plists with UTF-16, data, UIDs, arrays and dicts', () => {
    const bytes = encodeBinaryPlist({
      title: 'Été ☀️',
      count: 42,
      ratio: 1.5,
      flag: true,
      raw: Buffer.from([1, 2, 3]),
      ref: { [PLIST_UID]: 7 },
      list: ['a', null, false],
    });
    const decoded = readArchiveBinaryPlist(bytes) as Record<string, unknown>;
    expect(decoded.title).toBe('Été ☀️');
    expect(decoded.count).toBe(42);
    expect(decoded.ratio).toBe(1.5);
    expect(decoded.flag).toBe(true);
    expect(Buffer.isBuffer(decoded.raw)).toBe(true);
    expect((decoded.ref as { [PLIST_UID]: number })[PLIST_UID]).toBe(7);
    expect(decoded.list).toEqual(['a', null, false]);
  });

  it('unarchives NSKeyedArchiver graphs and breaks cycles safely', () => {
    const archive = encodeKeyedArchive({
      $class: 'FFAnchoredSequence',
      name: 'Lake Day',
      items: [{ $class: 'FFAnchoredClip', name: 'Lake', duration: { value: 300, timescale: 30 } }],
    });
    const unarchived = unarchiveKeyedArchive(archive) as Record<string, unknown>;
    expect(unarchived.$class).toBe('FFAnchoredSequence');
    expect(unarchived.name).toBe('Lake Day');
    expect(Array.isArray(unarchived.items)).toBe(true);

    // Cyclic NSKeyedArchiver object table (object 1 points to object 1)
    const cyclic = encodeBinaryPlist({
      $version: 100_000,
      $archiver: 'NSKeyedArchiver',
      $top: { root: { [PLIST_UID]: 1 } },
      $objects: [
        '$null',
        { $class: { [PLIST_UID]: 2 }, self: { [PLIST_UID]: 1 }, name: 'loop' },
        { $classname: 'Node' },
      ],
    });
    const cyclicOut = unarchiveKeyedArchive(cyclic) as Record<string, unknown>;
    expect(cyclicOut.$class).toBe('Node');
    expect(cyclicOut.name).toBe('loop');
  });

  it('rejects malformed, truncated, or oversized binary plists', () => {
    expect(() => readArchiveBinaryPlist(Buffer.from('not a plist'))).toThrow(InterchangeReadError);
    const valid = encodeBinaryPlist({ a: 1 });
    expect(() => readArchiveBinaryPlist(valid.subarray(0, -5))).toThrow(InterchangeReadError);
    expect(() => readArchiveBinaryPlist(valid, { maxBytes: 16 })).toThrow(/too large/i);
  });
});

describe('readAppleLibrary — Final Cut Pro (.fcpbundle)', () => {
  const buildFcpBundle = (version = '1.11') => {
    const eventDb = buildSqliteBuffer((db) => {
      db.exec(`
        CREATE TABLE Z_METADATA (Z_VERSION INTEGER, Z_PLIST BLOB);
        CREATE TABLE ZASSET (Z_PK INTEGER PRIMARY KEY, ZIDENTIFIER TEXT, ZNAME TEXT, ZURL TEXT, ZDATA BLOB);
        CREATE TABLE ZOBJECT (Z_PK INTEGER PRIMARY KEY, ZIDENTIFIER TEXT, ZNAME TEXT, ZDATA BLOB);
      `);
      db.prepare(`INSERT INTO Z_METADATA (Z_VERSION, Z_PLIST) VALUES (1, ?)`).run(
        encodeBinaryPlist({ FFLibraryAppName: 'Final Cut Pro', FFLibraryVersion: version }),
      );
      db.prepare(`INSERT INTO ZASSET (ZIDENTIFIER, ZNAME, ZURL, ZDATA) VALUES (?, ?, ?, ?)`).run(
        'asset-lake',
        'Lake morning.mov',
        'file:///Volumes/Trip/Lake%20morning.mov',
        encodeKeyedArchive({
          $class: 'FFAsset',
          identifier: 'asset-lake',
          name: 'Lake morning.mov',
          url: 'file:///Volumes/Trip/Lake%20morning.mov',
          duration: '60s',
          width: 1920,
          height: 1080,
          fps: 30,
          hasVideo: true,
          hasAudio: true,
        }),
      );
      db.prepare(`INSERT INTO ZASSET (ZIDENTIFIER, ZNAME, ZURL, ZDATA) VALUES (?, ?, ?, ?)`).run(
        'asset-kayak',
        'Kayak.mp4',
        'file:///Volumes/Trip/Kayak.mp4',
        encodeKeyedArchive({
          $class: 'FFAsset',
          identifier: 'asset-kayak',
          name: 'Kayak.mp4',
          url: 'file:///Volumes/Trip/Kayak.mp4',
          duration: '30s',
          width: 1920,
          height: 1080,
          fps: 30,
          hasVideo: true,
          hasAudio: true,
        }),
      );
      db.prepare(`INSERT INTO ZASSET (ZIDENTIFIER, ZNAME, ZURL, ZDATA) VALUES (?, ?, ?, ?)`).run(
        'asset-campfire',
        'Campfire.wav',
        'file:///Volumes/Trip/Campfire.wav',
        encodeKeyedArchive({
          $class: 'FFAsset',
          identifier: 'asset-campfire',
          name: 'Campfire.wav',
          url: 'file:///Volumes/Trip/Campfire.wav',
          duration: '120s',
          hasVideo: false,
          hasAudio: true,
        }),
      );

      const sequence = encodeKeyedArchive({
        $class: 'FFAnchoredSequence',
        name: 'Lake Day Cut',
        frameDuration: '1001/30000s',
        width: 1920,
        height: 1080,
        tcStart: '3600s',
        markers: [{ name: 'Intro', start: '1s', duration: '0s', color: 'GREEN' }],
        spine: [
          {
            $class: 'FFAnchoredClip',
            name: 'Lake morning',
            assetRef: 'asset-lake',
            start: '2s',
            duration: '6s',
            audio: { volumeDb: -3, fadeIn: '0.5s' },
            anchoredItems: [
              {
                $class: 'FFAnchoredTitleComponent',
                name: 'Motion Lower Third',
                isMotionTitle: true,
                templateName: 'Sliding Lower Third',
                text: 'Morning on the Lake',
                font: { NSName: 'Inter', NSSize: 64 },
                color: { NSRed: 1, NSGreen: 0.9, NSBlue: 0.2 },
                position: { x: -120, y: 310 },
                align: 'left',
                offset: '1s',
                duration: '4s',
                lane: 1,
              },
              {
                $class: 'FFAnchoredAudioComponent',
                name: 'Campfire',
                assetRef: 'asset-campfire',
                offset: '0s',
                start: '0s',
                duration: '10s',
                lane: -1,
                audioRole: 'music',
                audio: { volumeDb: -8, fadeOut: '1s' },
              },
            ],
          },
          {
            $class: 'FFAnchoredTransition',
            name: 'Cross Dissolve',
            offset: '5.5s',
            duration: '1s',
          },
          {
            $class: 'FFAnchoredClip',
            name: 'Kayak fast',
            assetRef: 'asset-kayak',
            start: '0s',
            duration: '4s',
            timeMap: {
              points: [
                { time: '0s', value: '0s' },
                { time: '2s', value: '2s' },
                { time: '4s', value: '6s' },
              ],
            },
          },
          {
            $class: 'FFAnchoredClip',
            name: 'Disabled B-roll',
            assetRef: 'asset-kayak',
            enabled: false,
            start: '0s',
            duration: '2s',
          },
        ],
      });

      db.prepare(`INSERT INTO ZOBJECT (ZIDENTIFIER, ZNAME, ZDATA) VALUES (?, ?, ?)`).run(
        'seq-1',
        'Lake Day Cut',
        sequence,
      );
    });

    return buildZip([
      { name: 'Lake.fcpbundle/Event 1/Lake Day Cut/CurrentVersion.fcpevent', data: eventDb },
      { name: 'Lake.fcpbundle/Original Media/Lake morning.mov', data: Buffer.from('ignored-media') },
      { name: 'Lake.fcpbundle/Render Files/cache.bin', data: Buffer.from('ignored-render') },
    ]);
  };

  it('reads a Final Cut Pro library with Motion titles, transitions, speed ramps and disabled clips', async () => {
    const zip = buildFcpBundle();
    const { project } = await readInterchangeFile('Lake.fcpbundle', zip);
    expect(project.source).toBe('finalcut');
    expect(project.sourceVersion).toBe('1.11');
    expect(project.timelines).toHaveLength(1);
    const timeline = project.timelines[0];
    expect(timeline.name).toBe('Lake Day Cut');
    expect(timeline.rate).toEqual({ num: 30_000, den: 1001 });
    expect(timeline.startTimecode).toEqual({ seconds: 3600 });
    expect(timeline.markers).toHaveLength(1);

    // Motion title brings words, font, size, colour and position, and reports animation dropped
    const clips = allClips(timeline.tracks);
    const motionTitle = clips.find(
      (clip) => clip.mediaReference.kind === 'generator' && clip.mediaReference.generator === 'title',
    );
    expect(motionTitle?.frameleaf?.title).toEqual({
      text: 'Morning on the Lake',
      font: 'Inter',
      size: 64,
      color: '#FFE633',
      align: 'left',
    });
    expect(motionTitle?.frameleaf?.transform).toEqual({ x: -120, y: 310 });
    expect(motionTitle?.frameleaf?.effects).toEqual([{ name: 'Sliding Lower Third (Motion title animation)' }]);

    // Speed ramp detected
    const kayak = clips.find((clip) => clip.name === 'Kayak fast');
    expect(kayak?.frameleaf?.speedRamp).toBe(true);
    expect(kayak?.frameleaf?.speed).toBe(1.5);

    // Disabled clip reported as notice
    expect(project.notices?.some((n) => n.code === 'clips-disabled' && n.subject === '1')).toBe(true);

    // Maps cleanly to a valid Studio graph AND reports Motion title animation + preserves transform
    await expectValidGraph(project);
    const { graph, losses } = mapInterchangeTimeline(timeline, {
      source: project.source,
      seed: 'fcp-test',
      now: 1_763_000_000_000,
      resolveMedia: (ref) => library[ref.name] ?? null,
      fonts,
    });
    const textItem = (graph as { timeline: { items: Record<string, unknown>[] } }).timeline.items.find(
      (item) => item.type === 'text',
    );
    expect(textItem?.transform).toMatchObject({ x: -120, y: 310 });
    expect(losses.some((loss) => loss.code === 'effect-dropped' && /Motion title animation/.test(loss.what))).toBe(
      true,
    );
  });

  it('emits an untested-version notice for newer library versions', async () => {
    const zip = buildFcpBundle('99.0');
    const project = await readAppleLibrary(zipSourceOf(zip), { fileName: 'Future.fcpbundle' });
    expect(project.notices?.some((n) => n.code === 'version-untested' && n.subject === '99.0')).toBe(true);
  });
});

describe('readAppleLibrary — iMovie (.imovielibrary)', () => {
  const buildImovieLibrary = () => {
    const eventDb = buildSqliteBuffer((db) => {
      db.exec(`
        CREATE TABLE Z_METADATA (Z_VERSION INTEGER, Z_PLIST BLOB);
        CREATE TABLE ZASSET (Z_PK INTEGER PRIMARY KEY, ZIDENTIFIER TEXT, ZNAME TEXT, ZURL TEXT, ZDATA BLOB);
        CREATE TABLE ZOBJECT (Z_PK INTEGER PRIMARY KEY, ZIDENTIFIER TEXT, ZNAME TEXT, ZDATA BLOB);
      `);
      db.prepare(`INSERT INTO Z_METADATA (Z_VERSION, Z_PLIST) VALUES (1, ?)`).run(
        encodeBinaryPlist({ FFLibraryAppName: 'iMovie', FFLibraryVersion: '10.4' }),
      );
      db.prepare(`INSERT INTO ZASSET (ZIDENTIFIER, ZNAME, ZURL, ZDATA) VALUES (?, ?, ?, ?)`).run(
        'asset-lake',
        'Lake morning.mov',
        'file:///Users/aj/Movies/Lake%20morning.mov',
        encodeKeyedArchive({
          $class: 'FFAsset',
          identifier: 'asset-lake',
          name: 'Lake morning.mov',
          url: 'file:///Users/aj/Movies/Lake%20morning.mov',
          duration: '60s',
          width: 1920,
          height: 1080,
          fps: 30,
          hasVideo: true,
          hasAudio: true,
        }),
      );
      db.prepare(`INSERT INTO ZASSET (ZIDENTIFIER, ZNAME, ZURL, ZDATA) VALUES (?, ?, ?, ?)`).run(
        'asset-bundled-sound',
        'Upbeat',
        'file:///Applications/iMovie.app/Contents/Resources/Sound%20Effects/Theme%20Music/Upbeat.caf',
        encodeKeyedArchive({
          $class: 'FFAsset',
          identifier: 'asset-bundled-sound',
          name: 'Upbeat',
          url: 'file:///Applications/iMovie.app/Contents/Resources/Sound%20Effects/Theme%20Music/Upbeat.caf',
          duration: '45s',
          hasVideo: false,
          hasAudio: true,
        }),
      );

      const sequence = encodeKeyedArchive({
        $class: 'FFAnchoredSequence',
        name: 'Summer Vacation',
        fps: 30,
        width: 1920,
        height: 1080,
        spine: [
          {
            $class: 'FFAnchoredGeneratorComponent',
            name: 'Travel Map',
            effectName: 'Watercolor Travel Map',
            duration: '3s',
          },
          {
            $class: 'FFAnchoredClip',
            name: 'Lake sepia',
            assetRef: 'asset-lake',
            start: '0s',
            duration: '5s',
            filters: [{ name: 'Sepia' }, { name: 'Comic Book' }],
            anchoredItems: [
              {
                $class: 'FFAnchoredTitleComponent',
                name: 'Opening Title',
                titleStyle: 'Reveal',
                text: 'Summer at the Lake',
                offset: '0.5s',
                duration: '3s',
                lane: 1,
              },
              {
                $class: 'FFAnchoredAudioComponent',
                name: 'Upbeat',
                assetRef: 'asset-bundled-sound',
                offset: '0s',
                duration: '8s',
                lane: -1,
                audioRole: 'music',
              },
            ],
          },
          {
            $class: 'FFAnchoredTransition',
            name: 'Cross Blur',
            offset: '7.5s',
            duration: '1s',
          },
          {
            $class: 'FFAnchoredClip',
            name: 'Lake bw',
            assetRef: 'asset-lake',
            start: '10s',
            duration: '4s',
            filters: [{ name: 'Black & White' }],
          },
        ],
      });

      db.prepare(`INSERT INTO ZOBJECT (ZIDENTIFIER, ZNAME, ZDATA) VALUES (?, ?, ?)`).run(
        'seq-imovie',
        'Summer Vacation',
        sequence,
      );
    });

    return buildZip([{ name: 'iMovie Library.imovielibrary/Summer/CurrentVersion.fcpevent', data: eventDb }]);
  };

  it('maps iMovie title styles & filters, drops animated maps, and turns bundled Apple audio into placeholders', async () => {
    const zip = buildImovieLibrary();
    const { project } = await readInterchangeFile('iMovie Library.imovielibrary', zip);
    expect(project.source).toBe('imovie');
    expect(project.timelines).toHaveLength(1);
    const timeline = project.timelines[0];
    const clips = allClips(timeline.tracks);

    // Animated map generator -> generator: 'other' (reported as generator-dropped)
    const mapClip = clips.find((c) => c.name === 'Watercolor Travel Map');
    expect(mapClip?.mediaReference).toEqual({
      kind: 'generator',
      generator: 'other',
      name: 'Watercolor Travel Map',
    });

    // iMovie filter Sepia -> CDL look; Comic Book -> dropped effect
    const sepiaClip = clips.find((c) => c.name === 'Lake sepia');
    expect(sepiaClip?.frameleaf?.grade?.cdl).toBeDefined();
    expect(sepiaClip?.frameleaf?.effects).toEqual([{ name: 'Comic Book' }]);

    // iMovie title style Reveal -> mapped Studio style + animation reported
    const titleClip = clips.find((c) => c.name === 'Opening Title');
    expect(titleClip?.frameleaf?.title).toMatchObject({ text: 'Summer at the Lake', font: 'Inter', align: 'center' });
    expect(titleClip?.frameleaf?.effects).toEqual([{ name: 'Reveal (iMovie title animation)' }]);

    // Apple bundled soundtrack -> NEVER external, always a named placeholder
    const soundClip = clips.find((c) => c.name === 'Upbeat');
    expect(soundClip?.mediaReference).toEqual({ kind: 'missing', name: 'iMovie sound: Upbeat' });

    // Valid Studio graph with expected losses reported
    await expectValidGraph(project, true);
    const { losses } = mapInterchangeTimeline(timeline, {
      source: project.source,
      seed: 'imovie-test',
      now: 1_763_000_000_000,
      resolveMedia: (ref) => library[ref.name] ?? null,
      fonts,
    });
    expect(losses.some((l) => l.code === 'generator-dropped' && /Travel Map/.test(l.what))).toBe(true);
    expect(losses.some((l) => l.code === 'grade-approximated')).toBe(true);
    expect(losses.some((l) => l.code === 'effect-dropped' && l.what === 'Comic Book')).toBe(true);
    expect(losses.some((l) => l.code === 'media-missing' && /iMovie sound: Upbeat/.test(l.clip))).toBe(true);
  });
});

describe('readAppleLibrary — malformed and edge-case files', () => {
  it('rejects non-ZIP garbage', async () => {
    await expect(readInterchangeFile('Bad.fcpbundle', Buffer.from('not a zip file'))).rejects.toThrow(
      InterchangeReadError,
    );
  });

  it('rejects a ZIP with no .fcpevent or .flexolibrary database', async () => {
    const emptyZip = buildZip([{ name: 'Empty.fcpbundle/README.txt', data: Buffer.from('hello') }]);
    await expect(readInterchangeFile('Empty.fcpbundle', emptyZip)).rejects.toThrow(/no Final Cut Pro or iMovie event/i);
  });

  it('rejects a corrupted or non-SQLite .fcpevent file', async () => {
    const corruptZip = buildZip([
      { name: 'Bad.imovielibrary/Event/CurrentVersion.fcpevent', data: Buffer.from('corrupt-bytes-not-sqlite') },
    ]);
    await expect(readInterchangeFile('Bad.imovielibrary', corruptZip)).rejects.toThrow(/damaged or protected/i);
  });

  it('rejects a SQLite database whose ZDATA blob is malformed', async () => {
    const badBlobDb = buildSqliteBuffer((db) => {
      db.exec(`CREATE TABLE ZOBJECT (Z_PK INTEGER PRIMARY KEY, ZNAME TEXT, ZDATA BLOB);`);
      db.prepare(`INSERT INTO ZOBJECT (ZNAME, ZDATA) VALUES ('Broken', ?)`).run(Buffer.from('bplist00-corrupt'));
    });
    const zip = buildZip([{ name: 'Bad.fcpbundle/Event/CurrentVersion.fcpevent', data: badBlobDb }]);
    await expect(readInterchangeFile('Bad.fcpbundle', zip)).rejects.toThrow(InterchangeReadError);
  });

  it('rejects an empty library with no timelines', async () => {
    const emptyDb = buildSqliteBuffer((db) => {
      db.exec(`CREATE TABLE ZOBJECT (Z_PK INTEGER PRIMARY KEY, ZNAME TEXT, ZDATA BLOB);`);
    });
    const zip = buildZip([{ name: 'NoTimelines.imovielibrary/Event/CurrentVersion.fcpevent', data: emptyDb }]);
    await expect(readInterchangeFile('NoTimelines.imovielibrary', zip)).rejects.toThrow(/no timelines/i);
  });
});
