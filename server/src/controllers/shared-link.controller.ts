import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Next,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { NextFunction, Request, Response } from 'express';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { LoginDetails } from 'src/services/auth.service.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import { AssetIdsResponseDto } from 'src/dtos/asset-ids.response.dto.js';
import { AssetIdsDto } from 'src/dtos/asset.dto.js';
import {
  SharedLinkCreateDto,
  SharedLinkDirectImageDto,
  SharedLinkEditDto,
  SharedLinkLoginDto,
  SharedLinkPageDto,
  SharedLinkPageResponseDto,
  SharedLinkResponseDto,
  SharedLinkSearchDto,
  SharedLinkUploadResponseDto,
} from 'src/dtos/shared-link.dto.js';
import { ApiTag, AuthCookie, Permission } from 'src/enum.js';
import { Auth, Authenticated, FileResponse, GetLoginDetails } from 'src/middleware/auth.guard.js';
import { requestVia } from 'src/middleware/frameleaf-via.middleware.js';
import { RATE_LIMITS, RateLimited } from 'src/middleware/rate-limit.guard.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { type DirectImageAddress, SharedLinkService } from 'src/services/shared-link.service.js';
import { sendFile } from 'src/utils/file.js';
import { acceptsJxl } from 'src/utils/jxl-variant.js';
import { respondWithCookie } from 'src/utils/response.js';
import { sessionTokenOf } from 'src/utils/shared-link-activity.js';
import { UUIDParamDto } from 'src/validation.js';

// Cache embedded direct images for at most one hour so revoked or restricted links expire promptly.
const DIRECT_IMAGE_CACHE_HEADER = 'public, max-age=3600';

const extractSharedLinkTokens = (cookies: Record<string, string> | undefined): string[] => {
  const raw = cookies?.[AuthCookie.SharedLinkToken];
  return raw ? raw.split(',') : [];
};

const appendSharedLinkToken = (cookies: Record<string, string> | undefined, token: string): string => {
  const existingTokens = extractSharedLinkTokens(cookies);
  if (!existingTokens.includes(token)) {
    existingTokens.push(token);
  }
  return existingTokens.join(',');
};

@ApiTags(ApiTag.SharedLinks)
@Controller('shared-links')
export class SharedLinkController {
  constructor(
    private readonly sharedLinkService: SharedLinkService,
    private readonly logger: LoggingRepository,
  ) {}

  // ---------------------------------------------------------------------------
  // Collection, Pagination & Public Access (declared ahead of `:id` routes)
  // ---------------------------------------------------------------------------

