import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Put, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import { ClusterGroupRequestCreateDto, ClusterGroupRequestResponseDto } from 'src/dtos/cluster-group.dto.js';
import { UserResponseDto } from 'src/dtos/user.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { ClusterGroupService } from 'src/services/cluster-group.service.js';
import { UUIDParamDto } from 'src/validation.js';

@ApiTags(ApiTag.ClusterGroups)
@Controller('cluster-groups')
export class ClusterGroupController {
  constructor(private readonly clusterGroupService: ClusterGroupService) {}

  // =========================================================================
  // Incoming Invitations for the Current User
  // =========================================================================

  @Get('requests')
  @Authenticated({ permission: Permission.ClusterGroupRequestRead })
  @Endpoint({
    summary: 'Retrieve cluster group requests',
    description: 'Retrieve the pending requests for the current user to join a cluster group.',
    history: new HistoryBuilder().added('v3.2.0'),
  })
  getClusterGroupRequests(@Auth() auth: AuthDto): Promise<ClusterGroupRequestResponseDto[]> {
    return this.clusterGroupService.getRequests(auth);
  }

  @Post('requests/:id/accept')
  @Authenticated({ permission: Permission.ClusterGroupRequestCreate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Accept a cluster group request',
    description: 'Join the cluster group the request was created for.',
    history: new HistoryBuilder().added('v3.2.0'),
  })
  acceptClusterGroupRequest(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<void> {
    return this.clusterGroupService.acceptRequest(auth, params.id);
  }

  @Delete('requests/:id')
  @Authenticated({ permission: Permission.ClusterGroupRequestDelete })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Decline a cluster group request',
    description: 'Delete a pending request to join a cluster group.',
    history: new HistoryBuilder().added('v3.2.0'),
  })
  deleteClusterGroupRequest(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<void> {
    return this.clusterGroupService.deleteRequest(auth, params.id);
  }

  // =========================================================================
  // Group Membership, Outgoing Invitations & Re-Clustering
  // =========================================================================

  @Get(':id/requests')
  @Authenticated({ permission: Permission.ClusterGroupRequestRead })
  @Endpoint({
    summary: 'Retrieve the requests sent by a cluster group',
    description: 'Retrieve the pending requests for other users to join the cluster group.',
    history: new HistoryBuilder().added('v3.2.0'),
  })
  getClusterGroupRequestsForGroup(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
  ): Promise<ClusterGroupRequestResponseDto[]> {
    return this.clusterGroupService.getRequestsForGroup(auth, params.id);
  }

  @Put(':id/requests')
  @Authenticated({ permission: Permission.ClusterGroupRequestCreate })
  @Endpoint({
    summary: 'Create a cluster group request',
    description: 'Ask another user to join the cluster group of the current user.',
    history: new HistoryBuilder().added('v3.2.0'),
  })
  async createClusterGroupRequest(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() payload: ClusterGroupRequestCreateDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ClusterGroupRequestResponseDto> {
    const outcome = await this.clusterGroupService.createRequest(auth, params.id, payload);
    response.status(outcome.duplicate ? HttpStatus.OK : HttpStatus.CREATED);
    return outcome.value;
  }

  @Get(':id/users')
  @Authenticated({ permission: Permission.ClusterGroupRead })
  @Endpoint({
    summary: 'Retrieve the users of a cluster group',
    description: 'Retrieve the users that are a member of the cluster group.',
    history: new HistoryBuilder().added('v3.2.0'),
  })
  getClusterGroupUsers(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<UserResponseDto[]> {
    return this.clusterGroupService.getUsers(auth, params.id);
  }

  @Post(':id/regenerate-people')
  @Authenticated({ permission: Permission.ClusterGroupRead })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Regenerate people of users in cluster group',
    description: 'Forcefully re-run facial recognition for all faces of users in this group.',
    history: new HistoryBuilder().added('v3.2.0'),
  })
  clusterGroupRegeneratePeople(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<void> {
    return this.clusterGroupService.regeneratePeople(auth, params.id);
  }

  @Post(':id/leave')
  @Authenticated({ permission: Permission.ClusterGroupLeave })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Leave a cluster group',
    description: 'Move the current user into a new cluster group of their own.',
    history: new HistoryBuilder().added('v3.2.0'),
  })
  leaveClusterGroup(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<void> {
    return this.clusterGroupService.leave(auth, params.id);
  }
}
