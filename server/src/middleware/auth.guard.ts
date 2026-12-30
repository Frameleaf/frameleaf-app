import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  applyDecorators,
  createParamDecorator,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiBearerAuth, ApiCookieAuth, ApiExtension, ApiOkResponse, ApiQuery, ApiSecurity } from '@nestjs/swagger';
import { Request } from 'express';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { ApiCustomExtension, MetadataKey, Permission, RequestQuery } from 'src/enum.js';
import { type FrameleafRequest, requestSecurityAddress, requestVia } from 'src/middleware/frameleaf-via.middleware.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { AuthService, LoginDetails } from 'src/services/auth.service.js';
import { CONNECT_PATH } from 'src/utils/connect-policy.js';
import { isRemoteVia } from 'src/utils/frameleaf-sign-in.js';
import { oauthIssuer } from 'src/utils/oauth-issuer.js';
import { getUserAgentDetails } from 'src/utils/request.js';

type AdminRoute = { admin?: true };

type SharedLinkRoute = {
  sharedLink: true;
  sharedLinkPassword?: false;
  uploadOnlyLink?: true;
};

type AuthorizedRoute = {
  connect?: true;
  permission?: Permission | false;
  public?: never;
  setup?: never;
  refreshElevation?: boolean;
  sessionOnly?: true;
} & (AdminRoute | SharedLinkRoute);

type PublicRoute = {
  public: true;
  setup?: true;
  permission?: never;
  admin?: never;
  sharedLink?: never;
};

export type AuthenticatedOptions = AuthorizedRoute | PublicRoute;

export interface AuthRequest extends Request {
  user?: AuthDto;
}

export interface AuthenticatedRequest extends Request {
  user: AuthDto;
}

type ReflectorTarget = Parameters<Reflector['get']>[1];

const PASSWORD_CHANGE_EXEMPT_KEY = 'password_change_exempt';
const MAX_CAPABILITIES = 16;

export const getAuthenticatedOptions = (reflector: Reflector, target: ReflectorTarget) => {
  const raw = reflector.getAllAndOverride<AuthenticatedOptions | undefined>(MetadataKey.AuthRoute, [target]);
  if (!raw) {
    return raw;
  }
  return {
    sharedLink: false,
    sharedLinkPassword: true,
    admin: false,
    public: false,
    setup: false,
    ...raw,
  };
};

export const Authenticated = (options: AuthenticatedOptions = {}): MethodDecorator => {
  const decorators: MethodDecorator[] = [SetMetadata(MetadataKey.AuthRoute, options)];

  if (!options.public) {
    decorators.push(ApiBearerAuth(), ApiCookieAuth());
    if (!options.sessionOnly) {
      decorators.push(ApiSecurity(MetadataKey.ApiKeySecurity));
    }
  }

  if ((options as AdminRoute).admin) {
    decorators.push(ApiExtension(ApiCustomExtension.AdminOnly, true));
  }

  if (options.permission) {
    decorators.push(ApiExtension(ApiCustomExtension.Permission, options.permission));
  }

  if ((options as SharedLinkRoute).sharedLink) {
    decorators.push(
      ApiQuery({ name: RequestQuery.SharedLinkKey, type: String, required: false }),
      ApiQuery({ name: RequestQuery.SharedLinkSlug, type: String, required: false }),
    );
  }

  return applyDecorators(...decorators);
};

export const OriginalTransfer = (): MethodDecorator => SetMetadata(MetadataKey.OriginalTransfer, true);

export const HomeNetworkOnly = (): MethodDecorator & ClassDecorator => SetMetadata(MetadataKey.HomeNetworkOnly, true);

export const RemoteSignInExempt = (): MethodDecorator => SetMetadata(MetadataKey.RemoteSignInExempt, true);

export const PasswordChangeExempt = (): MethodDecorator => SetMetadata(PASSWORD_CHANGE_EXEMPT_KEY, true);

export const Auth = createParamDecorator((_data, context: ExecutionContext): AuthDto => {
  return context.switchToHttp().getRequest<AuthenticatedRequest>().user;
});

