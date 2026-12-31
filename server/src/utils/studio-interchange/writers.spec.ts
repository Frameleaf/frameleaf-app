import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { InterchangeMedia, mapInterchangeTimeline } from 'src/utils/studio-interchange/map.js';
import { Clip, Stack, Timeline, Track, seconds } from 'src/utils/studio-interchange/model.js';
import { readAaf } from 'src/utils/studio-interchange/readers/aaf.js';
import { readEdl } from 'src/utils/studio-interchange/readers/edl.js';
import { readFcp7Xml } from 'src/utils/studio-interchange/readers/fcp7.js';
import { readFcpxml } from 'src/utils/studio-interchange/readers/fcpxml.js';
import { readOtio } from 'src/utils/studio-interchange/readers/otio.js';
import { unmapStudioGraph } from 'src/utils/studio-interchange/unmap.js';
import { SEND_BACK_FILES, SendBackFormat, sendBackReport } from 'src/utils/studio-interchange/writers.js';

const fixtures = fileURLToPath(new URL('../../../test/fixtures/studio-interchange/', import.meta.url));
const lake = readFcpxml(readFileSync(join(fixtures, 'lake-day.fcpxml'))).timelines[0];

/** A clip or a nest, read without telling them apart. */
type Child = Omit<Clip, 'type'> & Omit<Stack, 'type'>;

/** Clip name, start and length on each track, in seconds rounded to frames. */
const layout = (timeline: Timeline, kind?: Track['kind']) =>
  timeline.tracks
    .filter((track) => !kind || track.kind === kind)
    .map((track) => {
      let position = 0;
      const out: [string, number, number][] = [];
      for (const child of track.children) {
        if (child.type === 'transition') {
          continue;
        }
        const duration = child.sourceRange ? seconds(child.sourceRange.duration) : 0;
        if (child.type === 'clip' && child.mediaReference.kind === 'external') {
          out.push([child.mediaReference.name, Math.round(position * 25), Math.round(duration * 25)]);
        }
        position += duration;
      }
      return out;
    })
    .filter((track) => track.length > 0);

const readBack: Record<SendBackFormat, (data: string | Buffer) => Timeline> = {
  otio: (data) => readOtio(data as string).timelines[0],
  fcpxml: (data) => readFcpxml(data as string).timelines[0],
  fcp7: (data) => readFcp7Xml(data as string).timelines[0],
  aaf: (data) => readAaf(data as Buffer).timelines[0],
  edl: (data) => readEdl(data as string, { rate: { num: 25, den: 1 } }).timelines[0],
};

