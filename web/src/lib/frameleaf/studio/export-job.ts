import { MediaOperationStatus, StudioExportVersionState, type StudioExportVersionDto } from '@frameleaf/sdk';
import type { StudioExportJob } from './chrome';

/**
 * FL-2511: an export is two jobs on the server, the render and then saving the film, and only the second
 * knows the film. The header follows the render, so once that is done the export itself says whether the
 * film is there (`resultAssetId`), still being saved, or could not be saved.
 */
export const exportJobWithFilm = (
  job: StudioExportJob,
  versions: readonly Pick<StudioExportVersionDto, 'renderOperationId' | 'state' | 'resultAssetId'>[],
): StudioExportJob => {
  const version = versions.find(({ renderOperationId }) => renderOperationId === job.id);
  switch (version?.state) {
    case StudioExportVersionState.Published: {
      return { ...job, resultAssetId: version.resultAssetId };
    }
    case StudioExportVersionState.Rendering:
    case StudioExportVersionState.Staged: {
      return { ...job, status: MediaOperationStatus.Validating };
    }
    case StudioExportVersionState.Failed:
    case StudioExportVersionState.Cancelled: {
      return { ...job, status: MediaOperationStatus.Failed };
    }
    default: {
      return job;
    }
  }
};
