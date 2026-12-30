import { ConflictException, Injectable } from '@nestjs/common';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { StudioEditorImportBuild } from 'src/dtos/studio-editor-import.dto.js';
import type { StudioProjectEnvelope } from 'src/utils/studio-project.js';
import { MediaOperationDestination, StudioExportVersionState } from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import { MediaRepository } from 'src/repositories/media.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { StudioExportRepository, StudioExportVersion } from 'src/repositories/studio-export.repository.js';
import { StudioProjectRepository } from 'src/repositories/studio-project.repository.js';
import { StudioExportService } from 'src/services/studio-export.service.js';
import { StudioProjectService } from 'src/services/studio-project.service.js';
import { RenderOutputRefusal } from 'src/utils/render-admission.js';
import { MATCH_FRAME, type MatchTimeline, scoreMatch } from 'src/utils/studio-interchange/match.js';
import { studioEnvelopeDigest } from 'src/utils/studio-project.js';

type Match = NonNullable<StudioEditorImportBuild['match']>;
type MatchRequest = {
  operationId: string;
  name: string;
  envelope: StudioProjectEnvelope;
  graphBytes: number;
  timeline: MatchTimeline;
  movie: { path: string; name: string };
  /** Renews the import's claim and reports 0 to 1 of the render; throws once the claim is gone. */
  step: (fraction: number) => Promise<void>;
  signal: AbortSignal;
};

/**
 * HDR sources need a 10-bit picture and ordinary ones do not, so the first format a worker can make
 * of this project is taken, as for a memory highlight.
 */
const FORMATS = ['mp4-hevc-main10', 'mp4-h264'] as const;
const POLL_MS = 3000;
/** Well inside the import's two-minute claim. */
const RENEW_MS = 30_000;
/** The movie is kept 24 hours; a render that has not finished well before that is given up. */
const MAX_RENDER_MS = 12 * 60 * 60 * 1000;

class NotCompared extends Error {
  constructor(
    readonly reason: NonNullable<Match['reason']>,
    detail: string,
  ) {
    super(detail);
  }
}

/**
 * FL-2043: render an imported timeline small and compare it, picture by picture, with the movie of
 * the original the person gave (approved mock, prototype PR 70).
 *
 * There is no renderer here. The render is an ordinary Studio export of a throwaway copy of the
 * project, as a memory highlight is (FL-194), taken by whichever qualified render worker is at home,
 * and marked internal so it announces nothing and starts no automation. The copy and its file are
 * removed when the comparison ends, however it ends.
 *
 * Nothing that goes wrong here fails the import: the report says why the two were not compared. Only
 * a lost or cancelled claim is thrown, since the whole job is over then.
 */
@Injectable()
export class StudioEditorImportMatchService {
  constructor(
    private logger: LoggingRepository,
    private projects: StudioProjectRepository,
    private studioProjects: StudioProjectService,
    private studioExports: StudioExportService,
    private exports: StudioExportRepository,
    private operations: MediaOperationRepository,
    private media: MediaRepository,
    private storage: StorageRepository,
  ) {
    this.logger.setContext(StudioEditorImportMatchService.name);
  }

  async compare(auth: AuthDto, request: MatchRequest): Promise<Match> {
    const { movie } = request;
    let claimLost: unknown;
    const step = (fraction: number) =>
      request.step(fraction).catch((error: unknown) => {
        claimLost = error;
        throw error;
      });
    try {
      const frames = await this.renderAndCompare(auth, { ...request, step });
      const match = scoreMatch(request.timeline, frames);
      if (match.clips === 0) {
        throw new NotCompared('movie-unreadable', 'no picture of the movie falls in a clip');
      }
      return { compared: true, reason: null, movie: movie.name, ...match };
    } catch (error) {
      if (claimLost) {
        throw claimLost;
      }
      this.logger.warn(`Editor import ${request.operationId}: not compared with the movie: ${error}`);
      const reason = error instanceof NotCompared ? error.reason : 'render-failed';
      return { compared: false, reason, movie: movie.name, clips: 0, close: 0, low: [] };
    }
  }

