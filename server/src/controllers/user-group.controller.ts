import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  UserGroupAlbumDto,
  UserGroupAlbumParamDto,
  UserGroupCreateDto,
  UserGroupMembersDto,
  UserGroupResponseDto,
  UserGroupUpdateDto,
} from 'src/dtos/user-group.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { UserGroupService } from 'src/services/user-group.service.js';
import { UUIDParamDto } from 'src/validation.js';

const added = () => new HistoryBuilder().added('v3');

@ApiTags(ApiTag.UserGroups)
@Controller('admin/user-groups')
export class UserGroupAdminController {
  constructor(private service: UserGroupService) {}

  @Get()
  @Authenticated({ permission: Permission.AdminUserRead, admin: true })
  @Endpoint({
    summary: 'List all groups',
    description: 'Every household group, its members and what is shared with it.',
    history: added(),
  })
  getAllUserGroupsAdmin(@Auth() auth: AuthDto): Promise<UserGroupResponseDto[]> {
    return this.service.getAllAdmin(auth);
  }

  @Post()
  @Authenticated({ permission: Permission.AdminUserCreate, admin: true })
  @Endpoint({ summary: 'Create a group', history: added() })
  createUserGroup(@Auth() auth: AuthDto, @Body() dto: UserGroupCreateDto): Promise<UserGroupResponseDto> {
    return this.service.create(auth, dto);
  }

  @Get(':id')
  @Authenticated({ permission: Permission.AdminUserRead, admin: true })
  @Endpoint({ summary: 'Retrieve a group', history: added() })
  getUserGroupAdmin(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<UserGroupResponseDto> {
    return this.service.getAdmin(id, auth);
  }

  @Put(':id')
  @Authenticated({ permission: Permission.AdminUserUpdate, admin: true })
  @Endpoint({ summary: 'Rename or recolour a group', history: added() })
  updateUserGroup(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: UserGroupUpdateDto,
  ): Promise<UserGroupResponseDto> {
    return this.service.update(id, dto, auth);
  }

  @Delete(':id')
  @Authenticated({ permission: Permission.AdminUserDelete, admin: true })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Delete a group',
    description: 'Removes only the access the group gave; albums and spaces shared directly with a person stay.',
    history: added(),
  })
  deleteUserGroup(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<void> {
    return this.service.delete(auth, id);
  }

  @Put(':id/members')
  @Authenticated({ permission: Permission.AdminUserUpdate, admin: true })
  @Endpoint({
    summary: 'Add group members',
    description: 'New members get every album and space already shared with the group.',
    history: added(),
  })
  addUserGroupMembers(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: UserGroupMembersDto,
  ): Promise<UserGroupResponseDto> {
    return this.service.addMembers(auth, id, dto);
  }

  @Delete(':id/members')
  @Authenticated({ permission: Permission.AdminUserUpdate, admin: true })
  @Endpoint({
    summary: 'Remove group members',
    description: 'Removed members lose what the group gave them, and keep anything shared with them directly.',
    history: added(),
  })
  removeUserGroupMembers(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: UserGroupMembersDto,
  ): Promise<UserGroupResponseDto> {
    return this.service.removeMembers(auth, id, dto);
  }
}

@ApiTags(ApiTag.UserGroups)
@Controller('user-groups')
export class UserGroupController {
  constructor(private service: UserGroupService) {}

  @Get()
  @Authenticated({ permission: Permission.UserRead })
  @Endpoint({
    summary: 'List my groups',
    description: 'The household groups I am in, with members by name and what is shared with them.',
    history: added(),
  })
  getMyUserGroups(@Auth() auth: AuthDto): Promise<UserGroupResponseDto[]> {
    return this.service.getMine(auth);
  }

  @Get(':id')
  @Authenticated({ permission: Permission.UserRead })
  @Endpoint({
    summary: 'Retrieve a group I belong to',
    description: 'One household group I am in, with its members by name and what is shared with it.',
    history: added(),
  })
  getUserGroup(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<UserGroupResponseDto> {
    return this.service.getOne(auth, id);
  }

  @Put(':id/albums/:albumId')
  @Authenticated({ permission: Permission.AlbumShare })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Share an album or space with a group',
    description:
      'Every member of the group gets the album (a space sends them an invitation), including people added to the group later. Needs share rights on the album and membership of the group.',
    history: added(),
  })
  shareAlbumWithUserGroup(
    @Auth() auth: AuthDto,
    @Param() { id, albumId }: UserGroupAlbumParamDto,
    @Body() dto: UserGroupAlbumDto,
  ): Promise<void> {
    return this.service.shareAlbum(auth, id, albumId, dto);
  }

  @Delete(':id/albums/:albumId')
  @Authenticated({ permission: Permission.AlbumShare })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({ summary: 'Stop sharing an album or space with a group', history: added() })
  unshareAlbumWithUserGroup(@Auth() auth: AuthDto, @Param() { id, albumId }: UserGroupAlbumParamDto): Promise<void> {
    return this.service.unshareAlbum(auth, id, albumId);
  }
}