export const FileResponse = (...contentTypes: string[]) =>
  ApiOkResponse({
    content: Object.fromEntries(
      ['application/octet-stream', ...contentTypes].map((mediaType) => [
        mediaType,
        { schema: { type: 'string', format: 'binary' } },
      ]),
    ),
  });

const parseCapabilitiesHeader = (request: Request): string[] | undefined => {
  const raw = request.headers['x-frameleaf-capabilities'];
  const joined = Array.isArray(raw) ? raw.join(',') : raw;
  if (!joined) {
    return undefined;
  }
  return joined
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
    .slice(0, MAX_CAPABILITIES);
};

export const GetLoginDetails = createParamDecorator((_data, context: ExecutionContext): LoginDetails => {
  const request = context.switchToHttp().getRequest<Request>();
  const agentDetails = getUserAgentDetails(request.headers);

  return {
    clientIp: (request as FrameleafRequest).frameleafForwarded?.for ?? request.ip ?? '',
    securityClientIp: requestSecurityAddress(request) ?? '',
    isSecure: request.secure,
    ...agentDetails,
    via: requestVia(request),
    capabilities: parseCapabilitiesHeader(request),
  };
});

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private logger: LoggingRepository,
    private reflector: Reflector,
    private authService: AuthService,
  ) {
    this.logger.setContext(AuthGuard.name);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const handler = context.getHandler();
    const options = getAuthenticatedOptions(this.reflector, handler);
    if (!options) {
      throw new Error(`Route ${handler.name} does not declare @Authenticated()`);
    }

    const request = context.switchToHttp().getRequest<AuthRequest>();
    const via = requestVia(request);

    const isHomeOnly = this.reflector.getAllAndOverride<boolean | undefined>(MetadataKey.HomeNetworkOnly, [
      handler,
      context.getClass(),
    ]);
    if (isHomeOnly && isRemoteVia(via)) {
      this.logger.warn(`Refused a home-network route over remote access: ${handler.name}`);
      throw new ForbiddenException({
        message: 'This is only available on the home network',
        error: 'Forbidden',
        statusCode: 403,
        code: 'frameleaf_home_network_only',
      });
    }

    if (options.setup) {
      await this.authService.requireSetupAvailable();
    }

    const isOriginalTransfer = this.reflector.get<boolean | undefined>(MetadataKey.OriginalTransfer, handler) === true;
    if (options.public) {
      if (isOriginalTransfer) {
        await this.authService.requireOriginalTransfer(via, request.path);
      }
      return true;
    }

    const connectEnabled = (options as { connect?: true }).connect;
    request.user = await this.authService.authenticate({
      headers: request.headers,
      queryParams: request.query as Record<string, string>,
      metadata: {
        adminRoute: options.admin,
        sharedLinkRoute: options.sharedLink,
        sharedLinkPassword: options.sharedLinkPassword,
        sharedLinkUploadOnly: (options as { uploadOnlyLink?: true }).uploadOnlyLink === true,
        permission: options.permission,
        uri: request.path,
        method: request.method,
        ...(connectEnabled && {
          connect: true,
          connectResource: `${oauthIssuer(request)}${CONNECT_PATH}`,
        }),
        refreshElevation: (options as { refreshElevation?: boolean }).refreshElevation !== false,
        via,
        remoteSignInExempt: this.reflector.get<boolean | undefined>(MetadataKey.RemoteSignInExempt, handler) === true,
        passwordChangeExempt: this.reflector.get<boolean | undefined>(PASSWORD_CHANGE_EXEMPT_KEY, handler) === true,
        media: this.reflector.get<boolean | undefined>(MetadataKey.RemoteMediaCeiling, handler) === true,
      },
    });

    if (
      (options as { sessionOnly?: true }).sessionOnly &&
      (!request.user.session || request.user.apiKey || request.user.oauthApp || request.user.desktopOfflineGrant)
    ) {
      throw new ForbiddenException('This route requires an interactive session');
    }

    if (isOriginalTransfer) {
      await this.authService.requireOriginalTransfer(via, request.path);
    }

    return true;
  }
}
