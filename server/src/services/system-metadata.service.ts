import { BadRequestException, Injectable } from '@nestjs/common';
import { constants as fsConstants } from 'node:fs';
import type {
  FrameleafSetupLibraryResponseDto,
  FrameleafSetupResponseDto,
  FrameleafSetupStorageResponseDto,
  FrameleafSetupUpdateDto,
} from 'src/dtos/frameleaf-setup.dto.js';
import type {
  AdminOnboardingResponseDto,
  AdminOnboardingUpdateDto,
  ReverseGeocodingStateResponseDto,
  VersionCheckStateResponseDto,
} from 'src/dtos/system-metadata.dto.js';
import type { FrameleafSetupFlow, FrameleafSetupState } from 'src/types.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { frameleafSetupProgressSchema } from 'src/dtos/frameleaf-setup.dto.js';
import { StorageFolder, SystemMetadataKey } from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';

const normalizeFlow = (rawFlow: unknown): FrameleafSetupFlow | null =>
  rawFlow === 'new' || rawFlow === 'existing' ? rawFlow : null;

const formatSetupResponse = (state: FrameleafSetupState, flow: FrameleafSetupFlow): FrameleafSetupResponseDto => {
  // Drop stored progress payloads that no longer satisfy the current schema.
  const parsedProgress = frameleafSetupProgressSchema.safeParse(state.progress);
  return {
    completed: state.completed,
    completedAt: state.completedAt,
    flow,
    progress: parsedProgress.success ? parsedProgress.data : null,
  };
};

@Injectable()
export class SystemMetadataService extends BaseService {
  /** FL-176: onboarding state reflects Frameleaf setup completion. */
  async getAdminOnboarding(): Promise<AdminOnboardingResponseDto> {
    const state = await this.loadSetupState();
    return { isOnboarded: state.completed };
  }

  /** Marks Frameleaf setup complete or reopens it directly for API clients. */
  async updateAdminOnboarding(update: AdminOnboardingUpdateDto): Promise<void> {
    await this.systemMetadataRepository.set(SystemMetadataKey.AdminOnboarding, {
      isOnboarded: update.isOnboarded,
    });

    const current = await this.loadSetupState();
    const completedAt = update.isOnboarded ? (current.completedAt ?? new Date().toISOString()) : null;
    await this.saveSetupState({ ...current, completed: update.isOnboarded, completedAt });
  }

  async getFrameleafSetup(): Promise<FrameleafSetupResponseDto> {
    const current = await this.loadSetupState();
    const flow = await this.determineFlow(current);
    return formatSetupResponse(current, flow);
  }

  async updateFrameleafSetup(update: FrameleafSetupUpdateDto): Promise<FrameleafSetupResponseDto> {
    const current = await this.loadSetupState();
    // Flow locks on the first save so an existing library is never reclassified as a new server.
    const resolvedFlow = current.flow ?? update.flow ?? (await this.inferInitialFlow());
    const updated: FrameleafSetupState = {
      ...current,
      flow: resolvedFlow,
      progress: update.progress,
    };

    await this.saveSetupState(updated);
    return formatSetupResponse(updated, resolvedFlow);
  }

  /** Completes setup after verifying an admin account exists and storage is writable. */
  async finishFrameleafSetup(): Promise<FrameleafSetupResponseDto> {
    const adminExists = await this.userRepository.hasAdmin();
    if (!adminExists) {
      throw new BadRequestException('Create the admin account before finishing setup');
    }

    const storageStatus = await this.getFrameleafSetupStorage();
    if (!storageStatus.writable) {
      throw new BadRequestException(`Frameleaf can't write to ${storageStatus.path}`);
    }

    const current = await this.loadSetupState();
    const resolvedFlow = await this.determineFlow(current);
    const completedState: FrameleafSetupState = {
      ...current,
      flow: resolvedFlow,
      completed: true,
      completedAt: new Date().toISOString(),
    };

    await this.saveSetupState(completedState);
    await this.systemMetadataRepository.set(SystemMetadataKey.AdminOnboarding, { isOnboarded: true });
    return formatSetupResponse(completedState, resolvedFlow);
  }

