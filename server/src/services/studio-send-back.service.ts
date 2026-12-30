import { BadRequestException, Injectable } from '@nestjs/common';
import { Readable } from 'node:stream';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { StudioSendBackDto } from 'src/dtos/studio-send-back.dto.js';
import { ReadStreamResponse, StorageRepository } from 'src/repositories/storage.repository.js';
import { StudioEditorImportRepository } from 'src/repositories/studio-editor-import.repository.js';
import { StudioProjectService } from 'src/services/studio-project.service.js';
import { lockedViewerOf } from 'src/utils/file.js';
import { lockedArchiveInput } from 'src/utils/locked-read.js';
import { StudioGraphLike, StudioMediaFile, unmapStudioGraph } from 'src/utils/studio-interchange/unmap.js';
import { SEND_BACK_FILES, SendBackFormat, sendBackReport, writeOtio } from 'src/utils/studio-interchange/writers.js';
import { isStudioUuid } from 'src/utils/studio-resources.js';

export type StudioSendBackTarget = StudioSendBackDto['targets'][number]['target'];

/** The kind of file each editor is sent. */
const TARGET_FORMATS: Record<StudioSendBackTarget, SendBackFormat> = {
  premiere: 'fcp7',
  resolve: 'otio',
  finalcut: 'fcpxml',
  aaf: 'aaf',
  edl: 'edl',
};

/** OpenTimelineIO's file bundle: the timeline, its media beside it, and the bundle version. */
const OTIOZ_VERSION = '1.0.0';
const MEDIA_ITEM_TYPES = new Set(['video', 'audio', 'image']);

type Original = { name: string; kind: 'video' | 'audio' | 'image' | 'other'; path: string; sizeBytes: number };