describe('writers', () => {
  it.each(['otio', 'fcpxml', 'fcp7'] as const)('keeps # and ? in a file name part of the %s path', (format) => {
    const timeline = structuredClone(lake);
    for (const track of timeline.tracks) {
      for (const child of track.children) {
        if (child.type === 'clip' && child.mediaReference.kind === 'external') {
          child.mediaReference.key = 'media/Clip #2?.mov';
        }
      }
    }
    const written = SEND_BACK_FILES[format].write(timeline);
    expect(written).toContain('media/Clip%20%232%3F.mov');
    expect(written).not.toContain('Clip%20#2');
  });

  it.each(['otio', 'fcpxml', 'fcp7', 'aaf'] as const)(
    'writes %s that reads back to the same clips in the same places',
    (format) => {
      const written = SEND_BACK_FILES[format].write(lake);
      const back = readBack[format](written);
      expect(back.rate).toEqual(lake.rate);
      expect(layout(back).flat().map(String).toSorted()).toEqual(layout(lake).flat().map(String).toSorted());
      // Transitions survive.
      expect(back.tracks.some((track) => track.children.some((child) => child.type === 'transition'))).toBe(true);
    },
  );

  it('writes an AAF that preserves speed, audio gain, fades, markers and #/? in file names', () => {
    const timeline = project([
      {
        kind: 'video',
        name: 'V1',
        children: [clip({ speed: 2 }, 10, 'Clip #2?.mov')],
      },
      {
        kind: 'audio',
        name: 'A1',
        children: [
          {
            type: 'clip',
            name: 'Campfire',
            sourceRange: range(2, 6),
            mediaReference: { kind: 'external', key: 'Campfire.wav', name: 'Campfire.wav', facts: { kind: 'audio' } },
            frameleaf: { volumeDb: -6, fadeInSeconds: 0.4, fadeOutSeconds: 0.8 },
          },
        ],
      },
    ]);
    timeline.markers = [{ name: 'Chapter 1', markedRange: range(3, 0) }];

    const bytes = SEND_BACK_FILES.aaf.write(timeline) as Buffer;
    expect(Buffer.isBuffer(bytes)).toBe(true);
    const parsed = readAaf(bytes);
    expect(parsed.source).toBe('aaf');
    expect(parsed.sourceVersion).toContain('Frameleaf Studio');
    const [back] = parsed.timelines;
    const videoClip = firstChild(back, 'video');
    expect(videoClip.mediaReference).toMatchObject({ kind: 'external', name: 'Clip #2?.mov' });
    expect(videoClip.frameleaf?.speed).toBe(2);
    expect(seconds(videoClip.sourceRange.startTime)).toBeCloseTo(10);
    const audioClip = firstChild(back, 'audio');
    expect(audioClip.frameleaf?.volumeDb).toBeCloseTo(-6, 1);
    expect(audioClip.frameleaf?.fadeInSeconds).toBeCloseTo(0.4, 2);
    expect(audioClip.frameleaf?.fadeOutSeconds).toBeCloseTo(0.8, 2);
    expect(back.markers).toHaveLength(1);
    expect(back.markers?.[0].name).toBe('Chapter 1');
  });

  it('writes an EDL of the first picture track and the sound, which reads back', () => {
    const back = readBack.edl(SEND_BACK_FILES.edl.write(lake));
    expect(layout(back, 'video')[0]).toEqual(layout(lake, 'video')[0]);
    expect(layout(back, 'audio').flat()).toEqual(layout(lake, 'audio').flat());
  });

  it('keeps speed, titles and levels where the format carries them', () => {
    const otio = readOtio(SEND_BACK_FILES.otio.write(lake)).timelines[0];
    const clips = otio.tracks.flatMap((track) => track.children);
    expect(clips.find((child) => child.type === 'clip' && child.name === 'Kayak')).toMatchObject({
      frameleaf: { speed: 2 },
    });
    expect(clips.find((child) => child.type === 'clip' && child.name === 'Lake day')).toMatchObject({
      mediaReference: { generator: 'title' },
      frameleaf: { title: { text: 'Lake day' } },
    });
    const fcp7 = readFcp7Xml(SEND_BACK_FILES.fcp7.write(lake)).timelines[0];
    const campfire = fcp7.tracks
      .flatMap((track) => track.children)
      .find((child) => child.type === 'clip' && child.name === 'Campfire');
    expect(campfire).toMatchObject({ frameleaf: { volumeDb: -6 } });
  });

  /** One 10 s project of the given clips, on V1 (and A1 …). */
  const project = (tracks: Track[]): Timeline => ({
    name: 'Made here',
    rate: { num: 25, den: 1 },
    canvas: { width: 1920, height: 1080 },
    tracks,
  });
  const range = (start: number, duration: number) => ({
    startTime: { value: start * 25, rate: 25 },
    duration: { value: duration * 25, rate: 25 },
  });
  const clip = (frameleaf: Clip['frameleaf'], start = 10, name = 'Kayak.mp4'): Clip => ({
    type: 'clip',
    name,
    sourceRange: range(start, 4),
    mediaReference: { kind: 'external', key: name, name, facts: { kind: 'video' } },
    frameleaf,
  });
  const firstChild = (timeline: Timeline, kind: Track['kind'] = 'video') =>
    timeline.tracks.find((track) => track.kind === kind)!.children.at(0) as unknown as Child;

  it.each(['otio', 'fcpxml', 'fcp7', 'aaf'] as const)(
    'plays the same part of a retimed or reversed clip in %s',
    (format) => {
      for (const speed of [2, 0.5, -1, -2]) {
        const back = firstChild(
          readBack[format](
            SEND_BACK_FILES[format].write(project([{ kind: 'video', name: 'V1', children: [clip({ speed })] }])),
          ),
        );
        expect(back.frameleaf?.speed).toBe(speed);
        expect(seconds(back.sourceRange.startTime)).toBeCloseTo(10);
      }
    },
  );

  it('maps a retimed clip over its own time in Final Cut Pro XML', () => {
    const xml = SEND_BACK_FILES.fcpxml.write(project([{ kind: 'video', name: 'V1', children: [clip({ speed: 2 })] }]));
    expect(xml).toContain('<timept time="250/25s" value="250/25s" interp="linear"/>');
    expect(xml).toContain('<timept time="350/25s" value="450/25s" interp="linear"/>');
  });

  it.each(['otio', 'fcpxml', 'fcp7'] as const)('keeps a picture move in %s', (format) => {
    const transform = { scale: 1.2, x: 96, y: -27, rotation: 3, opacity: 0.5 };
    const written = SEND_BACK_FILES[format].write(
      project([{ kind: 'video', name: 'V1', children: [clip({ transform })] }]),
    );
    const back = firstChild(readBack[format](written)).frameleaf?.transform;
    expect(back?.x).toBeCloseTo(96);
    expect(back?.y).toBeCloseTo(-27);
    expect(back).toMatchObject({ scale: 1.2, rotation: 3, opacity: 0.5 });
  });

  it('keeps the trim of a nest, and its sound once', () => {
    const inner = { ...clip(undefined, 0), sourceRange: range(0, 20) };
    const nest = (kind: Track['kind']): Stack => ({
      type: 'stack',
      name: 'Nest',
      sourceRange: range(5, 4),
      tracks: [{ kind, name: 'Inner', children: [inner] }],
    });
    const back = readFcp7Xml(
      SEND_BACK_FILES.fcp7.write(
        project([
          { kind: 'video', name: 'V1', children: [nest('video')] },
          { kind: 'audio', name: 'A1', children: [nest('audio')] },
        ]),
      ),
    ).timelines[0];
    for (const kind of ['video', 'audio'] as const) {
      const stack = firstChild(back, kind);
      expect(seconds(stack.sourceRange.startTime)).toBe(5);
      expect(stack.tracks.map((track) => track.kind)).toEqual([kind]);
    }
  });

  it('names the picture moves and sound tracks a file leaves behind', () => {
    const sound = Array.from({ length: 6 }, (_, index): Track => ({
      kind: 'audio',
      name: `A${index + 1}`,
      children: [clip(undefined, 0, `Sound ${index + 1}.wav`)],
    }));
    const timeline = project([{ kind: 'video', name: 'V1', children: [clip({ transform: { x: 9 } })] }, ...sound]);
    expect(sendBackReport(timeline, 'edl')).toEqual([
      { code: 'picture-moves', clips: ['Kayak.mp4'] },
      { code: 'upper-tracks', clips: ['Sound 5.wav', 'Sound 6.wav'] },
    ]);
    expect(sendBackReport(timeline, 'otio')).toEqual([{ code: 'picture-moves', clips: ['Kayak.mp4'] }]);
    expect(sendBackReport(timeline, 'fcpxml')).toEqual([]);
  });

  it('says what each kind of file leaves behind, naming the clips', () => {
    expect(sendBackReport(lake, 'edl')).toEqual(
      expect.arrayContaining([
        { code: 'titles', clips: ['Lake day'] },
        { code: 'upper-tracks', clips: ['Lake day'] },
        { code: 'effects', clips: ['Lake morning', 'Kayak'] },
        { code: 'nests', clips: ['Ridge pan'] },
      ]),
    );
    expect(sendBackReport(lake, 'otio').map((note) => note.code)).toEqual(['effects', 'picture-moves']);
    expect(sendBackReport(lake, 'aaf')).toEqual(
      expect.arrayContaining([
        { code: 'titles', clips: ['Lake day'] },
        { code: 'effects', clips: ['Lake morning', 'Kayak'] },
        { code: 'nests', clips: ['Ridge pan'] },
      ]),
    );
  });
});

