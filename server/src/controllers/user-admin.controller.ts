import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiExcludeEndpoint, ApiTags } from '@nestjs/swagger';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { LoginDetails } from 'src/services/auth.service.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import { AssetStatsDto, AssetStatsResponseDto } from 'src/dtos/asset.dto.js';
import { CalendarHeatmapDto, CalendarHeatmapResponseDto } from 'src/dtos/calendar-heatmap.dto.js';
import { SessionResponseDto } from 'src/dtos/session.dto.js';
import { UserPreferencesResponseDto, UserPreferencesUpdateDto } from 'src/dtos/user-preferences.dto.js';
import {
  UserAdminCreateDto,
  UserAdminDeleteDto,
  UserAdminHistoryResponseDto,
  UserAdminHistorySearchDto,
  UserAdminPasswordLinkResponseDto,
  UserAdminPinCodeStateResponseDto,
  UserAdminResponseDto,
  UserAdminSearchDto,
  UserAdminSessionParamDto,
  UserAdminUpdateDto,
} from 'src/dtos/user.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated, GetLoginDetails } from 'src/middleware/auth.guard.js';
import { UserAdminService } from 'src/services/user-admin.service.js';
import { UUIDParamDto } from 'src/validation.js';

@ApiTags(ApiTag.UsersAdmin)
@Controller('admin/users')
export class UserAdminController {
  constructor(private readonly userAdminService: UserAdminService) {}

  // ---------------------------------------------------------------------------
  // User Account Directory & Lifecycle
  // ---------------------------------------------------------------------------

  @Get()
  @Authenticated({ permission: Permission.AdminUserRead, admin: true })
  @Endpoint({
    summary: 'Search users',
    description: 'Search for users.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  searchUsersAdmin(@Auth() auth: AuthDto, @Query() query: UserAdminSearchDto): Promise<UserAdminResponseDto[]> {
    return this.userAdminService.search(auth, query);
  }

  @Post()
  @Authenticated({ permission: Permission.AdminUserCreate, admin: true })
  @Endpoint({
    summary: 'Create a user',
    description: 'Create a new user.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  createUserAdmin(@Auth() auth: AuthDto, @Body() body: UserAdminCreateDto): Promise<UserAdminResponseDto> {
    return this.userAdminService.create(auth, body);
  }

  @Get(':id')
  @Authenticated({ permission: Permission.AdminUserRead, admin: true })
  @Endpoint({
    summary: 'Retrieve a user',
    description: 'Retrieve  a specific user by their ID.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getUserAdmin(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<UserAdminResponseDto> {
    return this.userAdminService.get(auth, params.id);
  }

  @Put(':id')
  @Authenticated({ permission: Permission.AdminUserUpdate, admin: true })
  @Endpoint({
    summary: 'Update a user',
    description: 'Update an existing user.',
    history: new HistoryBuilder()
      .added('v1')
      .beta('v1')
      .stable('v2')
      .deprecated('v3', { replacementId: 'updateUserAdmin' }),
  })
  updateUserAdmin(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() body: UserAdminUpdateDto,
  ): Promise<UserAdminResponseDto> {
    return this.userAdminService.update(auth, params.id, body);
  }

  @Patch(':id')
  @ApiExcludeEndpoint()
  @Authenticated({ permission: Permission.AdminUserUpdate, admin: true })
  updateUserAdminV3(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() body: UserAdminUpdateDto,
  ): Promise<UserAdminResponseDto> {
    return this.userAdminService.update(auth, params.id, body);
  }

  @Delete(':id')
  @Authenticated({ permission: Permission.AdminUserDelete, admin: true })
  @Endpoint({
    summary: 'Delete a user',
    description: 'Delete a user.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  deleteUserAdmin(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() body: UserAdminDeleteDto,
    @GetLoginDetails() loginDetails: LoginDetails,
  ): Promise<UserAdminResponseDto> {
    return this.userAdminService.delete(auth, params.id, body, loginDetails);
  }

  @Post(':id/restore')
  @Authenticated({ permission: Permission.AdminUserDelete, admin: true })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Restore a deleted user',
    description: 'Restore a previously deleted user.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  restoreUserAdmin(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<UserAdminResponseDto> {
    return this.userAdminService.restore(auth, params.id);
  }

  // ---------------------------------------------------------------------------
  // Credentials, Sessions & Sign-In Recovery
  // ---------------------------------------------------------------------------

  @Post(':id/password-link')
  @Authenticated({ permission: Permission.AdminUserUpdate, admin: true })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Email a link to choose a password',
    description:
      'Email the person a single-use link (valid 7 days) to choose their own password. The administrator never sees it. Needs email to be set up and a public address.',
    history: new HistoryBuilder().added('v3.2.1'),
  })
  sendUserPasswordLinkAdmin(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<void> {
    return this.userAdminService.sendPasswordLink(auth, params.id);
  }

  @Post(':id/setup-link')
  @Authenticated({ permission: Permission.AdminUserUpdate, admin: true })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Create a setup link to choose a password',
    description:
      'Create a single-use link (valid 7 days) for the person to choose their own password and return it to the administrator to send. Works on a home address without email set up; only the hash is stored.',
    history: new HistoryBuilder().added('v3.2.1'),
  })
  createUserSetupLinkAdmin(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
  ): Promise<UserAdminPasswordLinkResponseDto> {
    return this.userAdminService.createSetupLink(auth, params.id);
  }

