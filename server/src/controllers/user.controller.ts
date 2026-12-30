import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Next,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { ApiBody, ApiConsumes, ApiExcludeEndpoint, ApiTags } from '@nestjs/swagger';
import type { NextFunction, Response } from 'express';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import { CalendarHeatmapDto, CalendarHeatmapResponseDto } from 'src/dtos/calendar-heatmap.dto.js';
import { LicenseActivateDto } from 'src/dtos/frameleaf-license.dto.js';
import { LicenseResponseDto } from 'src/dtos/license.dto.js';
import { OnboardingDto, OnboardingResponseDto } from 'src/dtos/onboarding.dto.js';
import { PinnedCollectionsResponseDto, PinnedCollectionsUpdateDto } from 'src/dtos/pinned-collection.dto.js';
import {
  UploadSkipAllowDto,
  UploadSkipAllowResponseDto,
  UploadSkipListDto,
  UploadSkipListResponseDto,
} from 'src/dtos/upload-skip.dto.js';
import {
  LockedRulesCountResponseDto,
  LockedRulesDraftDto,
  UserPreferenceHistoryResponseDto,
  UserPreferencesResponseDto,
  UserPreferencesUpdateDto,
} from 'src/dtos/user-preferences.dto.js';
import { CreateProfileImageDto, CreateProfileImageResponseDto } from 'src/dtos/user-profile.dto.js';
import {
  UnseenCountResponseDto,
  UserAdminResponseDto,
  UserChildPasswordDto,
  UserChildResponseDto,
  UserMeResponseDto,
  UserResponseDto,
  UserSearchDto,
  UserUpdateMeDto,
} from 'src/dtos/user.dto.js';
import { ApiTag, Permission, RouteKey } from 'src/enum.js';
import { Auth, Authenticated, FileResponse, PasswordChangeExempt } from 'src/middleware/auth.guard.js';
import { FileUploadInterceptor, takeUploadedFiles } from 'src/middleware/file-upload.interceptor.js';
import { RATE_LIMITS, RateLimited } from 'src/middleware/rate-limit.guard.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { FrameleafLicenseService } from 'src/services/frameleaf-license.service.js';
import { PinnedCollectionService } from 'src/services/pinned-collection.service.js';
import { UserService } from 'src/services/user.service.js';
import { sendFile } from 'src/utils/file.js';
import { UUIDParamDto } from 'src/validation.js';

@ApiTags(ApiTag.Users)
@Controller(RouteKey.User)
export class UserController {
  @Inject(PinnedCollectionService)
  private pins!: PinnedCollectionService;

  constructor(
    private readonly userService: UserService,
    private readonly licenseService: FrameleafLicenseService,
    private readonly logger: LoggingRepository,
  ) {}

  // ---------------------------------------------------------------------------
  // Directory & Self Profile (declared ahead of `:id` routes)
  // ---------------------------------------------------------------------------

