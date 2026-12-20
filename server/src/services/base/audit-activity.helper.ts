import type { Insertable } from 'kysely';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { AccountEventInsert, AccountEventRepository } from 'src/repositories/account-event.repository.js';
import type { AdminAuditRepository } from 'src/repositories/admin-audit.repository.js';
import type { CryptoRepository } from 'src/repositories/crypto.repository.js';
import type { LoggingRepository } from 'src/repositories/logging.repository.js';
import type { SessionRepository } from 'src/repositories/session.repository.js';
import type { SharedLinkRepository } from 'src/repositories/shared-link.repository.js';
import type { AdminAuditEventTable } from 'src/schema/tables/admin-audit-event.table.js';
import { type SharedLinkVisitor, sharedLinkVisits } from 'src/utils/shared-link-activity.js';

export interface AuditActivityDeps {
  adminAuditRepository: AdminAuditRepository;
  accountEventRepository: AccountEventRepository;
  sessionRepository: SessionRepository;
  cryptoRepository: CryptoRepository;
  sharedLinkRepository: SharedLinkRepository;
  logger: LoggingRepository;
}

/** Best-effort append to the administrator audit trail; logging failures never abort the caller. */
export async function writeAdminAuditEvents(
  deps: Pick<AuditActivityDeps, 'adminAuditRepository' | 'logger'>,
  events: Insertable<AdminAuditEventTable>[],
): Promise<void> {
  if (events.length === 0) {
    return;
  }

  try {
    await deps.adminAuditRepository.create(events);
  } catch (error) {
    const actions = events.map(({ action }) => action).join(', ');
    deps.logger.error(`Unable to record administrator activity (${actions}): ${error}`);
  }
}

/** Best-effort append to an account's activity log; logging failures never abort the caller. */
export async function writeAccountActivityEvent(
  deps: Pick<AuditActivityDeps, 'accountEventRepository' | 'logger'>,
  event: AccountEventInsert,
): Promise<void> {
  try {
    await deps.accountEventRepository.create(event);
  } catch (error) {
    deps.logger.error(`Unable to record account activity (${event.action}): ${error}`);
  }
}

/** Deduplicates and records views or downloads for a shared link while excluding the link's owner. */
export async function trackSharedLinkActivity(
  deps: Pick<AuditActivityDeps, 'sessionRepository' | 'cryptoRepository' | 'sharedLinkRepository' | 'logger'>,
  auth: AuthDto,
  kind: 'view' | 'download',
  visitor: SharedLinkVisitor = {},
): Promise<void> {
  const link = auth.sharedLink;
  if (!link) {
    return;
  }

  try {
    if (visitor.sessionToken) {
      const tokenHash = deps.cryptoRepository.hashSha256(visitor.sessionToken);
      const session = await deps.sessionRepository.getByToken(tokenHash);
      if (session?.user?.id === link.userId) {
        return;
      }
    }

    if (kind === 'download') {
      if (!visitor.address || sharedLinkVisits.isNewVisit(`download:${link.id}`, visitor.address)) {
        await deps.sharedLinkRepository.recordDownload(link.id);
      }
    } else if (sharedLinkVisits.isNewVisit(link.id, visitor.address ?? '')) {
      await deps.sharedLinkRepository.recordView(link.id);
    }
  } catch (error) {
    deps.logger.warn(`Unable to count a shared link ${kind}: ${error}`);
  }
}