  @Get(':id/sessions')
  @Authenticated({ permission: Permission.AdminSessionRead, admin: true })
  @Endpoint({
    summary: 'Retrieve user sessions',
    description: 'Retrieve all sessions for a specific user.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getUserSessionsAdmin(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<SessionResponseDto[]> {
    return this.userAdminService.getSessions(auth, params.id);
  }

  @Delete(':id/sessions/:sessionId')
  @Authenticated({ permission: Permission.AdminSessionDelete, admin: true })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Delete a user session',
    description: 'Delete a specific session for a specific user, signing that device out.',
    history: new HistoryBuilder().added('v3').stable('v3'),
  })
  deleteUserSessionAdmin(@Auth() auth: AuthDto, @Param() params: UserAdminSessionParamDto): Promise<void> {
    return this.userAdminService.deleteSession(auth, params.id, params.sessionId);
  }

  @Get(':id/pin-code')
  @Authenticated({ permission: Permission.AdminUserRead, admin: true })
  @Endpoint({
    summary: 'Retrieve whether a user has a PIN',
    description: 'Retrieve whether a specific user has a PIN code set, never the PIN itself.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  getUserPinCodeStateAdmin(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
  ): Promise<UserAdminPinCodeStateResponseDto> {
    return this.userAdminService.getPinCodeState(auth, params.id);
  }

  @Delete(':id/two-factor')
  @Authenticated({ permission: Permission.AdminUserUpdate, admin: true })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Turn off two-step sign-in for a user',
    description:
      'Turn off two-step sign-in for someone who lost their authenticator and recovery codes. Recorded in the account history.',
    history: new HistoryBuilder().added('v3.4.0').beta('v3.4.0'),
  })
  resetUserTwoFactorAdmin(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<void> {
    return this.userAdminService.resetTwoFactor(auth, params.id);
  }

  @Post(':id/reset-sign-in')
  @Authenticated({ permission: Permission.AdminUserUpdate, admin: true })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Reset sign-in for a user',
    description:
      'For someone who can’t get in: emails them a link to choose a new password, removes their authenticator and passkeys, and signs out every session. Needs email set up on this server. Recorded in the account history.',
    history: new HistoryBuilder().added('v3.5.0').beta('v3.5.0'),
  })
  resetUserSignInAdmin(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<void> {
    return this.userAdminService.resetSignIn(auth, params.id);
  }

  @Delete(':id/passkeys')
  @Authenticated({ permission: Permission.AdminUserUpdate, admin: true })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Remove all passkeys of a user',
    description:
      'Remove every passkey of someone who lost a device and can’t sign in to remove it. Sessions they started are signed out. Recorded in the account history.',
    history: new HistoryBuilder().added('v3.4.0').beta('v3.4.0'),
  })
  removeUserPasskeysAdmin(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<void> {
    return this.userAdminService.removePasskeys(auth, params.id);
  }

  // ---------------------------------------------------------------------------
  // Activity, Statistics & User Preferences
  // ---------------------------------------------------------------------------

  @Get(':id/calendar-heatmap')
  @Authenticated({ permission: Permission.AdminUserRead, admin: true })
  @Endpoint({
    summary: 'Retrieve calendar heatmap activity',
    description: 'Retrieve activity counts for a specified period, in a calendar heatmap format.',
    history: new HistoryBuilder().added('v3').stable('v3'),
  })
  getUserCalendarHeatmapAdmin(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Query() query: CalendarHeatmapDto,
  ): Promise<CalendarHeatmapResponseDto> {
    return this.userAdminService.getCalendarHeatmap(auth, params.id, query);
  }

  @Get(':id/history')
  @Authenticated({ permission: Permission.AdminUserRead, admin: true })
  @Endpoint({
    summary: 'Retrieve user history',
    description:
      'What administrators did to a specific user and their libraries, newest first: account creation, profile, role, quota and storage label changes, password and PIN resets, signed-out devices, preference changes, deletion and restore, and library changes and scans. Page with `before` and `take`.',
    history: new HistoryBuilder().added('v3').stable('v3'),
  })
  getUserHistoryAdmin(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Query() query: UserAdminHistorySearchDto,
  ): Promise<UserAdminHistoryResponseDto> {
    return this.userAdminService.getHistory(auth, params.id, query);
  }

  @Get(':id/statistics')
  @Authenticated({ permission: Permission.AdminUserRead, admin: true })
  @Endpoint({
    summary: 'Retrieve user statistics',
    description: 'Retrieve asset statistics for a specific user.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getUserStatisticsAdmin(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Query() query: AssetStatsDto,
  ): Promise<AssetStatsResponseDto> {
    return this.userAdminService.getStatistics(auth, params.id, query);
  }

  @Get(':id/preferences')
  @Authenticated({ permission: Permission.AdminUserRead, admin: true })
  @Endpoint({
    summary: 'Retrieve user preferences',
    description: 'Retrieve the preferences of a specific user.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getUserPreferencesAdmin(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<UserPreferencesResponseDto> {
    return this.userAdminService.getPreferences(auth, params.id);
  }

  @Put(':id/preferences')
  @Authenticated({ permission: Permission.AdminUserUpdate, admin: true })
  @Endpoint({
    summary: 'Update user preferences',
    description: 'Update the preferences of a specific user.',
    history: new HistoryBuilder()
      .added('v1')
      .beta('v1')
      .stable('v2')
      .deprecated('v3', { replacementId: 'updateUserPreferencesAdmin' }),
  })
  updateUserPreferencesAdmin(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() body: UserPreferencesUpdateDto,
  ): Promise<UserPreferencesResponseDto> {
    return this.userAdminService.updatePreferences(auth, params.id, body);
  }

  @Patch(':id/preferences')
  @ApiExcludeEndpoint()
  @Authenticated({ permission: Permission.AdminUserUpdate, admin: true })
  updateUserPreferencesAdminV3(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() body: UserPreferencesUpdateDto,
  ): Promise<UserPreferencesResponseDto> {
    return this.userAdminService.updatePreferences(auth, params.id, body);
  }
}
