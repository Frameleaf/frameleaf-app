import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { readZipEntry } from 'src/utils/studio-bundle.js';
import { InterchangeMedia, mapInterchangeTimeline } from 'src/utils/studio-interchange/map.js';
import { Clip, seconds } from 'src/utils/studio-interchange/model.js';
import { InterchangeReadError } from 'src/utils/studio-interchange/readers/common.js';
import { readImovieMobile } from 'src/utils/studio-interchange/readers/imovie-mobile.js';
import { readInterchangeFile } from 'src/utils/studio-interchange/readers/index.js';
import { readBinaryPlistDocument, readPlist, unarchiveKeyedPlist } from 'src/utils/studio-interchange/readers/plist.js';
import { MAX_DOCUMENT_BYTES } from 'src/utils/studio-interchange/readers/zip-limits.js';

const repoRoot = fileURLToPath(new URL('../../../../../', import.meta.url));
const folder = join(repoRoot, 'server', 'test', 'fixtures', 'studio-interchange', 'imovie-mobile');
const schema = JSON.parse(readFileSync(join(repoRoot, 'studio', 'graph-schema-v1.json'), 'utf8'));
const protocolPath = join(repoRoot, 'studio', 'tools', 'graph-protocol.mjs');
const loadProtocol = (): Promise<{ validate: (schema: unknown, value: unknown) => string[] }> => import(protocolPath);

const sourceOf = (bytes: Buffer) => ({
  size: bytes.length,
  read: (position: number, length: number) => Promise.resolve(bytes.subarray(position, position + length)),
});

const crc32 = (data: Buffer): number => {
  let crc = 0xff_ff_ff_ff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (0xed_b8_83_20 & -(crc & 1));
    }
  }
  return (crc ^ 0xff_ff_ff_ff) >>> 0;
};

