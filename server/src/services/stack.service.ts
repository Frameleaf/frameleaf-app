import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { BulkIdsDto } from 'src/dtos/asset-ids.response.dto.js';
import { StackCreateDto, StackResponseDto, StackSearchDto, StackUpdateDto, mapStack } from 'src/dtos/stack.dto.js';
import { AssetVisibility, JobName, Permission } from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { isGranted } from 'src/utils/access.js';
import { type HiddenContentQueryOptions, getHiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { type LockedVisibilityOptions, getLockedVisibilityOptions } from 'src/utils/locked-visibility.js';
import { findOrFail } from 'src/utils/misc.js';
import { UUIDAssetIDParamDto } from 'src/validation.js';

@Injectable()
export class StackService extends BaseService {
  async search(auth: AuthDto, dto: StackSearchDto): Promise<StackResponseDto[]> {
    const options = this.nsfwOptions(auth);
    const query = {
      ownerId: auth.user.id,
      primaryAssetId: dto.primaryAssetId,
      ...options,
      // a stack led by Locked media, and its Locked members, only for the owner's elevated session
      ...getLockedVisibilityOptions(auth),
    };
    const stacks = await this.stackRepository.search(query);

    return stacks.map((stack) => mapStack(stack, { auth }));
  }

  async create(auth: AuthDto, dto: StackCreateDto): Promise<StackResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: dto.assetIds });

    let sequenced = false;
    const stack = await this.stackRepository.create({ ownerId: auth.user.id }, dto.assetIds, auth, (value) => {
      sequenced = value;
    });
    // a stack that holds a Locked photo became Locked as a whole (FL-53)
    if (stack.lockedAssetIds.length > 0) {
      await this.afterAssetsLocked(stack.lockedAssetIds, sequenced);
      // push a real-time update for every asset the new stack carried into the Locked folder, so an
      // open web client reflects the whole stack at once, not only the photo that was already Locked
      if (!sequenced) await this.notifyAssetsUpdated(stack.lockedAssetIds, auth.user.id);
    }

    if (sequenced) await this.stackRepository.enqueueLocalEffects();
    else await this.eventRepository.emit('StackCreate', { stackId: stack.id, userId: auth.user.id });

    return mapStack(stack, { auth });
  }

  /**
   * FL-1971: the "Stack with similar" automation action. Stacks the photo with the owner's other photos
   * taken within `seconds` of it (a burst) or, with `match: 'name'`, only those that also share its file
   * name without the extension (a RAW and its JPEG). The photo taken first is on top. Locked photos are
   * never pulled in, since a stack holding one goes Locked as a whole. With nothing to stack with, or when
   * they are already one stack, nothing changes.
   */
  async stackSimilar(
    auth: AuthDto,
    { assetId, match = 'time', seconds = 2 }: { assetId: string; match?: 'time' | 'name'; seconds?: number },
  ): Promise<{ stacked: number }> {
    const [asset] = await this.assetRepository.getByIds([assetId]);
    if (!asset || asset.ownerId !== auth.user.id || asset.deletedAt || asset.visibility === AssetVisibility.Locked) {
      return { stacked: 0 };
    }
    const window = Math.min(Math.max(Number(seconds) || 0, 0), 60) * 1000;
    const taken = new Date(asset.fileCreatedAt).getTime();
    const baseName = (name: string) => name.replace(/\.[^.]*$/, '').toLowerCase();
    const { items } = await this.searchRepository.searchMetadata(
      { page: 1, size: 50 },
      {
        userIds: [auth.user.id],
        takenAfter: new Date(taken - window),
        takenBefore: new Date(taken + window),
        withStacked: true,
        ...this.nsfwOptions(auth),
      },
    );
    const others = items.filter(
      (item) =>
        item.id !== asset.id &&
        item.ownerId === auth.user.id &&
        item.visibility !== AssetVisibility.Locked &&
        !item.isLocked &&
        (match !== 'name' || baseName(item.originalFileName) === baseName(asset.originalFileName)),
    );
    if (others.length === 0 || (asset.stackId && others.every((item) => item.stackId === asset.stackId))) {
      return { stacked: 0 };
    }
    const assetIds = [asset, ...others]
      .map((item) => ({ id: item.id, taken: new Date(item.fileCreatedAt).getTime() }))
      .sort((a, b) => a.taken - b.taken)
      .map(({ id }) => id);
    await this.create(auth, { assetIds });
    return { stacked: assetIds.length };
  }

  async get(auth: AuthDto, id: string): Promise<StackResponseDto> {
    await this.requireAccess({ auth, permission: Permission.StackRead, ids: [id] });
    const stack = await this.findOrFail(id, this.readOptions(auth));
    return mapStack(stack, { auth });
  }

  async update(auth: AuthDto, id: string, dto: StackUpdateDto): Promise<StackResponseDto> {
    await this.requireAccess({ auth, permission: Permission.StackUpdate, ids: [id] });
    const stack = await this.findOrFail(id, this.readOptions(auth));
    if (dto.primaryAssetId && stack.assets.every(({ id }) => id !== dto.primaryAssetId)) {
      throw new BadRequestException('Primary asset must be in the stack');
    }

    const options = this.readOptions(auth);
    // FL-953: a top photo the owner chose is kept; automatic stacking stops picking it
    const update = { id, primaryAssetId: dto.primaryAssetId, ...(dto.primaryAssetId && { autoVersion: null }) };
    let sequenced = false;
    const updatedStack = await this.stackRepository.update(id, update, options, auth, (value) => {
      sequenced = value;
    });
    if (sequenced) await this.stackRepository.enqueueLocalEffects();
    else await this.eventRepository.emit('StackUpdate', { stackId: id, userId: auth.user.id });

    return mapStack(updatedStack, { auth });
  }

  async runAutoStack(auth: AuthDto): Promise<void> {
    if (
      auth.apiKey &&
      !isGranted({
        requested: [Permission.StackCreate, Permission.StackUpdate, Permission.AssetUpdate],
        current: auth.apiKey.permissions,
      })
    ) {
      throw new ForbiddenException('Missing required permission');
    }
    await this.jobRepository.queue({ name: JobName.AutoStack, data: { userId: auth.user.id } });
  }

  async delete(auth: AuthDto, id: string): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.StackDelete, ids: [id] });
    let sequenced = false;
    await this.stackRepository.delete(id, auth, (value) => {
      sequenced = value;
    });
    if (sequenced) await this.stackRepository.enqueueLocalEffects();
    else await this.eventRepository.emit('StackDelete', { stackId: id, userId: auth.user.id });
  }

  async deleteAll(auth: AuthDto, dto: BulkIdsDto): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.StackDelete, ids: dto.ids });
    let sequenced = false;
    await this.stackRepository.deleteAll(dto.ids, auth, (value) => {
      sequenced = value;
    });
    if (sequenced) await this.stackRepository.enqueueLocalEffects();
    else await this.eventRepository.emit('StackDeleteAll', { stackIds: dto.ids, userId: auth.user.id });
  }

  async unstackSelection(auth: AuthDto, stackIds: string[], assetIds: string[], elevated: boolean) {
    if (!auth.system || auth.sharedLink) throw new ForbiddenException('Bulk unstack requires the owner worker');
    let sequenced = false;
    const result = await this.stackRepository.unstackSelection(auth, stackIds, assetIds, elevated, (value) => {
      sequenced = value;
    });
    if (sequenced) await this.stackRepository.enqueueLocalEffects();
    else if (result.deletedStackIds.length > 0)
      await this.eventRepository.emit('StackDeleteAll', { stackIds: result.deletedStackIds, userId: auth.user.id });
    return result;
  }

  async removeAsset(auth: AuthDto, dto: UUIDAssetIDParamDto): Promise<void> {
    const { id: stackId, assetId } = dto;
    await this.requireAccess({ auth, permission: Permission.StackUpdate, ids: [stackId] });

    const stack = await this.stackRepository.getForAssetRemoval(assetId);

    if (!stack?.id || stack.id !== stackId) {
      throw new BadRequestException('Asset not in stack');
    }

    if (stack.primaryAssetId === assetId) {
      throw new BadRequestException("Cannot remove stack's primary asset");
    }

    let sequenced = false;
    await this.stackRepository.removeMember(stackId, assetId, auth, (value) => {
      sequenced = value;
    });
    if (sequenced) await this.stackRepository.enqueueLocalEffects();
    else await this.eventRepository.emit('StackUpdate', { stackId, userId: auth.user.id });
  }

  private findOrFail(id: string, options?: HiddenContentQueryOptions & LockedVisibilityOptions) {
    return findOrFail(
      () => (options ? this.stackRepository.getById(id, options) : this.stackRepository.getById(id)),
      'Asset stack',
    );
  }

  private nsfwOptions(auth: AuthDto) {
    return auth.hideNsfwAssets ? getHiddenContentQueryOptions(auth) : undefined;
  }

  /** What a stack read may show this viewer: hidden-content settings, and their Locked media only when elevated. */
  private readOptions(auth: AuthDto): (HiddenContentQueryOptions & LockedVisibilityOptions) | undefined {
    const options = { ...this.nsfwOptions(auth), ...getLockedVisibilityOptions(auth) };
    return Object.keys(options).length > 0 ? options : undefined;
  }
}
