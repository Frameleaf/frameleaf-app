import { BadRequestException, Injectable } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { MaybeDuplicate } from 'src/dtos/activity.dto.js';
import {
  ClusterGroupRequestCreateDto,
  ClusterGroupRequestResponseDto,
  mapClusterGroupRequest,
} from 'src/dtos/cluster-group.dto.js';
import { UserResponseDto, mapUser } from 'src/dtos/user.dto.js';
import { JobName, Permission } from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { findOrFail } from 'src/utils/misc.js';

@Injectable()
export class ClusterGroupService extends BaseService {
  async getRequests(auth: AuthDto): Promise<ClusterGroupRequestResponseDto[]> {
    const pending = await this.clusterGroupRepository.searchRequests({
      userId: auth.user.id,
    });
    return pending.map((request) => mapClusterGroupRequest(request));
  }

  async getRequestsForGroup(auth: AuthDto, clusterGroupId: string): Promise<ClusterGroupRequestResponseDto[]> {
    await this.assertPermission(auth, Permission.ClusterGroupRead, clusterGroupId);
    const pending = await this.clusterGroupRepository.searchRequests({
      clusterGroupId,
    });
    return pending.map((request) => mapClusterGroupRequest(request));
  }

  async getUsers(auth: AuthDto, clusterGroupId: string): Promise<UserResponseDto[]> {
    await this.assertPermission(auth, Permission.ClusterGroupRead, clusterGroupId);
    const members = await this.clusterGroupRepository.getUsers({
      clusterGroupId,
      userId: auth.user.id,
    });
    return members.map((member) => mapUser(member));
  }

  async createRequest(
    auth: AuthDto,
    clusterGroupId: string,
    dto: ClusterGroupRequestCreateDto,
  ): Promise<MaybeDuplicate<ClusterGroupRequestResponseDto>> {
    await this.assertPermission(auth, Permission.ClusterGroupRequestCreate, clusterGroupId);

    const targetUserId = dto.userId;
    if (targetUserId === auth.user.id) {
      throw new BadRequestException('Cannot request to join your own cluster group');
    }

    await findOrFail(() => this.userRepository.get(targetUserId, {}), 'User');

    const created = await findOrFail(
      () => this.clusterGroupRepository.createRequest({ clusterGroupId, userId: targetUserId }),
      'Request',
    );

    if (created.isInserted) {
      await this.eventRepository.emit('ClusterGroupRequest', {
        clusterGroupId,
        userId: targetUserId,
        senderId: auth.user.id,
        senderName: auth.user.name,
      });
    }

    return {
      duplicate: !created.isInserted,
      value: mapClusterGroupRequest(created),
    };
  }

  async acceptRequest(auth: AuthDto, id: string): Promise<void> {
    await this.assertPermission(auth, Permission.ClusterGroupRequestRead, id);

    const currentUserId = auth.user.id;
    await this.clusterGroupRepository.withMembershipChange(currentUserId, async () => {
      const pending = await findOrFail(() => this.clusterGroupRepository.getRequest(id, true), 'Request');
      if (pending.userId !== currentUserId) {
        throw new BadRequestException('Request belongs to another user');
      }

      await this.transferUserToGroup(currentUserId, pending.clusterGroupId);
      await this.clusterGroupRepository.deleteRequest(pending.id);
    });
  }

  async deleteRequest(auth: AuthDto, id: string): Promise<void> {
    await this.assertPermission(auth, Permission.ClusterGroupRequestDelete, id);
    await this.clusterGroupRepository.deleteRequest(id);
  }

  async regeneratePeople(auth: AuthDto, id: string): Promise<void> {
    await this.assertPermission(auth, Permission.ClusterGroupRead, id);
    await this.jobRepository.queue({
      name: JobName.FacialRecognitionQueueAll,
      data: { clusterGroupId: id, force: true },
    });
  }

  async leave(auth: AuthDto, clusterGroupId: string): Promise<void> {
    await this.assertPermission(auth, Permission.ClusterGroupLeave, clusterGroupId);

    const currentUserId = auth.user.id;
    await this.clusterGroupRepository.withMembershipChange(currentUserId, async (activeGroupId) => {
      if (activeGroupId !== clusterGroupId) {
        throw new BadRequestException('User is no longer a member of this cluster group');
      }

      const sharedWithOthers = await this.clusterGroupRepository.hasOtherMembers({
        clusterGroupId,
        userId: currentUserId,
      });
      if (!sharedWithOthers) {
        throw new BadRequestException('Cannot leave a cluster group without any other members');
      }

      const freshGroup = await this.clusterGroupRepository.create();
      await this.transferUserToGroup(currentUserId, freshGroup.id);
    });
  }

  private assertPermission(auth: AuthDto, permission: Permission, id: string): Promise<void> {
    return this.requireAccess({ auth, permission, ids: [id] });
  }

  private async transferUserToGroup(userId: string, nextClusterGroupId: string): Promise<void> {
    await this.personRepository.reassignCluster({
      userId,
      newClusterId: nextClusterGroupId,
    });
    await this.userRepository.update(userId, {
      clusterGroupId: nextClusterGroupId,
    });
  }
}