  private async renderAndCompare(auth: AuthDto, request: MatchRequest) {
    const key = `editor-import-match:${request.operationId}`;
    const { project } = await this.projects.createWithRevision({
      ownerId: auth.user.id,
      name: request.name,
      creation: { requestKey: key, digest: studioEnvelopeDigest(request.envelope) },
      revision: {
        authorId: auth.user.id,
        envelope: request.envelope as unknown as Record<string, unknown>,
        digest: studioEnvelopeDigest(request.envelope),
        graphBytes: request.graphBytes,
        summary: { counts: { 'project.importEditor': 1 }, total: 1 },
        requestKey: key,
      },
    });
    let versionId: string | undefined;
    try {
      // Off the Studio shelf while it renders.
      await this.studioProjects.update(auth, project.id, { archived: true });
      versionId = await this.queueRender(auth, project.id, key);
      const rendered = await this.waitForRender(versionId, auth.user.id, request);
      await request.step(1);
      return await this.compareMovies(rendered, request);
    } finally {
      await this.remove(project.id, versionId);
    }
  }

  /** Reading two long movies can outlast the import's claim, so it is renewed while they are read. */
  private async compareMovies(rendered: string, { movie, step, signal }: MatchRequest) {
    const lost = new AbortController();
    const renewal = setInterval(() => void step(1).catch((error: unknown) => lost.abort(error)), RENEW_MS);
    try {
      return await this.media.compareVideoFrames(
        rendered,
        movie.path,
        MATCH_FRAME,
        AbortSignal.any([signal, lost.signal]),
      );
    } catch (error) {
      throw new NotCompared(signal.aborted ? 'render-failed' : 'movie-unreadable', String(error));
    } finally {
      clearInterval(renewal);
    }
  }

  private async queueRender(auth: AuthDto, projectId: string, requestKey: string) {
    let refusal = new NotCompared('not-renderable', 'no format was tried');
    for (const format of FORMATS) {
      try {
        const { version } = await this.studioExports.create(
          auth,
          projectId,
          {
            destination: MediaOperationDestination.Local,
            format,
            color: 'preserve',
            resolution: '720p',
            requestKey,
          },
          { retainInProject: true, internal: true },
        );
        return version.id;
      } catch (error) {
        const response = error instanceof ConflictException ? error.getResponse() : undefined;
        const { code, reason } = (typeof response === 'object' ? response : {}) as { code?: string; reason?: string };
        if (code !== 'studio_export_unsupported') {
          throw new NotCompared('not-renderable', String(error));
        }
        refusal = new NotCompared(
          reason === RenderOutputRefusal.NoQualifiedWorker ? 'no-render-worker' : 'render-worker-unsuitable',
          String(error),
        );
      }
    }
    throw refusal;
  }

  private async waitForRender(versionId: string, ownerId: string, { step, signal }: MatchRequest): Promise<string> {
    const until = Date.now() + MAX_RENDER_MS;
    while (Date.now() < until) {
      const version = await this.exports.getById(versionId);
      if (version?.state === StudioExportVersionState.Published && version.outputPath) {
        return version.outputPath;
      }
      if (version?.state !== StudioExportVersionState.Rendering && version?.state !== StudioExportVersionState.Staged) {
        throw new NotCompared('render-failed', version?.error ?? 'the render is gone');
      }
      const render = version.renderOperationId
        ? await this.operations.getForOwner(version.renderOperationId, ownerId)
        : undefined;
      await step(Math.min(1, (render?.progress ?? 0) / 100));
      // A server that is stopping does not wait for a render: the import finishes without the score.
      await sleep(POLL_MS, undefined, { signal });
    }
    throw new NotCompared('render-failed', 'the render took too long');
  }

  /** Stop the render if it is still going, and remove the copy of the project with its file. */
  private async remove(projectId: string, versionId: string | undefined) {
    try {
      const version: StudioExportVersion | undefined = versionId ? await this.exports.getById(versionId) : undefined;
      if (version) {
        await this.studioExports.cancelVersion(version, 'project-unavailable', 'The comparison ended');
        if (version.outputPath && !version.outputRemovedAt) {
          await this.storage.unlink(version.outputPath).catch(() => {});
        }
      }
      this.studioProjects.forgetResolutions([projectId]);
      await this.projects.delete(projectId);
    } catch (error) {
      this.logger.warn(`Editor import: the comparison’s project ${projectId} was not removed: ${error}`);
    }
  }
}
