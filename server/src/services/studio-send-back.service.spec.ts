import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  StudioSendBackService,
  studioSendBackArchiveNames,
  studioSendBackMediaIds,
  studioSendBackStem,
} from 'src/services/studio-send-back.service.js';
import { InterchangeMedia, mapInterchangeTimeline } from 'src/utils/studio-interchange/map.js';
import { Timeline } from 'src/utils/studio-interchange/model.js';
import { readAaf } from 'src/utils/studio-interchange/readers/aaf.js';
import { readEdl } from 'src/utils/studio-interchange/readers/edl.js';
import { readFcp7Xml } from 'src/utils/studio-interchange/readers/fcp7.js';
import { readFcpxml } from 'src/utils/studio-interchange/readers/fcpxml.js';
import { readOtio } from 'src/utils/studio-interchange/readers/otio.js';
import { authStub } from 'test/fixtures/auth.stub.js';

const fixtures = fileURLToPath(new URL('../../test/fixtures/studio-interchange/', import.meta.url));
const lake = readFcpxml(readFileSync(join(fixtures, 'lake-day.fcpxml'))).timelines[0];
const projectId = '0195e2a0-0000-7000-8000-000000000010';

/** The Lake day fixture as a saved Studio project, and the library file behind each of its media ids. */
const savedProject = () => {
  const files = new Map<string, InterchangeMedia>();
  let next = 1;
  const { graph } = mapInterchangeTimeline(lake, {
    source: 'finalcut',
    seed: 'send-back',
    now: 0,
    fonts: new Set(['Inter']),
    resolveMedia: (reference) => {
      if (!files.has(reference.name)) {
        files.set(reference.name, {
          assetId: `0198a1c2-0000-7000-8000-${String(next++).padStart(12, '0')}`,
          kind: reference.facts?.kind ?? 'video',
          width: 1920,
          height: 1080,
          fps: 25,
          frameCount: 25 * 120,
          durationSeconds: 120,
        });
      }
      return files.get(reference.name)!;
    },
  });
  const originals = new Map(
    [...files].map(([name, media]) => [
      media.assetId,
      { name, kind: media.kind, path: `/library/${name}`, sizeBytes: 1000 },
    ]),
  );
  return { graph, originals };
};

const setup = (options: { withhold?: string[]; locked?: string[]; hidden?: string[]; envelope?: boolean } = {}) => {
  const { graph, originals } = savedProject();
  const all = originals.keys().toArray();
  const take = (names: string[] = []) =>
    names.map((name) => {
      const id = [...originals].find(([, original]) => original.name === name)![0];
      originals.delete(id);
      return id;
    });
  take(options.withhold);
  const locked = take(options.locked);
  const hidden = take(options.hidden);
  const projects = {
    requireOwnedProject: vi.fn().mockResolvedValue({ id: projectId, name: 'Lake: day/one' }),
    get: vi.fn().mockResolvedValue({
      envelope: options.envelope === false ? null : { graph },
      resources: { hiddenSources: hidden },
    }),
  };
  const repository = {
    getOriginals: vi.fn().mockResolvedValue(originals),
    getLocked: vi.fn().mockResolvedValue(new Set(locked)),
  };
  const added: Array<{ input: unknown; name: string }> = [];
  const zip = {
    stream: Readable.from([]),
    addFile: vi.fn((input: unknown, name: string) => void added.push({ input, name })),
    finalize: vi.fn().mockResolvedValue(void 0),
  };
  const storage = { createZipStream: vi.fn(() => zip) };
  const sut = new StudioSendBackService(projects as never, repository as never, storage as never);
  return { sut, projects, repository, originals, all, added, zip };
};

const bytesOf = async (stream: Readable) => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
};
const text = async (stream: Readable) => (await bytesOf(stream)).toString('utf8');

const mediaNames = (timeline: Timeline) =>
  timeline.tracks
    .flatMap((track) => track.children)
    .flatMap((child) =>
      child.type === 'clip' && child.mediaReference.kind === 'external' ? [child.mediaReference.name] : [],
    );

