import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Put, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import { DesktopSessionDto, DesktopSessionRequestDto } from 'src/dtos/desktop-worker.dto.js';
import {
  DesktopAffinityConfigDto,
  DesktopAffinityUpdateDto,
  DesktopCapabilitiesDto,
  DesktopCategorySwitchesDto,
  DesktopDeviceDto,
  DesktopEnrollmentDto,
  DesktopHouseholdDto,
  DesktopMemberApprovalDto,
  DesktopTranscodeSettingsDto,
} from 'src/dtos/desktop.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { DesktopAssistancePolicyService } from 'src/services/desktop-assistance-policy.service.js';
import { DesktopDeviceService } from 'src/services/desktop-device.service.js';
import { DesktopWorkerAuthService } from 'src/services/desktop-worker-auth.service.js';
import { UUIDParamDto } from 'src/validation.js';

const history = () => new HistoryBuilder().added('v3.2.0').alpha('v3.2.0');
@ApiTags(ApiTag.Server)
@Controller('desktop')
export class DesktopDeviceController {
  constructor(
    private service: DesktopDeviceService,
    private workerAuth: DesktopWorkerAuthService,
    private policy: DesktopAssistancePolicyService,
  ) {}

  @Get('accounts/:id/approval')
  @Authenticated({ permission: Permission.AdminUserRead, admin: true })
  @Endpoint({ summary: 'Read desktop processing approval for a member account', history: history() })
  readDesktopMemberApproval(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<DesktopMemberApprovalDto> {
    return this.policy.readMemberApproval(auth, id);
  }

  @Put('accounts/:id/approval')
  @Authenticated({ permission: Permission.AdminUserUpdate, admin: true })
  @Endpoint({ summary: 'Approve or remove desktop processing for a member account', history: history() })
  setDesktopMemberApproval(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: DesktopMemberApprovalDto,
  ): Promise<DesktopMemberApprovalDto> {
    return this.policy.setMemberApproval(auth, id, dto.enabled);
  }

  @Put('devices/:id/household')
  @Authenticated({ permission: Permission.AdminUserUpdate, admin: true })
  @Endpoint({
    summary: "Let a computer work on everyone's photos at home, or only on its own account's",
    history: history(),
  })
  setDesktopHousehold(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: DesktopHouseholdDto,
  ): Promise<DesktopHouseholdDto> {
    return this.policy.setHousehold(auth, id, dto.enabled);
  }

  @Put('devices/:id/transcode')
  @Authenticated({ permission: Permission.AdminUserUpdate, admin: true })
  @Endpoint({
    summary: "Turn playback copies of videos on or off for a computer, and whether it takes other people's videos",
    history: history(),
  })
  setDesktopTranscode(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: DesktopTranscodeSettingsDto,
  ): Promise<DesktopTranscodeSettingsDto> {
    return this.policy.setTranscode(auth, id, dto);
  }

  @Delete('helpers/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Authenticated({ permission: Permission.AdminUserUpdate, admin: true, sessionOnly: true })
  @Endpoint({
    summary: 'Remove a linked Frameleaf Desktop helper computer',
    history: history(),
  })
  removeDesktopHelper(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<void> {
    return this.policy.removeHelper(auth, id);
  }

  @Get('devices/:id/categories')
  @Authenticated({ permission: false })
  @Endpoint({ summary: 'Read enabled AI workload category switches for a desktop device', history: history() })
  getDesktopCategorySwitches(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
  ): Promise<DesktopCategorySwitchesDto> {
    return this.service.getCategorySwitches(auth, id);
  }

  @Put('devices/:id/categories')
  @Authenticated({ permission: false })
  @Endpoint({ summary: 'Update enabled AI workload category switches for a desktop device', history: history() })
  setDesktopCategorySwitches(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: DesktopCategorySwitchesDto,
  ): Promise<DesktopCategorySwitchesDto> {
    return this.service.setCategorySwitches(auth, id, dto);
  }

  @Get('affinity')
  @Authenticated({ permission: false })
  @Endpoint({ summary: 'Read desktop workload affinity and asleep caption policies', history: history() })
  getDesktopAffinity(@Auth() auth: AuthDto): Promise<DesktopAffinityConfigDto> {
    return this.service.getAffinity(auth);
  }

  @Put('affinity')
  @Authenticated({ permission: Permission.AdminUserUpdate, admin: true })
  @Endpoint({ summary: 'Update desktop workload affinity and asleep caption policies', history: history() })
  setDesktopAffinity(@Auth() auth: AuthDto, @Body() dto: DesktopAffinityUpdateDto): Promise<DesktopAffinityConfigDto> {
    return this.service.setAffinity(auth, dto);
  }

  @Get('capabilities')
  @Authenticated({ permission: false })
  @Endpoint({ summary: 'Get desktop capabilities', history: history() })
  getDesktopCapabilities(@Auth() auth: AuthDto): Promise<DesktopCapabilitiesDto> {
    return this.service.capabilities(auth);
  }

  @Get('devices')
  @Authenticated({ permission: false })
  @Endpoint({ summary: 'List this account’s desktop devices', history: history() })
  getDesktopDevices(@Auth() auth: AuthDto): Promise<DesktopDeviceDto[]> {
    return this.service.list(auth);
  }

  @Post('devices/enroll')
  @Authenticated({ permission: false })
  @Endpoint({ summary: 'Enroll or resume this desktop identity', history: history() })
  enrollDesktopDevice(@Auth() auth: AuthDto, @Body() dto: DesktopEnrollmentDto): Promise<DesktopDeviceDto> {
    return this.service.enroll(auth, dto);
  }

  @Post('devices/session')
  @Authenticated({ permission: false })
  @Endpoint({ summary: 'Issue an installation-bound library worker credential', history: history() })
  issueDesktopWorkerSession(
    @Auth() auth: AuthDto,
    @Body() dto: DesktopSessionRequestDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<DesktopSessionDto> {
    response.setHeader('Cache-Control', 'no-store');
    return this.workerAuth.issue(auth, dto);
  }

  @Delete('devices/:id/session')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Authenticated({ permission: false })
  @Endpoint({ summary: 'End this desktop association while retaining its installation identity', history: history() })
  endDesktopSession(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<void> {
    return this.service.endSession(auth, id);
  }

  @Delete('devices/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Authenticated({ permission: false })
  @Endpoint({ summary: 'Revoke this account’s desktop device', history: history() })
  revokeDesktopDevice(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<void> {
    return this.service.revoke(auth, id);
  }
}