/** Builds a minimal valid ZIP archive in memory (STORE or DEFLATE, optional fake uncompressed size). */
const makeZip = (
  entries: { name: string; data: Buffer; deflate?: boolean; declaredUncompressedSize?: number }[],
): Buffer => {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const method = entry.deflate ? 8 : 0;
    const body = entry.deflate ? deflateRawSync(entry.data) : entry.data;
    const crc = crc32(entry.data);
    const uncompressedSize = entry.declaredUncompressedSize ?? entry.data.length;

    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04_03_4b_50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(uncompressedSize, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    nameBytes.copy(local, 30);

    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02_01_4b_50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(uncompressedSize, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);

    localParts.push(local, body);
    centralParts.push(central);
    offset += local.length + body.length;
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

const mediaFacts = (assetId: string, kind: InterchangeMedia['kind'], durationSeconds: number): InterchangeMedia => ({
  assetId,
  kind,
  width: kind === 'audio' ? 0 : 1920,
  height: kind === 'audio' ? 0 : 1080,
  fps: kind === 'image' ? 0 : 30,
  frameCount: kind === 'image' ? null : durationSeconds * 30,
  durationSeconds,
});

describe('readImovieMobile', () => {
  it('reads a binary plist .iMovieMobile fixture with carried media, transition, title, speed and music', async () => {
    const raw = readFileSync(join(folder, 'lake-day.iMovieMobile'));
    const result = await readImovieMobile(sourceOf(raw));

    expect(result.project).toMatchObject({ source: 'imovie', sourceVersion: '3' });
    expect(result.document?.extension).toBe('plist');
    expect(result.document?.bytes.subarray(0, 8).toString('latin1')).toBe('bplist00');

    // Carried media entries are exposed by the exact keys the clips reference, excluding __MACOSX and Info.plist.
    expect(result.carried.keys().toArray().toSorted()).toEqual([
      'Media/Campfire.wav',
      'Media/Kayak.mp4',
      'Media/Lake morning.mov',
    ]);
    const carriedBytes = await readZipEntry(sourceOf(raw), result.carried.get('Media/Lake morning.mov')!, 1024);
    expect(carriedBytes.toString('utf8')).toBe('fake-mov-lake-morning-bytes');

    const [timeline] = result.project.timelines;
    expect(timeline).toMatchObject({
      name: 'Lake day',
      rate: { num: 30, den: 1 },
      canvas: { width: 1920, height: 1080 },
    });
    expect(timeline.tracks.map((track) => [track.kind, track.name])).toEqual([
      ['video', 'V1'],
      ['video', 'Titles'],
      ['audio', 'Music'],
    ]);

    const [video, titles, music] = timeline.tracks;
    expect(video.children.map((item) => item.type)).toEqual(['clip', 'transition', 'clip']);
    const [lake, dissolve, kayak] = video.children;
    expect(lake).toMatchObject({
      name: 'Lake morning',
      mediaReference: { kind: 'external', key: 'Media/Lake morning.mov', name: 'Lake morning.mov' },
    });
    expect(seconds((lake as Clip).sourceRange.startTime)).toBe(2);
    expect(seconds((lake as Clip).sourceRange.duration)).toBe(6);
    expect((lake as Clip).markers).toEqual([expect.objectContaining({ name: 'Sunrise', color: 'YELLOW' })]);

    expect(dissolve).toMatchObject({
      type: 'transition',
      name: 'Cross Dissolve',
      inOffset: { value: 15 },
      outOffset: { value: 15 },
    });

    expect(kayak).toMatchObject({
      name: 'Kayak',
      mediaReference: { kind: 'external', key: 'Media/Kayak.mp4', name: 'Kayak.mp4' },
      frameleaf: { speed: 2, volumeDb: -6.02 },
    });

    expect(titles.children.at(0)).toMatchObject({
      type: 'clip',
      mediaReference: { kind: 'generator', generator: 'title' },
      frameleaf: { title: { text: 'Morning on the lake', font: 'Inter', size: 72 } },
    });

    expect(music.children.at(0)).toMatchObject({
      type: 'clip',
      name: 'Campfire',
      mediaReference: { kind: 'external', key: 'Media/Campfire.wav', name: 'Campfire.wav', facts: { kind: 'audio' } },
      frameleaf: { fadeInSeconds: 0.5, fadeOutSeconds: 1 },
    });
  });

  it('reads an NSKeyedArchiver binary plist fixture, resolving carried media by basename and reporting disabled clips', async () => {
    const raw = readFileSync(join(folder, 'keyed-archive.iMovieMobile'));
    const result = await readImovieMobile(sourceOf(raw));

    expect(result.project).toMatchObject({ source: 'imovie', sourceVersion: '4' });
    expect(result.project.notices).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'clips-disabled', subject: '1' })]),
    );
    const [timeline] = result.project.timelines;
    expect(timeline).toMatchObject({ name: 'Mountain bike', rate: { num: 25, den: 1 } });
    const [trail, transition, summit] = timeline.tracks[0].children;
    expect(trail).toMatchObject({
      name: 'Trail',
      mediaReference: { kind: 'external', key: 'Media/Trail.mov', name: 'Trail.mov' },
      frameleaf: { speedRamp: true, effects: [{ name: 'Blockbuster' }] },
    });
    expect(transition).toMatchObject({ type: 'transition', name: 'Fade Through Black' });
    expect(summit).toMatchObject({
      name: 'Summit',
      mediaReference: { kind: 'external', key: 'Media/Summit.mov', name: 'Summit.mov' },
      frameleaf: { speed: -1 },
    });
  });

  it('reads an XML plist fixture through readInterchangeFile', async () => {
    const raw = readFileSync(join(folder, 'xml-project.iMovieMobile'));
    const result = await readInterchangeFile('Holiday.iMovieMobile', raw);

    expect(result.project).toMatchObject({ source: 'imovie', sourceVersion: '2' });
    expect(result.project.timelines[0]).toMatchObject({
      name: 'Holiday',
      rate: { num: 24, den: 1 },
      canvas: { width: 1280, height: 720 },
    });
    expect(result.carried.has('Media/Ridge.jpg')).toBe(true);
  });

  it('maps every fixture to a valid Studio graph', async () => {
    const { validate } = await loadProtocol();
    const library: Record<string, InterchangeMedia> = {
      'Lake morning.mov': mediaFacts('0198a1c2-0000-7000-8000-000000000001', 'video', 60),
      'Kayak.mp4': mediaFacts('0198a1c2-0000-7000-8000-000000000002', 'video', 30),
      'Campfire.wav': mediaFacts('0198a1c2-0000-7000-8000-000000000003', 'audio', 120),
      'Trail.mov': mediaFacts('0198a1c2-0000-7000-8000-000000000004', 'video', 40),
      'Summit.mov': mediaFacts('0198a1c2-0000-7000-8000-000000000005', 'video', 40),
      'Ridge.jpg': mediaFacts('0198a1c2-0000-7000-8000-000000000006', 'image', 0),
    };
    for (const name of ['lake-day.iMovieMobile', 'keyed-archive.iMovieMobile', 'xml-project.iMovieMobile']) {
      const { project } = await readImovieMobile(sourceOf(readFileSync(join(folder, name))));
      for (const timeline of project.timelines) {
        const { graph } = mapInterchangeTimeline(timeline, {
          source: project.source,
          seed: name,
          now: 0,
          resolveMedia: (ref) => library[ref.name] ?? null,
          fonts: new Set(['Inter']),
        });
        expect(validate(schema, graph), name).toEqual([]);
      }
    }
  });

  it('refuses malformed archives and project plists', async () => {
    await expect(readImovieMobile(sourceOf(Buffer.from('not a zip archive')))).rejects.toThrow(InterchangeReadError);

    const noProject = makeZip([{ name: 'Media/clip.mov', data: Buffer.from('bytes') }]);
    await expect(readImovieMobile(sourceOf(noProject))).rejects.toMatchObject({ code: 'empty' });

    const badBplist = makeZip([{ name: 'Project.plist', data: Buffer.from('bplist00truncated') }]);
    await expect(readImovieMobile(sourceOf(badBplist))).rejects.toMatchObject({ code: 'malformed' });

    const badXml = makeZip([{ name: 'Project.plist', data: Buffer.from('<plist><dict><key>a</key></plist>') }]);
    await expect(readImovieMobile(sourceOf(badXml))).rejects.toMatchObject({ code: 'malformed' });

    const emptyClips = makeZip([
      {
        name: 'Project.plist',
        data: Buffer.from('<?xml version="1.0"?><plist version="1.0"><dict><key>clips</key><array/></dict></plist>'),
      },
    ]);
    await expect(readImovieMobile(sourceOf(emptyClips))).rejects.toMatchObject({ code: 'empty' });
  });

  it('refuses oversized project plists and ZIP expansion bombs', async () => {
    // Oversized plist rejected directly by byte bound.
    expect(() => readPlist(Buffer.alloc(128), { maxBytes: 64 })).toThrow(
      expect.objectContaining({ code: 'too-large' }),
    );

    // ZIP entry declaring an uncompressed Project.plist larger than MAX_DOCUMENT_BYTES.
    const declaredBomb = makeZip([
      {
        name: 'Project.plist',
        data: Buffer.from('<plist/>'),
        deflate: true,
        declaredUncompressedSize: MAX_DOCUMENT_BYTES + 1,
      },
    ]);
    await expect(readImovieMobile(sourceOf(declaredBomb))).rejects.toMatchObject({ code: 'too-large' });
  });

  it('refuses binary plist cycles, DAG expansion bombs, XML entity bombs and keyed-archive bombs', async () => {
    // 1. Self-referencing binary plist array (cycle).
    const bplistCycle = Buffer.concat([
      Buffer.from('bplist00'),
      Buffer.from([0xa1, 0x00]),
      Buffer.from([0x08]),
      Buffer.from([0, 0, 0, 0, 0, 0, 1, 1]),
      Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]),
      Buffer.from([0, 0, 0, 0, 0, 0, 0, 0]),
      Buffer.from([0, 0, 0, 0, 0, 0, 0, 10]),
    ]);
    expect(() => readBinaryPlistDocument(bplistCycle)).toThrow(expect.objectContaining({ code: 'too-complex' }));

    // 2. Binary plist DAG expansion bomb: 24 levels, each array pointing 2x at the next (2^24 > 200k reads).
    const levels = 24;
    const objects: Buffer[] = [];
    const offsets: number[] = [];
    let pos = 8;
    for (let i = 0; i < levels; i++) {
      offsets.push(pos);
      const node = Buffer.from([0xa2, i + 1, i + 1]);
      objects.push(node);
      pos += node.length;
    }
    offsets.push(pos);
    objects.push(Buffer.from([0x50])); // empty ASCII string leaf
    pos += 1;
    const table = Buffer.from(offsets);
    const trailer = Buffer.alloc(32);
    trailer[6] = 1;
    trailer[7] = 1;
    trailer.writeBigUInt64BE(BigInt(levels + 1), 8);
    trailer.writeBigUInt64BE(0n, 16);
    trailer.writeBigUInt64BE(BigInt(pos), 24);
    const dagBomb = Buffer.concat([Buffer.from('bplist00'), ...objects, table, trailer]);
    await expect(readImovieMobile(sourceOf(makeZip([{ name: 'Project.plist', data: dagBomb }])))).rejects.toMatchObject(
      { code: 'too-complex' },
    );

    // 3. XML billion-laughs entity expansion bomb inside Project.plist.
    const xmlBomb = Buffer.from(
      '<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY a "aaaaaaaa"><!ENTITY b "&a;&a;&a;&a;">]><plist><string>&b;</string></plist>',
    );
    await expect(readImovieMobile(sourceOf(makeZip([{ name: 'Project.plist', data: xmlBomb }])))).rejects.toThrow(
      InterchangeReadError,
    );

    // 4. NSKeyedArchiver cyclic $objects reference.
    expect(() =>
      unarchiveKeyedPlist({
        $archiver: 'NSKeyedArchiver',
        $top: { root: { $uid: 1 } },
        $objects: ['$null', { self: { $uid: 1 } }],
      }),
    ).toThrow(expect.objectContaining({ code: 'too-complex' }));

    // 5. NSKeyedArchiver DAG expansion bomb.
    const keyedObjects: Record<string, unknown>[] = [{ $null: true }];
    for (let i = 1; i <= 24; i++) {
      keyedObjects.push({ 'NS.objects': [{ $uid: i + 1 }, { $uid: i + 1 }] });
    }
    keyedObjects.push({ leaf: 'x' });
    expect(() =>
      unarchiveKeyedPlist(
        {
          $archiver: 'NSKeyedArchiver',
          $top: { root: { $uid: 1 } },
          $objects: keyedObjects as never,
        },
        { maxReads: 1000 },
      ),
    ).toThrow(expect.objectContaining({ code: 'too-complex' }));
  });
});
