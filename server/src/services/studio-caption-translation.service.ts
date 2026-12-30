import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import {
  StudioCaptionTranslationCreateDto,
  StudioCaptionTranslationDto,
} from 'src/dtos/studio-caption-translation.dto.js';
import { MlProcessingSource, MlWorkload } from 'src/enum.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import {
  MachineLearningRepository,
  TranslationUnavailableError,
} from 'src/repositories/machine-learning.repository.js';
import { MlDestinationRepository } from 'src/repositories/ml-destination.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { StudioProjectService } from 'src/services/studio-project.service.js';
import { readConfig } from 'src/utils/config.js';
import { selectMlDestination } from 'src/utils/ml-destination.js';

/** One request translates a whole project's captions; a CPU worker needs about a minute for long ones. */
const TRANSLATION_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_TRANSLATION_MODEL = 'm2m100-418m';

/**
 * Studio captions in other languages (FL-641, FL-2377).
 *
 * The editor sends the caption lines of one project, as text, with the language they are in and the
 * language to translate into. The lines go to the first place in the processing order that can
 * translate ("Where work runs": this server, then the person's computers), and the translations come
 * back in the same order, so each keeps its line's timing.
 *
 * M2M100 418M is the default model. When TranslateGemma 4B is configured, GPU workers are tried
 * first; if none can run it, the request falls back to M2M100 418M so captions still translate.
 * Frameleaf Cloud has no translation workload yet, so it is never sent the text. Nothing is stored:
 * the editor keeps the translated lines in the project as their own caption track.
 */
@Injectable()
export class StudioCaptionTranslationService {
  constructor(
    private logger: LoggingRepository,
    private studio: StudioProjectService,
    private machineLearning: MachineLearningRepository,
    private mlDestinations: MlDestinationRepository,
    @Optional() private configRepository?: ConfigRepository,
    @Optional() private systemMetadataRepository?: SystemMetadataRepository,
  ) {
    this.logger.setContext(StudioCaptionTranslationService.name);
  }

  private async configuredModel(): Promise<string> {
    if (!this.configRepository || !this.systemMetadataRepository) {
      return DEFAULT_TRANSLATION_MODEL;
    }
    try {
      const config = await readConfig({
        configRepo: this.configRepository,
        metadataRepo: this.systemMetadataRepository,
        logger: this.logger,
      });
      return config.machineLearning.studioAudio?.translateModel ?? DEFAULT_TRANSLATION_MODEL;
    } catch {
      return DEFAULT_TRANSLATION_MODEL;
    }
  }

  async translate(
    auth: AuthDto,
    projectId: string,
    dto: StudioCaptionTranslationCreateDto,
  ): Promise<StudioCaptionTranslationDto> {
    if (auth.sharedLink) {
      throw new NotFoundException('Studio project not found');
    }
    await this.studio.requireOwnedProject(auth, projectId, 'Only the project owner can translate its captions');
    const signal = AbortSignal.timeout(TRANSLATION_TIMEOUT_MS);
    const candidates = await this.mlDestinations.resolveRoute(MlWorkload.StudioAi);
    const preferredModel = await this.configuredModel();
    const modelsToTry =
      preferredModel === DEFAULT_TRANSLATION_MODEL
        ? [DEFAULT_TRANSLATION_MODEL]
        : [preferredModel, DEFAULT_TRANSLATION_MODEL];

    let cloudOnly = false;
    for (const modelName of modelsToTry) {
      for (const candidate of candidates) {
        if (!candidate.available) {
          continue;
        }
        if (candidate.source === MlProcessingSource.Cloud) {
          cloudOnly = true;
          continue;
        }
        let selection;
        try {
          selection = await selectMlDestination(
            { mlDestinationRepository: this.mlDestinations, machineLearningRepository: this.machineLearning },
            {
              workload: MlWorkload.StudioAi,
              destinationId: candidate.destinationId,
              jobName: 'studio-caption-translation',
              desktopPool: candidate.desktopPool ? 'only' : 'skip',
              ownerId: auth.user.id,
            },
          );
          if (candidate.desktopPool) {
            if (typeof this.machineLearning.selectV3DesktopPool !== 'function') {
              continue;
            }
            selection = await this.machineLearning.selectV3DesktopPool(selection, {
              workloadKey: 'speech-translate',
              modelName,
              ownerId: auth.user.id,
              priority: 10,
              requireReady: true,
            });
            if (!selection.desktopTask) {
              continue;
            }
          }
        } catch (error) {
          this.logger.warn(`Caption translation: ${candidate.destinationId} cannot take it now: ${error}`);
          continue;
        }
        try {
          const translateOptions =
            modelName === DEFAULT_TRANSLATION_MODEL
              ? { source: dto.source, target: dto.target, lines: dto.lines }
              : { source: dto.source, target: dto.target, lines: dto.lines, modelName };
          const result = await this.machineLearning.translateCaptions(selection, translateOptions, signal);
          return {
            source: dto.source,
            target: dto.target,
            lines: result.translations,
            model: result.model,
            destinationId: selection.destinationId,
          };
        } catch (error) {
          if (error instanceof TranslationUnavailableError) {
            this.logger.warn(
              `Caption translation (${modelName}): ${candidate.destinationId} cannot translate: ${error.message}`,
            );
            continue;
          }
          if (error instanceof BadRequestException || error instanceof ServiceUnavailableException) {
            throw error;
          }
          this.logger.warn(`Caption translation on ${candidate.destinationId} failed: ${error}`);
          throw new ServiceUnavailableException('The captions could not be translated. Try again.');
        }
      }
    }
    throw new ServiceUnavailableException(
      cloudOnly
        ? 'Captions are translated on this server or a computer at home, and none is available now.'
        : 'No computer that can translate captions is available now.',
    );
  }
}
