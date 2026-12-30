import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { BulkIdsDto } from 'src/dtos/asset-ids.response.dto.js';
import { Stack } from 'src/database.js';
import { StackCreateDto, StackResponseDto, StackSearchDto, StackUpdateDto, mapStack } from 'src/dtos/stack.dto.js';
import { AssetVisibility, JobName, Permission } from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { isGranted } from 'src/utils/access.js';
import {
  type HiddenContentQueryOptions,
  getHiddenContentQueryOptions,
  markHiddenByRules,
} from 'src/utils/hidden-content.js';
import { type LockedVisibilityOptions, getLockedVisibilityOptions } from 'src/utils/locked-visibility.js';
import { findOrFail } from 'src/utils/misc.js';
import { UUIDAssetIDParamDto } from 'src/validation.js';

const AUTO_STACK_REQUIRED_PERMISSIONS = [Permission.StackCreate, Permission.StackUpdate, Permission.AssetUpdate];
const MAX_SIMILAR_WINDOW_SECONDS = 60;
const SIMILAR_SEARCH_PAGE_SIZE = 50;

const normalizeStem = (filename: string): string => filename.replace(/\.[^.]*$/, '').toLowerCase();

const clampWindowMs = (seconds: number): number => {
  const safeSeconds = Math.min(Math.max(seconds || 0, 0), MAX_SIMILAR_WINDOW_SECONDS);
  return safeSeconds * 1000;
};

@Injectable()
export class StackService extends BaseService {
  /** FL-2513: with which of the photos the owner's Locked rules hide, as every other list says. */
  private async mapStacks(auth: AuthDto, stacks: Stack[]): Promise<StackResponseDto[]> {
    const responses = stacks.map((stack) => mapStack(stack, { auth }));
    await markHiddenByRules(
      auth,
      responses.flatMap(({ assets }) => assets),
      (ids, query) => this.assetRepository.getHiddenContentAssetIds(ids, query),
    );
    return responses;
  }

  async search(auth: AuthDto, dto: StackSearchDto): Promise<StackResponseDto[]> {
    const query = {
      ownerId: auth.user.id,
      primaryAssetId: dto.primaryAssetId,
      ...this.nsfwFilter(auth),
      ...getLockedVisibilityOptions(auth),
    };
    const stacks = await this.stackRepository.search(query);
    return this.mapStacks(auth, stacks);
  }