  /** Aggregates unique items, people, owned albums, and original bytes across all accounts. */
  async getFrameleafSetupLibrary(): Promise<FrameleafSetupLibraryResponseDto> {
    const accountStats = await this.userRepository.getUserStats();
    let totalItems = 0;
    let totalBytes = 0;
    let totalPeople = 0;
    let totalAlbums = 0;

    for (const stat of accountStats) {
      // Subtract partner-copied items and bytes so shared copies are counted only once.
      totalItems += Number(stat.photos) + Number(stat.videos) - Number(stat.copyPhotos) - Number(stat.copyVideos);
      totalBytes += Number(stat.usage) - Number(stat.copyUsage);

      const [peopleSummary, ownedAlbums] = await Promise.all([
        this.personRepository.getNumberOfPeople(stat.userId),
        this.albumRepository.getAll(stat.userId, { isOwned: true }),
      ]);
      totalPeople += Number(peopleSummary.total);
      totalAlbums += ownedAlbums.length;
    }

    return {
      items: totalItems,
      people: totalPeople,
      albums: totalAlbums,
      bytes: totalBytes,
      users: accountStats.length,
    };
  }

  /** Checks library storage writability and free/total disk capacity. */
  async getFrameleafSetupStorage(): Promise<FrameleafSetupStorageResponseDto> {
    const libraryDir = StorageCore.getBaseFolder(StorageFolder.Library);
    const mediaRoot = StorageCore.getMediaLocation();
    const isLibraryWritable = await this.storageRepository.checkFileExists(libraryDir, fsConstants.W_OK);
    const writable = isLibraryWritable || (await this.storageRepository.checkFileExists(mediaRoot, fsConstants.W_OK));

    let freeBytes = 0;
    let totalBytes = 0;
    try {
      const diskMetrics = await this.storageRepository.checkDiskUsage(mediaRoot);
      freeBytes = diskMetrics.available;
      totalBytes = diskMetrics.total;
    } catch {
      // Unmeasurable locations report zero capacity; `writable` conveys accessibility.
    }

    return { path: mediaRoot, writable, freeBytes, totalBytes };
  }

  async getReverseGeocodingState(): Promise<ReverseGeocodingStateResponseDto> {
    const stored = await this.systemMetadataRepository.get(SystemMetadataKey.ReverseGeocodingState);
    // FL-402: the restoring flag is exposed via server configuration rather than here.
    return {
      lastUpdate: stored?.lastUpdate ?? null,
      lastImportFileName: stored?.lastImportFileName ?? null,
    };
  }

  async getVersionCheckState(): Promise<VersionCheckStateResponseDto> {
    const stored = await this.systemMetadataRepository.get(SystemMetadataKey.VersionCheckState);
    // FL-142: staged-rollout seed remains server-internal.
    return {
      checkedAt: stored?.checkedAt ?? null,
      releaseVersion: stored?.releaseVersion ?? null,
    };
  }

  private async loadSetupState(): Promise<FrameleafSetupState> {
    const record = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafSetup);
    return {
      completed: record?.completed === true,
      completedAt: record?.completedAt ?? null,
      flow: normalizeFlow(record?.flow),
      progress: record?.progress ?? null,
      updatedAt: record?.updatedAt ?? null,
    };
  }

  private async saveSetupState(state: FrameleafSetupState): Promise<void> {
    await this.systemMetadataRepository.set(SystemMetadataKey.FrameleafSetup, {
      ...state,
      updatedAt: new Date().toISOString(),
    });
  }

  private async determineFlow(state: FrameleafSetupState): Promise<FrameleafSetupFlow> {
    return state.flow ?? (await this.inferInitialFlow());
  }

  /**
   * Infers the initial flow when none is stored: at most one account with zero items indicates
   * a fresh server; otherwise treat it as an existing library.
   */
  private async inferInitialFlow(): Promise<FrameleafSetupFlow> {
    const accountStats = await this.userRepository.getUserStats();
    const mediaCount = accountStats.reduce((acc, entry) => acc + Number(entry.photos) + Number(entry.videos), 0);
    return accountStats.length <= 1 && mediaCount === 0 ? 'new' : 'existing';
  }
}