describe(StudioSendBackService.name, () => {
  it('says what each editor would get and what its file leaves behind', async () => {
    const { sut, projects, repository, originals, all } = setup();
    const report = await sut.describe(authStub.user1, projectId);

    expect(projects.requireOwnedProject).toHaveBeenCalledWith(authStub.user1, projectId, expect.any(String));
    expect(repository.getLocked.mock.calls[0][1].toSorted()).toEqual(all.toSorted());
    expect(repository.getOriginals.mock.calls[0][1].toSorted()).toEqual(all.toSorted());
    expect(report.name).toBe('Lake: day/one');
    expect(report.targets.map(({ target, fileName }) => [target, fileName])).toEqual([
      ['premiere', 'Lake day one.xml'],
      ['resolve', 'Lake day one.otio'],
      ['finalcut', 'Lake day one.fcpxml'],
      ['aaf', 'Lake day one.aaf'],
      ['edl', 'Lake day one.edl'],
    ]);
    const edl = report.targets.find((item) => item.target === 'edl')!;
    expect(edl.staysBehind.map((note) => note.code)).toEqual(expect.arrayContaining(['titles', 'upper-tracks']));
    expect(report.media).toEqual({ files: originals.size, sizeBytes: originals.size * 1000, unnamed: 0 });
  });

  it.each([
    ['premiere', (written: Buffer) => readFcp7Xml(written.toString('utf8'))],
    ['resolve', (written: Buffer) => readOtio(written.toString('utf8'))],
    ['finalcut', (written: Buffer) => readFcpxml(written.toString('utf8'))],
    ['aaf', (written: Buffer) => readAaf(written)],
    ['edl', (written: Buffer) => readEdl(written.toString('utf8'), { rate: { num: 25, den: 1 } })],
  ] as const)('writes the %s file, which reads back with the project’s files by name', async (target, read) => {
    const { sut, originals } = setup();
    const file = await sut.file(authStub.user1, projectId, target);
    const written = await bytesOf(file.stream);

    expect(file.length).toBe(written.length);
    expect(file.disposition).toContain("filename*=UTF-8''Lake%20day%20one.");
    const names = mediaNames(read(written).timelines[0]);
    expect(names.length).toBeGreaterThan(0);
    const known = new Set(originals.values().map((original) => original.name));
    expect(names.every((name) => known.has(name))).toBe(true);
  });

  it('writes a clip whose file is gone as missing media, under the clip’s label', async () => {
    const { sut } = setup({ withhold: ['Kayak.mp4'] });
    const report = await sut.describe(authStub.user1, projectId);
    expect(report.media.unnamed).toBe(1);

    const written = await text((await sut.file(authStub.user1, projectId, 'resolve')).stream);
    expect(written).toContain('MissingReference.1');
    expect(written).not.toContain('ExternalReference.1",\n                "name": "Kayak.mp4"');
  });

  it.each([['locked'], ['hidden']] as const)(
    'leaves a clip of a %s item out whole: no file name and no label',
    async (how) => {
      const { sut, repository, added } = setup({ [how]: ['Kayak.mp4'] });
      const report = await sut.describe(authStub.user1, projectId);
      expect(report.media.unnamed).toBe(0);
      expect(JSON.stringify(report)).not.toContain('Kayak');
      // Its bytes are never asked for either.
      expect(repository.getOriginals.mock.calls[0][1]).toHaveLength(report.media.files);

      for (const target of ['premiere', 'resolve', 'finalcut', 'aaf', 'edl'] as const) {
        const raw = await bytesOf((await sut.file(authStub.user1, projectId, target)).stream);
        expect(raw.toString('utf8')).not.toContain('Kayak');
        expect(raw.toString('utf16le')).not.toContain('Kayak');
      }
      await sut.archive(authStub.user1, projectId);
      expect(added.map((entry) => entry.name).join('\n')).not.toContain('Kayak');
      expect((added[0].input as Buffer).toString('utf8')).not.toContain('Kayak');
    },
  );

  it('packs an OpenTimelineIO archive with only the usable originals, each under its own name', async () => {
    const { sut, added, zip, originals } = setup({ withhold: ['Kayak.mp4'] });
    const archive = await sut.archive(authStub.user1, projectId);

    expect(archive.disposition).toContain('Lake%20day%20one.otioz');
    expect(zip.finalize).toHaveBeenCalled();
    expect(added.map((entry) => entry.name)).toEqual([
      'content.otio',
      'version.txt',
      ...originals.values().map((original) => `media/${original.name}`),
    ]);
    expect(added.slice(2).map((entry) => entry.input)).toEqual(
      originals
        .values()
        .map((item) => item.path)
        .toArray(),
    );
    const otio = (added[0].input as Buffer).toString('utf8');
    expect(otio).toContain('media/Lake%20morning.mov');
    expect(otio).not.toContain('media/Kayak.mp4');
    // The archive reads back as the bundle the import accepts.
    expect(mediaNames(readOtio(otio).timelines[0])).toContain('Lake morning.mov');
  });

  it('refuses a project with nothing saved, and leaves the owner check to the project service', async () => {
    const { sut } = setup({ envelope: false });
    await expect(sut.describe(authStub.user1, projectId)).rejects.toBeInstanceOf(BadRequestException);

    const { sut: other, projects, repository } = setup();
    projects.requireOwnedProject.mockRejectedValue(new ForbiddenException());
    await expect(other.file(authStub.user1, projectId, 'edl')).rejects.toBeInstanceOf(ForbiddenException);
    expect(repository.getOriginals).not.toHaveBeenCalled();
  });
});