/** A project name as a file name: nothing a file system refuses, and not endless. */
export const studioSendBackStem = (name: string) =>
  name
    // eslint-disable-next-line no-control-regex
    .replaceAll(/[\u{0}-\u{1F}\u{7F}/\\:*?"<>|]/gu, ' ')
    .replaceAll(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
    .replace(/^\.+/, '')
    .trim() || 'Studio project';

/** Every media id the project's clips play, nests included. */
export const studioSendBackMediaIds = (graph: StudioGraphLike): string[] => {
  const timeline = graph.timeline ?? {};
  const items = [...(timeline.items ?? []), ...(timeline.compositions ?? []).flatMap((nest) => nest.items ?? [])];
  return [
    ...new Set(
      items.flatMap((item) =>
        MEDIA_ITEM_TYPES.has(item.type) && typeof item.mediaId === 'string' ? [item.mediaId] : [],
      ),
    ),
  ];
};

/**
 * The graph without the clips of these media ids, and without the transitions that touched them. A
 * Locked or hidden item's clip is left out whole: written as missing media it would still carry its label.
 */
export const studioSendBackWithout = (graph: StudioGraphLike, withheld: ReadonlySet<string>): StudioGraphLike => {
  if (withheld.size === 0 || !graph.timeline) {
    return graph;
  }
  type Items = NonNullable<NonNullable<StudioGraphLike['timeline']>['items']>;
  type Transitions = NonNullable<NonNullable<StudioGraphLike['timeline']>['transitions']>;
  const strip = <T extends { items?: Items; transitions?: Transitions }>(holder: T): T => {
    const gone = new Set(
      (holder.items ?? [])
        .filter((item) => typeof item.mediaId === 'string' && withheld.has(item.mediaId))
        .map((item) => item.id),
    );
    if (gone.size === 0) {
      return holder;
    }
    return {
      ...holder,
      items: (holder.items ?? []).filter((item) => !gone.has(item.id)),
      transitions: (holder.transitions ?? []).filter(
        (transition) => !gone.has(transition.leftClipId ?? '') && !gone.has(transition.rightClipId ?? ''),
      ),
    };
  };
  const timeline = strip(graph.timeline);
  return {
    ...graph,
    timeline: { ...timeline, compositions: timeline.compositions?.map((composition) => strip(composition)) },
  };
};

/** A name for each file inside the archive's media folder; two files of one name get `name (2).ext`. */
export const studioSendBackArchiveNames = (originals: ReadonlyMap<string, { name: string }>) => {
  const taken = new Set<string>();
  const names = new Map<string, string>();
  for (const [id, { name: raw }] of originals) {
    // eslint-disable-next-line no-control-regex
    const cleaned = raw.replaceAll(/[/\\]/g, '_').replaceAll(/[\u{0}-\u{1F}\u{7F}]/gu, '');
    const name = /^\.*$/.test(cleaned) ? 'media' : cleaned;
    const dot = name.lastIndexOf('.');
    const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
    let candidate = name;
    for (let count = 2; taken.has(candidate.toLowerCase()); count++) {
      candidate = `${stem} (${count})${extension}`;
    }
    taken.add(candidate.toLowerCase());
    names.set(id, candidate);
  }
  return names;
};

const attachment = (fileName: string) => `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`;

/**
 * Send a Studio project to another video editor (FL-1566; approved mock 2026-11-26).
 *
 * The saved project is turned back into the neutral timeline (`unmap.ts`) and written as the file the
 * chosen editor opens (`writers.ts`). Nothing is stored and the project is not changed.
 *
 * Owner only. The clips of the owner's Locked items, and of anything hidden from this session, are
 * left out whole, label included, as the editor leaves them out while locked. A file is named, and
 * its bytes packed, only when it is the owner's own, active and not Locked; a clip of anything else
 * (trashed, gone, someone else's, a placeholder) is written as missing media under the clip's label.
 */
@Injectable()
export class StudioSendBackService {
  constructor(
    private projects: StudioProjectService,
    private repository: StudioEditorImportRepository,
    private storage: StorageRepository,
  ) {}

  private async read(auth: AuthDto, id: string) {
    const project = await this.projects.requireOwnedProject(
      auth,
      id,
      'Only the owner can send a Studio project to another editor',
    );
    const detail = await this.projects.get(auth, id);
    const saved = detail.envelope?.graph as StudioGraphLike | undefined;
    if (!saved) {
      throw new BadRequestException('This project has nothing saved to send yet');
    }
    const assetIds = studioSendBackMediaIds(saved).filter((mediaId) => isStudioUuid(mediaId));
    // What the editor holds back while the session is locked, and every Locked item or Locked-rule
    // match even when the session is unlocked.
    const withheld = new Set([
      ...(detail.resources?.hiddenSources ?? []),
      ...(await this.repository.getLocked(auth.user.id, assetIds, auth.suppressedContent)),
    ]);
    const graph = studioSendBackWithout(saved, withheld);
    const ids = studioSendBackMediaIds(graph);
    const originals: Map<string, Original> = await this.repository.getOriginals(
      auth.user.id,
      ids.filter((mediaId) => isStudioUuid(mediaId)),
    );
    return { name: project.name, graph, ids, originals };
  }

  private timeline(
    name: string,
    graph: StudioGraphLike,
    originals: ReadonlyMap<string, Original>,
    keys?: ReadonlyMap<string, string>,
  ) {
    const file = (id: string): StudioMediaFile | undefined => {
      const original = originals.get(id);
      const key = keys?.get(id);
      return original
        ? {
            name: original.name,
            ...(key && { key: `media/${key}` }),
            ...(original.kind !== 'other' && { kind: original.kind }),
          }
        : undefined;
    };
    return { ...unmapStudioGraph(graph, file), name };
  }

  /** What each editor would get, and what its kind of file leaves behind. */
  async describe(auth: AuthDto, id: string): Promise<StudioSendBackDto> {
    const { name, graph, ids, originals } = await this.read(auth, id);
    const timeline = this.timeline(name, graph, originals);
    const stem = studioSendBackStem(name);
    return {
      name,
      targets: (Object.keys(TARGET_FORMATS) as StudioSendBackTarget[]).map((target) => {
        const format = TARGET_FORMATS[target];
        return {
          target,
          fileName: `${stem}.${SEND_BACK_FILES[format].extension}`,
          staysBehind: sendBackReport(timeline, format),
        };
      }),
      media: {
        files: originals.size,
        sizeBytes: originals.values().reduce((sum, original) => sum + original.sizeBytes, 0),
        unnamed: ids.length - originals.size,
      },
    };
  }

  /** The project as the file the chosen editor opens. */
  async file(auth: AuthDto, id: string, target: StudioSendBackTarget): Promise<ReadStreamResponse> {
    const { name, graph, originals } = await this.read(auth, id);
    const { extension, mediaType, write } = SEND_BACK_FILES[TARGET_FORMATS[target]];
    const out = write(this.timeline(name, graph, originals));
    const bytes = Buffer.isBuffer(out) ? out : Buffer.from(out, 'utf8');
    return {
      stream: Readable.from([bytes]),
      type: Buffer.isBuffer(out) ? mediaType : `${mediaType}; charset=utf-8`,
      length: bytes.length,
      disposition: attachment(`${studioSendBackStem(name)}.${extension}`),
    };
  }

  /**
   * The project with its media, as an OpenTimelineIO archive (.otioz): `content.otio`, the files it
   * plays under `media/`, and `version.txt`. Only the owner's own usable originals go in.
   */
  async archive(auth: AuthDto, id: string): Promise<ReadStreamResponse> {
    const { name, graph, originals } = await this.read(auth, id);
    const names = studioSendBackArchiveNames(originals);
    const otio = writeOtio(this.timeline(name, graph, originals, names));
    const zip = this.storage.createZipStream();
    try {
      zip.addFile(Buffer.from(otio, 'utf8'), 'content.otio');
      zip.addFile(Buffer.from(OTIOZ_VERSION, 'utf8'), 'version.txt');
      for (const [mediaId, original] of originals) {
        // An original may still be sealed on disk (Locked encryption) moments after it was unlocked.
        zip.addFile(await lockedArchiveInput(original.path, lockedViewerOf(auth)), `media/${names.get(mediaId)!}`);
      }
      void zip.finalize();
      return {
        stream: zip.stream,
        type: 'application/zip',
        disposition: attachment(`${studioSendBackStem(name)}.otioz`),
      };
    } catch (error) {
      zip.stream.destroy();
      throw error;
    }
  }
}