  @Get()
  @Authenticated({ permission: Permission.SharedLinkRead })
  @Endpoint({
    summary: 'Retrieve all shared links',
    description: 'Retrieve a list of all shared links.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getAllSharedLinks(@Auth() auth: AuthDto, @Query() query: SharedLinkSearchDto): Promise<SharedLinkResponseDto[]> {
    return this.sharedLinkService.getAll(auth, query);
  }

  @Get('page')
  @Authenticated({ permission: Permission.SharedLinkRead })
  @Endpoint({
    summary: 'Retrieve shared links a page at a time',
    description:
      'Your shared links, newest first, a page at a time, with how many album links and links to chosen items you have in all.',
    history: new HistoryBuilder().added('v3.5.0').alpha('v3.5.0'),
  })
  getSharedLinkPage(@Auth() auth: AuthDto, @Query() query: SharedLinkPageDto): Promise<SharedLinkPageResponseDto> {
    return this.sharedLinkService.getPage(auth, query);
  }

  @Post('login')
  @Authenticated({ sharedLink: true, sharedLinkPassword: false, uploadOnlyLink: true })
  @RateLimited(RATE_LIMITS.sharedLinkLogin)
  @Endpoint({
    summary: 'Shared link login',
    description: 'Login to a password protected shared link',
    history: new HistoryBuilder().added('v2.6.0').beta('v2.6.0'),
  })
  async sharedLinkLogin(
    @Auth() auth: AuthDto,
    @Body() body: SharedLinkLoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @GetLoginDetails() loginDetails: LoginDetails,
  ): Promise<SharedLinkResponseDto> {
    const { sharedLink, token } = await this.sharedLinkService.login(auth, body, loginDetails, sessionTokenOf(req));

    return respondWithCookie(res, sharedLink, {
      isSecure: loginDetails.isSecure,
      values: [{ key: AuthCookie.SharedLinkToken, value: appendSharedLinkToken(req.cookies, token) }],
    });
  }

  @Get('me')
  @Authenticated({ sharedLink: true, sharedLinkPassword: false, uploadOnlyLink: true })
  @Endpoint({
    summary: 'Retrieve current shared link',
    description: 'Retrieve the current shared link associated with authentication method.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getMySharedLink(
    @Auth() auth: AuthDto,
    @Req() req: Request,
    @GetLoginDetails() loginDetails: LoginDetails,
  ): Promise<SharedLinkResponseDto> {
    // Pass client address and session token for transient visit deduplication without storing IPs.
    return this.sharedLinkService.getMine(auth, extractSharedLinkTokens(req.cookies), {
      address: loginDetails.securityClientIp || loginDetails.clientIp,
      sessionToken: sessionTokenOf(req),
    });
  }

  // ---------------------------------------------------------------------------
  // Direct Image Embeds (declared ahead of `:id` routes)
  // ---------------------------------------------------------------------------

  @Get('direct/s/:slug.jpg')
  @Authenticated({ public: true })
  @FileResponse('image/jpeg', 'image/webp', 'image/jxl')
  @Endpoint({
    summary: 'View the image of a single-photo shared link, by its slug',
    description:
      'Serve the photo of a shared link to exactly one photo as an image file, for embedding in other sites. Only for links with no password, downloads allowed and no expiry passed; any other link answers 404. The location is always removed.',
    history: new HistoryBuilder().added('v3.4.0').beta('v3.4.0'),
  })
  getSharedLinkDirectImageBySlug(
    @Param('slug') slug: string,
    @Query() query: SharedLinkDirectImageDto,
    @Req() req: Request,
    @Res() res: Response,
    @Next() next: NextFunction,
  ): Promise<void> {
    return this.streamDirectImage({ slug }, query, req, res, next);
  }

  @Get('direct/key/:key.jpg')
  @Authenticated({ public: true })
  @FileResponse('image/jpeg', 'image/webp', 'image/jxl')
  @Endpoint({
    summary: 'View the image of a single-photo shared link, by its key',
    description:
      'Serve the photo of a shared link to exactly one photo as an image file, for embedding in other sites. Only for links with no password, downloads allowed and no expiry passed; any other link answers 404. The location is always removed.',
    history: new HistoryBuilder().added('v3.4.0').beta('v3.4.0'),
  })
  getSharedLinkDirectImageByKey(
    @Param('key') key: string,
    @Query() query: SharedLinkDirectImageDto,
    @Req() req: Request,
    @Res() res: Response,
    @Next() next: NextFunction,
  ): Promise<void> {
    return this.streamDirectImage({ key }, query, req, res, next);
  }

  // ---------------------------------------------------------------------------
  // Individual Shared Link CRUD & Asset Membership
  // ---------------------------------------------------------------------------

  @Get(':id')
  @Authenticated({ permission: Permission.SharedLinkRead })
  @Endpoint({
    summary: 'Retrieve a shared link',
    description: 'Retrieve a specific shared link by its ID.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getSharedLinkById(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<SharedLinkResponseDto> {
    return this.sharedLinkService.get(auth, params.id);
  }

  @Get(':id/uploads')
  @Authenticated({ permission: Permission.SharedLinkRead })
  @Endpoint({
    summary: 'List what visitors added through a shared link',
    description:
      "FL-887: the items visitors added through the owner's link, newest first, with the name each visitor gave. Items in the Trash or in the Locked folder are left out.",
    history: new HistoryBuilder().added('v3'),
  })
  getSharedLinkUploads(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<SharedLinkUploadResponseDto[]> {
    return this.sharedLinkService.getUploads(auth, params.id);
  }

  @Post()
  @Authenticated({ permission: Permission.SharedLinkCreate })
  @Endpoint({
    summary: 'Create a shared link',
    description: 'Create a new shared link.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  createSharedLink(@Auth() auth: AuthDto, @Body() body: SharedLinkCreateDto) {
    return this.sharedLinkService.create(auth, body);
  }

  @Patch(':id')
  @Authenticated({ permission: Permission.SharedLinkUpdate })
  @Endpoint({
    summary: 'Update a shared link',
    description: 'Update an existing shared link by its ID.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  updateSharedLink(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() body: SharedLinkEditDto,
  ): Promise<SharedLinkResponseDto> {
    return this.sharedLinkService.update(auth, params.id, body);
  }

  @Delete(':id')
  @Authenticated({ permission: Permission.SharedLinkDelete })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Delete a shared link',
    description: 'Delete a specific shared link by its ID.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  removeSharedLink(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<void> {
    return this.sharedLinkService.remove(auth, params.id);
  }

  @Put(':id/assets')
  @Authenticated({ permission: Permission.SharedLinkUpdate })
  @Endpoint({
    summary: 'Add assets to a shared link',
    description:
      'Add assets to a specific shared link by its ID. This endpoint is only relevant for shared link of type individual.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  addSharedLinkAssets(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() body: AssetIdsDto,
  ): Promise<AssetIdsResponseDto[]> {
    return this.sharedLinkService.addAssets(auth, params.id, body);
  }

  @Delete(':id/assets')
  @Authenticated({ permission: Permission.SharedLinkUpdate })
  @Endpoint({
    summary: 'Remove assets from a shared link',
    description:
      'Remove assets from a specific shared link by its ID. This endpoint is only relevant for shared link of type individual.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  removeSharedLinkAssets(
    @Auth() auth: AuthDto,
    @Param() params: UUIDParamDto,
    @Body() body: AssetIdsDto,
  ): Promise<AssetIdsResponseDto[]> {
    return this.sharedLinkService.removeAssets(auth, params.id, body);
  }

  private async streamDirectImage(
    address: DirectImageAddress,
    query: SharedLinkDirectImageDto,
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    await sendFile(
      res,
      next,
      async () => {
        const mediaFile = await this.sharedLinkService.getDirectImage(address, query, requestVia(req), {
          acceptsJxl: acceptsJxl(req.headers.accept),
        });
        res.header('Cache-Control', DIRECT_IMAGE_CACHE_HEADER);
        res.header('Cross-Origin-Resource-Policy', 'cross-origin');
        return mediaFile;
      },
      this.logger,
    );
  }
}