  async create(auth: AuthDto, dto: StackCreateDto): Promise<StackResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: dto.assetIds });

    let sequenced = false;
    const created = await this.stackRepository.create({ ownerId: auth.user.id }, dto.assetIds, auth, (flag) => {
      sequenced = flag;
    });

    if (created.lockedAssetIds.length > 0) {
      await this.afterAssetsLocked(created.lockedAssetIds, sequenced);
      if (!sequenced) {
        await this.notifyAssetsUpdated(created.lockedAssetIds, auth.user.id);
      }
    }

    await this.finalizeMutation(sequenced, () =>
      this.eventRepository.emit('StackCreate', { stackId: created.id, userId: auth.user.id }),
    );

    return mapStack(created, { auth });
  }

  /**
   * Stacks an unlocked asset with nearby owner photos captured within `seconds`, optionally requiring
   * a matching filename stem. Earliest capture becomes the stack primary.
   */
  async stackSimilar(
    auth: AuthDto,
    { assetId, match = 'time', seconds = 2 }: { assetId: string; match?: 'time' | 'name'; seconds?: number },
  ): Promise<{ stacked: number }> {
    const [target] = await this.assetRepository.getByIds([assetId]);
    if (
      !target ||
      target.ownerId !== auth.user.id ||
      target.deletedAt ||
      target.visibility === AssetVisibility.Locked
    ) {
      return { stacked: 0 };
    }

    const deltaMs = clampWindowMs(seconds);
    const captureTime = new Date(target.fileCreatedAt).getTime();
    const targetStem = normalizeStem(target.originalFileName);

    const { items } = await this.searchRepository.searchMetadata(
      { page: 1, size: SIMILAR_SEARCH_PAGE_SIZE },
      {
        userIds: [auth.user.id],
        takenAfter: new Date(captureTime - deltaMs),
        takenBefore: new Date(captureTime + deltaMs),
        withStacked: true,
        ...this.nsfwFilter(auth),
      },
    );

    const matches = items.filter((candidate) => {
      if (candidate.id === target.id || candidate.ownerId !== auth.user.id) {
        return false;
      }
      if (candidate.visibility === AssetVisibility.Locked || candidate.isLocked) {
        return false;
      }
      return match !== 'name' || normalizeStem(candidate.originalFileName) === targetStem;
    });

    const alreadyUnified = Boolean(target.stackId && matches.every((item) => item.stackId === target.stackId));
    if (matches.length === 0 || alreadyUnified) {
      return { stacked: 0 };
    }

    const orderedIds = [target, ...matches]
      .map((item) => ({ id: item.id, timestamp: new Date(item.fileCreatedAt).getTime() }))
      .sort((left, right) => left.timestamp - right.timestamp)
      .map((entry) => entry.id);

    await this.create(auth, { assetIds: orderedIds });
    return { stacked: orderedIds.length };
  }

  async get(auth: AuthDto, id: string): Promise<StackResponseDto> {
    await this.requireAccess({ auth, permission: Permission.StackRead, ids: [id] });
    const stack = await this.loadStackOrFail(id, this.visibilityOptions(auth));
    const [response] = await this.mapStacks(auth, [stack]);
    return response;
  }

  async update(auth: AuthDto, id: string, dto: StackUpdateDto): Promise<StackResponseDto> {
    await this.requireAccess({ auth, permission: Permission.StackUpdate, ids: [id] });

    const options = this.visibilityOptions(auth);
    const existing = await this.loadStackOrFail(id, options);
    if (dto.primaryAssetId && existing.assets.every((member) => member.id !== dto.primaryAssetId)) {
      throw new BadRequestException('Primary asset must be in the stack');
    }

    const patch = {
      id,
      primaryAssetId: dto.primaryAssetId,
      ...(dto.primaryAssetId && { autoVersion: null }),
    };

    let sequenced = false;
    const updated = await this.stackRepository.update(id, patch, options, auth, (flag) => {
      sequenced = flag;
    });

    await this.finalizeMutation(sequenced, () =>
      this.eventRepository.emit('StackUpdate', { stackId: id, userId: auth.user.id }),
    );

    const [response] = await this.mapStacks(auth, [updated]);
    return response;
  }

  async runAutoStack(auth: AuthDto): Promise<void> {
    if (auth.apiKey && !isGranted({ requested: AUTO_STACK_REQUIRED_PERMISSIONS, current: auth.apiKey.permissions })) {
      throw new ForbiddenException('Missing required permission');
    }
    await this.jobRepository.queue({ name: JobName.AutoStack, data: { userId: auth.user.id } });
  }

  async delete(auth: AuthDto, id: string): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.StackDelete, ids: [id] });

    let sequenced = false;
    await this.stackRepository.delete(id, auth, (flag) => {
      sequenced = flag;
    });

    await this.finalizeMutation(sequenced, () =>
      this.eventRepository.emit('StackDelete', { stackId: id, userId: auth.user.id }),
    );
  }

  async deleteAll(auth: AuthDto, dto: BulkIdsDto): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.StackDelete, ids: dto.ids });

    let sequenced = false;
    await this.stackRepository.deleteAll(dto.ids, auth, (flag) => {
      sequenced = flag;
    });

    await this.finalizeMutation(sequenced, () =>
      this.eventRepository.emit('StackDeleteAll', { stackIds: dto.ids, userId: auth.user.id }),
    );
  }

  async unstackSelection(auth: AuthDto, stackIds: string[], assetIds: string[], elevated: boolean) {
    if (!auth.system || auth.sharedLink) {
      throw new ForbiddenException('Bulk unstack requires the owner worker');
    }

    let sequenced = false;
    const outcome = await this.stackRepository.unstackSelection(auth, stackIds, assetIds, elevated, (flag) => {
      sequenced = flag;
    });

    await this.finalizeMutation(sequenced, async () => {
      if (outcome.deletedStackIds.length > 0) {
        await this.eventRepository.emit('StackDeleteAll', {
          stackIds: outcome.deletedStackIds,
          userId: auth.user.id,
        });
      }
    });

    return outcome;
  }

  async removeAsset(auth: AuthDto, dto: UUIDAssetIDParamDto): Promise<void> {
    const { id: stackId, assetId } = dto;
    await this.requireAccess({ auth, permission: Permission.StackUpdate, ids: [stackId] });

    const membership = await this.stackRepository.getForAssetRemoval(assetId);
    if (!membership?.id || membership.id !== stackId) {
      throw new BadRequestException('Asset not in stack');
    }
    if (membership.primaryAssetId === assetId) {
      throw new BadRequestException("Cannot remove stack's primary asset");
    }

    let sequenced = false;
    await this.stackRepository.removeMember(stackId, assetId, auth, (flag) => {
      sequenced = flag;
    });

    await this.finalizeMutation(sequenced, () =>
      this.eventRepository.emit('StackUpdate', { stackId, userId: auth.user.id }),
    );
  }

  private async finalizeMutation(sequenced: boolean, emitLegacyEvent: () => Promise<void>): Promise<void> {
    if (sequenced) {
      await this.stackRepository.enqueueLocalEffects();
    } else {
      await emitLegacyEvent();
    }
  }

  private loadStackOrFail(id: string, options?: HiddenContentQueryOptions & LockedVisibilityOptions) {
    return findOrFail(
      () => (options ? this.stackRepository.getById(id, options) : this.stackRepository.getById(id)),
      'Asset stack',
    );
  }

  private nsfwFilter(auth: AuthDto): HiddenContentQueryOptions | undefined {
    return auth.hideNsfwAssets ? getHiddenContentQueryOptions(auth) : undefined;
  }

  private visibilityOptions(auth: AuthDto): (HiddenContentQueryOptions & LockedVisibilityOptions) | undefined {
    const combined = { ...this.nsfwFilter(auth), ...getLockedVisibilityOptions(auth) };
    return Object.keys(combined).length > 0 ? combined : undefined;
  }
}