describe('unmapStudioGraph', () => {
  it('sends picture moves, and a nest as its picture and its sound', () => {
    const window = { from: 0, durationInFrames: 50, sourceStart: 25, sourceFps: 25 };
    const inner = [
      { id: 'v', trackId: 'iv', type: 'video', mediaId: 'm', from: 0, durationInFrames: 100 },
      { id: 'a', trackId: 'ia', type: 'audio', mediaId: 'm', from: 0, durationInFrames: 100 },
    ];
    const back = unmapStudioGraph(
      {
        metadata: { width: 1920, height: 1080, fps: 25 },
        timeline: {
          tracks: [
            { id: 'v1', kind: 'video', order: 0 },
            { id: 'v2', kind: 'video', order: 1 },
            { id: 'a1', kind: 'audio', order: 2 },
          ],
          items: [
            {
              id: 'moved',
              trackId: 'v1',
              type: 'video',
              mediaId: 'm',
              from: 0,
              durationInFrames: 50,
              sourceWidth: 3840,
              sourceHeight: 2160,
              transform: { x: 96, y: -27, width: 2304, height: 1296, rotation: 3 },
            },
            { id: 'nest', trackId: 'v2', type: 'composition', compositionId: 'c', linkedGroupId: 'g', ...window },
            { id: 'sound', trackId: 'a1', type: 'audio', compositionId: 'c', linkedGroupId: 'g', ...window },
          ],
          compositions: [
            {
              id: 'c',
              name: 'Nest',
              items: inner,
              tracks: [
                { id: 'iv', kind: 'video', order: 0 },
                { id: 'ia', kind: 'audio', order: 1 },
              ],
            },
          ],
        },
      } as never,
      () => ({ name: 'Kayak.mp4' }),
    );
    const [nest, moved, sound] = back.tracks.map((track) => track.children.at(0) as unknown as Child);
    expect(moved.frameleaf?.transform).toEqual({ scale: 1.2, x: 96, y: -27, rotation: 3, opacity: 1 });
    expect(nest).toMatchObject({ type: 'stack', tracks: [{ kind: 'video' }] });
    expect(sound).toMatchObject({
      type: 'stack',
      tracks: [{ kind: 'audio' }],
      sourceRange: { startTime: { value: 25 } },
    });
    expect(nest.tracks).toHaveLength(1);
    expect(sound.tracks).toHaveLength(1);
  });

  it('turns a Studio project back into the timeline it came from', () => {
    const files: Record<string, InterchangeMedia> = {};
    let next = 1;
    const { graph } = mapInterchangeTimeline(lake, {
      source: 'finalcut',
      seed: 'unmap',
      now: 0,
      fonts: new Set(['Inter']),
      resolveMedia: (reference) => {
        files[reference.name] ??= {
          assetId: `0198a1c2-0000-7000-8000-${String(next++).padStart(12, '0')}`,
          kind: reference.facts?.kind ?? 'video',
          width: 1920,
          height: 1080,
          fps: 25,
          frameCount: 25 * 120,
          durationSeconds: 120,
        };
        return files[reference.name];
      },
    });
    const names = new Map(Object.entries(files).map(([name, media]) => [media.assetId, name]));
    const back = unmapStudioGraph(graph as never, (id) => (names.has(id) ? { name: names.get(id)! } : undefined));
    expect(back).toMatchObject({ name: 'Lake day', rate: { num: 25, den: 1 }, canvas: { width: 1920, height: 1080 } });
    expect(layout(back).flat().map(String).toSorted()).toEqual(layout(lake).flat().map(String).toSorted());
    expect(back.tracks.flatMap((track) => track.children).some((child) => child.type === 'transition')).toBe(true);
    expect(back.tracks.flatMap((track) => track.children).some((child) => child.type === 'stack')).toBe(true);
  });
});