  @Get()
  @Authenticated({ permission: Permission.UserRead })
  @Endpoint({
    summary: 'Get all users',
    description: 'Retrieve a list of all users on the server.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  searchUsers(@Auth() auth: AuthDto, @Query() query: UserSearchDto): Promise<UserResponseDto[]> {
    return this.userService.search(auth, query);
  }

  @Get('me')
  @PasswordChangeExempt()
  @Authenticated({ permission: Permission.UserRead })
  @Endpoint({
    summary: 'Get current user',
    description:
      'Retrieve information about the user making the API request, with their role on this server (`serverRole`) and whether they may upload here (`canUpload`), so an app can label the server and show backup only where it is allowed. `owner` (the administrator whose Frameleaf account owns this server) and `admin` administer it; `user` has their own library, as does everyone Frameleaf Cloud invited to this server.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getMyUser(@Auth() auth: AuthDto): Promise<UserMeResponseDto> {
    return this.userService.getMe(auth);
  }

  @Put('me')
  @PasswordChangeExempt()
  @Authenticated({ permission: Permission.UserUpdate })
  @Endpoint({
    summary: 'Update current user',
    description: 'Update the current user making the API request.',
    history: new HistoryBuilder()
      .added('v1')
      .beta('v1')
      .stable('v2')
      .deprecated('v3', { replacementId: 'updateMyUser' }),
  })
  updateMyUser(@Auth() auth: AuthDto, @Body() body: UserUpdateMeDto): Promise<UserAdminResponseDto> {
    return this.userService.updateMe(auth, body);
  }

  @Patch('me')
  @PasswordChangeExempt()
  @ApiExcludeEndpoint()
  @Authenticated({ permission: Permission.UserUpdate })
  updateMyUserV3(@Auth() auth: AuthDto, @Body() body: UserUpdateMeDto): Promise<UserAdminResponseDto> {
    return this.userService.updateMe(auth, body);
  }

  @Get('me/children')
  @Authenticated({ permission: Permission.UserRead })
  @Endpoint({
    summary: 'List my children',
    description: 'Retrieve the child accounts for which the signed-in user is a guardian.',
    history: new HistoryBuilder().added('v3.5.0'),
  })
  getMyChildren(@Auth() auth: AuthDto): Promise<UserChildResponseDto[]> {
    return this.userService.getMyChildren(auth);
  }

  @Get('me/unseen-count')
  @Authenticated({ permission: Permission.UserRead })
  @Endpoint({
    summary: 'Get my unseen count',
    description:
      'How many photos, videos and comments other people added to the shared spaces you belong to since you last marked each one visited (`POST /shared-spaces/{id}/visit`). Your own additions, pending invitations, and Locked, rule-hidden or trashed items are never counted.',
    history: new HistoryBuilder().added('v3.2.0'),
  })
  getMyUnseenCount(@Auth() auth: AuthDto): Promise<UnseenCountResponseDto> {
    return this.userService.getUnseenCount(auth);
  }

  @Get('me/calendar-heatmap')
  @Authenticated({ permission: Permission.UserRead })
  @Endpoint({
    summary: 'Retrieve calendar heatmap activity',
    description: 'Retrieve activity counts for a specified period, in a calendar heatmap format.',
    history: new HistoryBuilder().added('v3').stable('v3'),
  })
  getMyCalendarHeatmap(@Auth() auth: AuthDto, @Query() query: CalendarHeatmapDto): Promise<CalendarHeatmapResponseDto> {
    return this.userService.getCalendarHeatmap(auth, query);
  }

  // ---------------------------------------------------------------------------
  // Pinned Collections, Preferences & Upload Skips
  // ---------------------------------------------------------------------------

  @Get('me/pins')
  @Authenticated({ permission: Permission.UserPreferenceRead })
  @Endpoint({
    summary: 'Get my pinned collections',
    description:
      'Complete ordered snapshot of current access-filtered titles, counts and covers. Unavailable pins disclose only their opaque pin ID and kind. Requires a user session.',
    history: new HistoryBuilder().added('v3.2.0'),
  })
  getMyPinnedCollections(@Auth() auth: AuthDto): Promise<PinnedCollectionsResponseDto> {
    return this.pins.get(auth);
  }

  @Put('me/pins')
  @Authenticated({ permission: Permission.UserPreferenceUpdate })
  @Endpoint({
    summary: 'Replace my pinned collections',
    description:
      'Add, remove or reorder by replacing the complete ordered list against expectedRevision. Stale writes return 409. Retain unavailable pins using their opaque ID, kind and null targetId. Requires a user session.',
    history: new HistoryBuilder().added('v3.2.0'),
  })
  setMyPinnedCollections(
    @Auth() auth: AuthDto,
    @Body() body: PinnedCollectionsUpdateDto,
  ): Promise<PinnedCollectionsResponseDto> {
    return this.pins.set(auth, body);
  }

  @Get('me/preferences')
  @PasswordChangeExempt()
  @Authenticated({ permission: Permission.UserPreferenceRead })
  @Endpoint({
    summary: 'Get my preferences',
    description: 'Retrieve the preferences for the current user.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getMyPreferences(@Auth() auth: AuthDto): Promise<UserPreferencesResponseDto> {
    return this.userService.getMyPreferences(auth);
  }

  @Get('me/preferences/history')
  @Authenticated({ permission: Permission.UserPreferenceRead })
  @Endpoint({
    summary: 'Get my preference history',
    description:
      'The newest changes to the current user’s own preferences, with the device that saved each. Locked-content rules appear only as changed.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  getMyPreferenceHistory(@Auth() auth: AuthDto): Promise<UserPreferenceHistoryResponseDto> {
    return this.userService.getMyPreferenceHistory(auth);
  }

  @Post('me/preferences/locked-rules/count')
  @Authenticated({ permission: Permission.UserPreferenceRead })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Count what a draft of my Locked rules keeps Locked',
    description:
      'How many of your own photos and videos (timeline or archive) the people, pets and tags in a draft of your Locked rules match, before it is saved. Needs an unlocked session.',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  countLockedRules(@Auth() auth: AuthDto, @Body() body: LockedRulesDraftDto): Promise<LockedRulesCountResponseDto> {
    return this.userService.countLockedRules(auth, body);
  }

  @Put('me/preferences')
  @Authenticated({ permission: Permission.UserPreferenceUpdate })
  @Endpoint({
    summary: 'Update my preferences',
    description: 'Update the preferences of the current user.',
    history: new HistoryBuilder()
      .added('v1')
      .beta('v1')
      .stable('v2')
      .deprecated('v3', { replacementId: 'updateMyPreferences' }),
  })
  updateMyPreferences(
    @Auth() auth: AuthDto,
    @Body() body: UserPreferencesUpdateDto,
  ): Promise<UserPreferencesResponseDto> {
    return this.userService.updateMyPreferences(auth, body);
  }

  @Patch('me/preferences')
  @ApiExcludeEndpoint()
  @Authenticated({ permission: Permission.UserPreferenceUpdate })
  updateMyPreferencesV3(
    @Auth() auth: AuthDto,
    @Body() body: UserPreferencesUpdateDto,
  ): Promise<UserPreferencesResponseDto> {
    return this.userService.updateMyPreferences(auth, body);
  }

  @Get('me/upload-skips')
  @Authenticated({ permission: Permission.UserPreferenceRead })
  @Endpoint({
    summary: 'List what I deleted that is not uploaded again',
    description:
      'While "do not upload what I deleted again" is on (preferences backup.skipDeleted), the photos and videos you permanently deleted since then, by checksum, latest first. A phone or app that uploads one of them is refused with 409 deleted_by_owner. Items deleted while Locked are listed only for an unlocked session. With includeTrashed, what you put in the Trash since then is listed too, so it can be brought back.',
    history: new HistoryBuilder().added('v3.5.0').alpha('v3.5.0'),
  })
  getUploadSkips(@Auth() auth: AuthDto, @Query() query: UploadSkipListDto): Promise<UploadSkipListResponseDto> {
    return this.userService.getUploadSkips(auth, query);
  }

  @Post('me/upload-skips/allow')
  @Authenticated({ permission: Permission.UserPreferenceUpdate })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Allow items I deleted to be uploaded again',
    description:
      'Takes items off the list by checksum, so the next upload of each is accepted and it appears in the library as usual. Deleting it again later puts it back on the list. Checksums that are not on the list are ignored.',
    history: new HistoryBuilder().added('v3.5.0').alpha('v3.5.0'),
  })
  allowUploadSkips(@Auth() auth: AuthDto, @Body() body: UploadSkipAllowDto): Promise<UploadSkipAllowResponseDto> {
    return this.userService.allowUploadSkips(auth, body);
  }

  // ---------------------------------------------------------------------------
  // Supporter Key & User Onboarding
  // ---------------------------------------------------------------------------

  @Get('me/license')
  @Authenticated({ permission: Permission.UserLicenseRead })
  @Endpoint({
    summary: 'Get your supporter key',
    description:
      'Your own Frameleaf supporter key (FL-I…), as its last four symbols and activation date. The key itself is never returned.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getUserLicense(@Auth() auth: AuthDto): Promise<LicenseResponseDto> {
    return this.licenseService.getUserSupporter(auth);
  }

  @Put('me/license')
  @Authenticated({ permission: Permission.UserLicenseUpdate })
  @RateLimited(RATE_LIMITS.licenseActivation)
  @Endpoint({
    summary: 'Activate your supporter key',
    description:
      'Activate a personal Frameleaf supporter key (FL-IXXX-XXXX-XXXX) for your account with Frameleaf Cloud. The key travels only in this request body.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  setUserLicense(@Auth() auth: AuthDto, @Body() body: LicenseActivateDto): Promise<LicenseResponseDto> {
    return this.licenseService.activateUserSupporter(auth, body);
  }

  @Delete('me/license')
  @Authenticated({ permission: Permission.UserLicenseDelete })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Remove your supporter key',
    description: 'Remove your supporter key from this server. The key stays yours to activate again.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  async deleteUserLicense(@Auth() auth: AuthDto): Promise<void> {
    await this.licenseService.removeUserSupporter(auth);
  }

  @Get('me/onboarding')
  @Authenticated({ permission: Permission.UserOnboardingRead })
  @Endpoint({
    summary: 'Retrieve user onboarding',
    description: 'Retrieve the onboarding status of the current user.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getUserOnboarding(@Auth() auth: AuthDto): Promise<OnboardingResponseDto> {
    return this.userService.getOnboarding(auth);
  }

  @Put('me/onboarding')
  @Authenticated({ permission: Permission.UserOnboardingUpdate })
  @Endpoint({
    summary: 'Update user onboarding',
    description: 'Update the onboarding status of the current user.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  setUserOnboarding(@Auth() auth: AuthDto, @Body() body: OnboardingDto): Promise<OnboardingResponseDto> {
    return this.userService.setOnboarding(auth, body);
  }

  @Delete('me/onboarding')
  @Authenticated({ permission: Permission.UserOnboardingDelete })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Delete user onboarding',
    description: 'Delete the onboarding status of the current user.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  async deleteUserOnboarding(@Auth() auth: AuthDto): Promise<void> {
    await this.userService.deleteOnboarding(auth);
  }

  // ---------------------------------------------------------------------------
  // Profile Image Management & User Lookup by ID
  // ---------------------------------------------------------------------------

  @Post('profile-image')
  @Authenticated({ permission: Permission.UserProfileImageUpdate })
  @UseInterceptors(FileUploadInterceptor)
  @ApiConsumes('multipart/form-data')
  @ApiBody({ description: 'A new avatar for the user', type: CreateProfileImageDto })
  @Endpoint({
    summary: 'Create user profile image',
    description: 'Upload and set a new profile image for the current user.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  createProfileImage(
    @Auth() auth: AuthDto,
    @UploadedFile() file: Express.Multer.File,
    @Body() body: CreateProfileImageDto,
  ): Promise<CreateProfileImageResponseDto> {
    takeUploadedFiles(file);
    return this.userService.createProfileImage(auth, file, body);
  }

  @Delete('profile-image')
  @Authenticated({ permission: Permission.UserProfileImageDelete })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Delete user profile image',
    description: 'Delete the profile image of the current user.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  deleteProfileImage(@Auth() auth: AuthDto): Promise<void> {
    return this.userService.deleteProfileImage(auth);
  }

  @Get(':id')
  @Authenticated({ permission: Permission.UserRead })
  @Endpoint({
    summary: 'Retrieve a user',
    description: 'Retrieve a specific user by their ID.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getUser(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<UserResponseDto> {
    return this.userService.get(auth, params.id);
  }

  @Get(':id/child-preferences')
  @Authenticated({ permission: Permission.UserPreferenceRead })
  @Endpoint({
    summary: "Get a child's preferences",
    description:
      "Retrieve a child account's preferences for one of their guardians. Refused (403) for anyone who is not one of the child's guardians.",
    history: new HistoryBuilder().added('v3.5.0'),
  })
  getChildPreferences(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<UserPreferencesResponseDto> {
    return this.userService.getChildPreferences(auth, params.id);
  }

  @Put(':id/child-preferences')
  @Authenticated({ permission: Permission.UserPreferenceUpdate })
  @Endpoint({
    summary: "Update a child's preferences",
    description:
      "Update a child account's preferences as one of their guardians. Refused (403) for anyone who is not one of the child's guardians.",
    history: new HistoryBuilder().added('v3.5.0'),
  })
  updateChildPreferences(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() body: UserPreferencesUpdateDto,
  ): Promise<UserPreferencesResponseDto> {
    return this.userService.updateChildPreferences(auth, params.id, body);
  }

  @Put(':id/child-password')
  @Authenticated({ permission: Permission.UserUpdate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: "Set a child's password",
    description:
      "A guardian sets the password of their child's account (FL-814). The child is signed out everywhere. Refused (403) for anyone who is not one of the child's guardians.",
    history: new HistoryBuilder().added('v3.2.0'),
  })
  setChildPassword(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() body: UserChildPasswordDto,
  ): Promise<void> {
    return this.userService.setChildPassword(auth, params.id, body);
  }

  @Get(':id/profile-image')
  @FileResponse('image/jpeg', 'image/webp', 'image/*')
  @Authenticated({ permission: Permission.UserProfileImageRead })
  @Endpoint({
    summary: 'Retrieve user profile image',
    description: 'Retrieve the profile image file for a user.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  async getProfileImage(
    @Res() res: Response,
    @Next() next: NextFunction,
    @Param() params: UUIDParamDto,
  ): Promise<void> {
    await sendFile(res, next, () => this.userService.getProfileImage(params.id), this.logger);
  }
}
