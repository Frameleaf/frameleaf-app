import { Injectable } from '@nestjs/common';
import type { AuthDto, OAuthCheckDto, OAuthCheckResponseDto } from 'src/dtos/auth.dto.js';
import { BaseService } from 'src/services/base.service.js';

const formatFailureMessage = (error: unknown): string => {
  const root = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  return root instanceof Error ? root.message : String(root);
};

@Injectable()
export class AuthAdminService extends BaseService {
  async unlinkAll(_auth: AuthDto): Promise<void> {
    await this.userRepository.updateAll({ oauthId: null });
  }

  /**
   * Probes the OAuth discovery endpoint using the submitted provider fields, falling back to
   * persisted credentials when omitted.
   */
  async checkOAuthProvider(dto: OAuthCheckDto): Promise<OAuthCheckResponseDto> {
    const { oauth: savedConfig } = await this.getConfig({ withCache: false });
    const candidateConfig = {
      ...savedConfig,
      issuerUrl: dto.issuerUrl,
      clientId: dto.clientId,
      clientSecret: dto.clientSecret || savedConfig.clientSecret,
      allowInsecureRequests: dto.allowInsecureRequests ?? savedConfig.allowInsecureRequests,
    };

    try {
      const discovery = await this.oauthRepository.check(candidateConfig);
      return { ok: true, issuer: discovery.issuer, error: null };
    } catch (error) {
      return { ok: false, issuer: null, error: formatFailureMessage(error) };
    }
  }
}
