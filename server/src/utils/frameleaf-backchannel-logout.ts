import { BadRequestException } from '@nestjs/common';
import { EventRepository } from 'src/repositories/event.repository.js';
import { FrameleafAccountRepository } from 'src/repositories/frameleaf-account.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { OAuthRepository } from 'src/repositories/oauth.repository.js';
import { SessionRepository } from 'src/repositories/session.repository.js';
import { CloudGatewayDeps } from 'src/utils/frameleaf-cloud-gateway.js';
import {
  FRAMELEAF_EXCHANGE_CLOCK_TOLERANCE_SECONDS,
  FRAMELEAF_EXCHANGE_TOKEN_MAX_AGE_SECONDS,
  frameleafOAuthConfig,
  logoutTokenAudiences,
} from 'src/utils/frameleaf-sign-in.js';
import { VERIFICATION_TRANSACTION_SECONDS } from 'src/utils/verification-required.js';

export type FrameleafLogoutDeps = CloudGatewayDeps & {
  oauthRepository: OAuthRepository;
  frameleafAccountRepository: FrameleafAccountRepository;
  sessionRepository: SessionRepository;
  eventRepository: EventRepository;
  logger: LoggingRepository;
};

/**
 * A Frameleaf Cloud back-channel logout token, posted to `/api/oauth/backchannel-logout` (AuthService) or carried by
 * a check-in for a server the cloud cannot reach (FrameleafCloudService). Returns whether the token was Frameleaf's
 * (and was handled). Only repositories every service holds, so neither caller builds the other by hand.
 */
export const frameleafBackchannelLogout = async (deps: FrameleafLogoutDeps, logoutToken: string): Promise<boolean> => {
  const config = await frameleafOAuthConfig(deps);
  if (!config || !logoutTokenAudiences(logoutToken).includes(config.clientId)) {
    return false;
  }

  let claims;
  try {
    claims = await deps.oauthRepository.validateLogoutToken(config, logoutToken);
  } catch (error: Error | any) {
    deps.logger.error(`Error in Frameleaf back-channel logout: ${error.message}`);
    throw new BadRequestException('Error backchannel logout: token validation failed');
  }
  if (!claims?.sub && !claims?.sid) {
    throw new BadRequestException('Invalid logout token: it must contain either a sub or a sid claim');
  }
  // OIDC Back-Channel Logout 1.0 §2.4: a token with a `sid` ends that Frameleaf session only; `sub` alone
  // ends all of the account's. Frameleaf Cloud names the account in every token, so matching on both
  // ended every device's sessions whenever one app sign-in ended (a new device was signed out as it loaded).
  const ended = claims.sid ? { sid: claims.sid } : { sub: claims.sub };

  // FL-230: an exchange token minted before this logout is refused for as long as it could be
  // accepted. Recorded first: an exchange that tags its session after the lookup below sees this
  // record and ends that session. When it cannot be recorded the sessions still end, and the logout
  // then fails so Frameleaf Cloud delivers it again.
  // unified sign-in: also for as long as a pending step-up (`verification_required`) can still be completed
  const seconds =
    Math.max(FRAMELEAF_EXCHANGE_TOKEN_MAX_AGE_SECONDS, VERIFICATION_TRANSACTION_SECONDS) +
    2 * FRAMELEAF_EXCHANGE_CLOCK_TOLERANCE_SECONDS;
  let revocationError: unknown;
  try {
    await deps.frameleafAccountRepository.revokeSignIns(ended, new Date(Date.now() + seconds * 1000));
  } catch (error) {
    deps.logger.error(`Could not record a Frameleaf back-channel logout for token exchange: ${error}`);
    revocationError = error;
  }

  const tagged = await deps.frameleafAccountRepository.findSessions(ended);
  for (const { sessionId } of tagged) {
    await deps.sessionRepository.delete(sessionId);
    await deps.eventRepository.emit('SessionDelete', { sessionId });
  }
  await deps.frameleafAccountRepository.deleteSessions(tagged.map(({ sessionId }) => sessionId));
  if (revocationError) {
    throw revocationError;
  }
  return true;
};