describe('send-back helpers', () => {
  it('makes a file name of a project name', () => {
    expect(studioSendBackStem('  Summer: in the "Rockies" / 2026  ')).toBe('Summer in the Rockies 2026');
    expect(studioSendBackStem('..hidden')).toBe('hidden');
    expect(studioSendBackStem('///')).toBe('Studio project');
  });

  it('collects each media id once, nests included, and no titles', () => {
    expect(
      studioSendBackMediaIds({
        timeline: {
          items: [
            { id: '1', trackId: 't', type: 'video', from: 0, durationInFrames: 10, mediaId: 'a' },
            { id: '2', trackId: 't', type: 'audio', from: 0, durationInFrames: 10, mediaId: 'a' },
            { id: '3', trackId: 't', type: 'text', from: 0, durationInFrames: 10 },
          ],
          compositions: [
            { id: 'c', items: [{ id: '4', trackId: 't', type: 'image', from: 0, durationInFrames: 10, mediaId: 'b' }] },
          ],
        },
      }),
    ).toEqual(['a', 'b']);
  });

  it('gives two files of one name different names in the archive', () => {
    const names = studioSendBackArchiveNames(
      new Map([
        ['1', { name: 'Clip.mov' }],
        ['2', { name: 'clip.MOV' }],
        ['3', { name: 'a/b.mov' }],
      ]),
    );
    expect(names.values().toArray()).toEqual(['Clip.mov', 'clip (2).MOV', 'a_b.mov']);
  });

  it('never names an archive entry only of dots', () => {
    const names = studioSendBackArchiveNames(
      new Map([
        ['1', { name: '..' }],
        ['2', { name: '.' }],
      ]),
    );
    expect(names.values().toArray()).toEqual(['media', 'media (2)']);
  });

  it("holds back what the owner's Locked rules match, even in an unlocked session", async () => {
    const { sut, repository } = setup();
    const suppressedContent = { userId: authStub.user1.user.id, includeNsfw: true };
    const auth = { ...authStub.user1, suppressedContent } as never;
    await sut.describe(auth, projectId);
    expect(repository.getLocked.mock.calls[0][2]).toBe(suppressedContent);
  });
});
