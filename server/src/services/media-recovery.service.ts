import { Injectable, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, link, mkdir, open, stat, unlink } from 'node:fs/promises';
import { basename, dirname, extname, join, normalize } from 'node:path';
import { StorageCore } from 'src/cores/storage.core.js';
import { AssetStatus, AssetType, StorageFolder } from 'src/enum.js';
import { isLockContention } from 'src/queue/catalogue.js';
import { editAuthorityReviewReason } from 'src/repositories/icloud-edit-authority.repository.js';
import {
  MediaRecoveryRepository,
  RecoveryAuthority,
  RecoveryResult,
  RecoveryTarget,
} from 'src/repositories/media-recovery.repository.js';
import { ICloudScheduledStagingService } from 'src/services/icloud-scheduled-staging.service.js';
import {
  MediaIntegrityInput,
  MediaIntegrityResult,
  MediaIntegrityService,
  type PrecomputedMediaDigests,
  unchangedSince,
} from 'src/services/media-integrity.service.js';
import { executionDelay, executionSignal } from 'src/utils/execution-signal.js';

export type MediaRecoveryInput = RecoveryAuthority & {
  stagedPath: string;
  originalFileName: string;
  type: AssetType;
  sourceCreatedAt?: Date;
  sourceHidden?: boolean;
  stagedDigests?: PrecomputedMediaDigests;
  scheduledValidate?: (path: string) => Promise<MediaIntegrityResult>;
  scheduledVerified?: Extract<MediaIntegrityResult, { status: 'healthy' }>;
};

export class LocalEffectsPendingError extends Error {
  constructor() {
    super('local_effects_pending');
  }
}

@Injectable()
export class MediaRecoveryService {
  constructor(
    private repository: MediaRecoveryRepository,
    private integrity: MediaIntegrityService,
    @Optional() private scheduledStaging?: ICloudScheduledStagingService,
  ) {}

  /**
   * More transfers run at once (FL-1724) than the integrity service reads files, so a transfer waits its turn.
   * Owner 2026-12-05: work that is going fine is never ended by a time limit. The wait used to give up after a
   * minute and count a failed try against the photo, and one large video holds a turn for an hour.
   */
  private async validate(input: MediaIntegrityInput): Promise<MediaIntegrityResult> {
    for (;;) {
      const result = await this.integrity.validate(input);
      if (!(result.status === 'transient' && result.reason === 'validation_busy')) {
        return result;
      }
      // stops with the job: wakes as soon as any validation slot frees, or after 100 ms fallback
      if (typeof this.integrity.waitForSlot === 'function') {
        const signal = executionSignal();
        const wake = new AbortController();
        const combined = signal ? AbortSignal.any([signal, wake.signal]) : wake.signal;
        try {
          await Promise.race([this.integrity.waitForSlot(combined), executionDelay(100)]);
        } finally {
          wake.abort();
        }
      } else {
        await executionDelay(100);
      }
    }
  }

  private unchanged(path: string) {
    return unchangedSince(path);
  }

  async verifyMapped(input: RecoveryAuthority): Promise<RecoveryResult | undefined> {
    try {
      const resource = await this.repository.getResource(input);
      if (!resource) {
        return { outcome: 'retry', reason: 'lease_unavailable' };
      }
      if (!resource.assetId || !resource.sha1 || !resource.sha256) {
        return;
      }
      const reuse = await this.repository.identityReuseAuthority(input);
      if (reuse.required && !reuse.context) {
        // Backpressure on an existing mapping: never stage/relabel it or clear its immutable receipt.
        return { outcome: 'retry', reason: 'identity_adoption_unavailable' };
      }
      const candidates = await this.repository.findCandidates(
        input.ownerId,
        { sha1: resource.sha1, sha256: resource.sha256 },
        resource.assetId,
      );
      const candidate = candidates.find(({ id }) => id === resource.assetId);
      if (!candidate?.matchesContent || candidate.identityConflict) {
        return { outcome: 'needs-review', reason: 'mapped_asset_identity_changed' };
      }
      if (reuse.required && candidate.hidden) {
        return { outcome: 'retry', reason: 'identity_adoption_unavailable' };
      }
      if (candidate.hidden && !input.includeHidden) {
        return { outcome: 'needs-review', reason: 'hidden_match_requires_consent' };
      }
      if (candidate.deletedAt || candidate.status !== AssetStatus.Active) {
        return { outcome: 'preserve-trashed', assetId: candidate.id, reason: 'destination_not_active' };
      }
      // An external original is never reused (owner decision, FL-69): the transfer goes on to import the
      // item as a managed copy, so the server keeps it if the external drive goes away.
      if (candidate.isOffline || candidate.damaged || candidate.isExternal) {
        return;
      }
      const validate = () =>
        this.validate({
          path: candidate.originalPath,
          originalFileName: candidate.originalFileName,
          type: candidate.type,
          expected: { sha1: resource.sha1!, sha256: resource.sha256!, sizeInBytes: resource.expectedSize ?? undefined },
          deep: true,
        });
      const verified = await validate();
      // A file the server may not read right now (a permission, a mount) is not a file to fetch again and replace.
      if (['missing', 'corrupt'].includes(verified.status)) {
        return;
      }
      if (verified.status !== 'healthy') {
        return { outcome: verified.status === 'unsupported' ? 'needs-review' : 'retry', reason: verified.reason };
      }
      const committed = await this.repository.commitVerifiedReuse({
        ...input,
        weeklyReuse: reuse.context,
        candidate,
        verified,
        verifyFinal: validate,
        unchanged: this.unchanged(candidate.originalPath),
      });
      if (
        committed.assetId &&
        ['reused', 'imported', 'repaired-missing', 'repaired-corrupt'].includes(committed.outcome) &&
        resource.auditRequestId === null &&
        ['edited-image', 'edited-video'].includes(resource.role)
      ) {
        try {
          await this.repository.enqueueLocalEffects();
        } catch {
          throw new LocalEffectsPendingError();
        }
      }
      return committed;
    } catch (error) {
      // A lost database lock says nothing about the file: the caller decides, and must not count it as a try.
      if (error instanceof LocalEffectsPendingError || isLockContention(error)) throw error;
      const reason = editAuthorityReviewReason(error);
      return reason ? { outcome: 'needs-review', reason } : { outcome: 'retry', reason: 'reuse_not_committed' };
    }
  }

  async reconcile(input: MediaRecoveryInput): Promise<RecoveryResult> {
    if (
      input.audit?.purpose === 'scheduled-weekly' &&
      (!input.scheduled || !input.scheduledValidate || !input.scheduledVerified)
    ) {
      return { outcome: 'retry', reason: 'scheduled_worker_evidence_required' };
    }
    if (input.sourceHidden && !input.includeHidden) {
      return { outcome: 'needs-review', reason: 'source_hidden_requires_consent' };
    }
    try {
      const step = async <T>(work: () => Promise<T>) => {
        const value = await work();
        if (input.audit?.purpose === 'scheduled-weekly' && !(await this.repository.getResource(input))) {
          throw new Error('scheduled_audit_authority_changed');
        }
        return value;
      };
      const resource = await this.repository.getResource(input);
      if (!resource) {
        return { outcome: 'retry', reason: 'lease_unavailable' };
      }
      if (!resource.stagingPath || normalize(resource.stagingPath) !== normalize(input.stagedPath)) {
        return { outcome: 'failed', reason: 'staging_path_mismatch' };
      }
      const staged =
        input.scheduledVerified ??
        (await this.validate({
          path: input.stagedPath,
          originalFileName: input.originalFileName,
          type: input.type,
          expected: { sizeInBytes: resource.expectedSize ?? undefined },
          ...(input.stagedDigests && { precomputedDigests: input.stagedDigests }),
          deep: true,
        }));
      if (staged.status !== 'healthy') {
        return {
          outcome: staged.status === 'corrupt' ? 'failed' : staged.status === 'unsupported' ? 'needs-review' : 'retry',
          reason: staged.reason,
        };
      }
      if (
        (resource.sha256 && !resource.sha256.equals(staged.sha256)) ||
        (resource.sha1 && !resource.sha1.equals(staged.sha1))
      ) {
        return { outcome: 'failed', reason: 'source_identity_changed' };
      }
      const candidates = await this.repository.findCandidates(input.ownerId, staged, resource.assetId);
      // The staged copy is deleted once the item is held, so remember a matching photo to show in review.
      const matchAssetIds = candidates
        .filter(({ matchesContent, deletedAt }) => matchesContent && !deletedAt)
        .map(({ id }) => id)
        .slice(0, 12);
      const review = (reason: string): RecoveryResult => ({
        outcome: 'needs-review',
        reason,
        ...(matchAssetIds.length > 0 ? { matchAssetIds } : {}),
      });
      if (candidates.some(({ hidden }) => hidden) && !input.includeHidden) {
        return { outcome: 'needs-review', reason: 'hidden_match_requires_consent' };
      }
      if (
        resource.assetId &&
        candidates.every(({ id, matchesContent }) => !(id === resource.assetId && matchesContent))
      ) {
        return { outcome: 'needs-review', reason: 'mapped_asset_identity_changed' };
      }
      if (candidates.some(({ identityConflict }) => identityConflict)) {
        return review('saved_checksum_conflict');
      }
      // FL-69 (owner decision): recovery always stores a managed copy. An external original with the same
      // content is evidence only: it is never reused, repaired or converted, and the item is imported as a
      // new managed asset beside it.
      const exact = candidates.filter(({ matchesContent, isExternal }) => matchesContent && !isExternal);
      const matchedExternal = candidates.find(({ matchesContent, isExternal }) => matchesContent && isExternal);
      const mapped = exact.find(({ id }) => id === resource.assetId);
      // Owner 2026-11-23: a file already in the library more than once links to the visible copy without asking.
      const candidate = mapped ?? exact.find(({ hidden }) => !hidden) ?? exact[0];
      if (input.audit && input.sourceHidden && candidate && !candidate.hidden) {
        return { outcome: 'needs-review', reason: 'audit_private_copy_requires_review' };
      }
      if (candidate && (candidate.deletedAt || candidate.status !== AssetStatus.Active)) {
        return { outcome: 'preserve-trashed', assetId: candidate.id, reason: 'destination_not_active' };
      }
      if (candidate && candidate.type !== input.type) {
        return review('media_type_mismatch');
      }
      if (candidate && resource.expectedTarget && !resource.expectedTarget.updateId) {
        // Keep both recovery copies accounted for until the concurrent import is reconciled.
        return review('reserved_import_content_match');
      }
      let outcome: RecoveryTarget['outcome'] = 'imported';
      let reusedVerified: Extract<MediaIntegrityResult, { status: 'healthy' }> | undefined;
      if (candidate) {
        const current = input.scheduledValidate
          ? await input.scheduledValidate(candidate.originalPath)
          : await this.validate({
              path: candidate.originalPath,
              originalFileName: candidate.originalFileName,
              type: candidate.type,
              expected: staged,
              deep: true,
            });
        if (current.status === 'encrypted') {
          // FL-721 (spec §8.3): an encrypted Locked original is never repaired or replaced from here
          return { outcome: 'needs-review', reason: current.reason };
        }
        if (['timeout', 'transient', 'unsupported', 'unreadable'].includes(current.status)) {
          return { outcome: current.status === 'unsupported' ? 'needs-review' : 'retry', reason: current.reason };
        }
        if (current.status === 'healthy' && !candidate.isOffline) {
          outcome = 'reused';
          reusedVerified = current;
        } else {
          outcome = current.status === 'corrupt' ? 'repaired-corrupt' : 'repaired-missing';
        }
      }
      const extension = extname(input.originalFileName).toLowerCase();
      if (input.audit && outcome !== 'imported' && outcome !== 'reused') {
        // An audit may add or reuse the differing source bytes, never repair another original.
        return { outcome: 'needs-review', reason: 'audit_existing_copy_unhealthy' };
      }
      const name = `${randomUUID()}${/^\.[a-z0-9]{1,12}$/.test(extension) ? extension : ''}`;
      // Hidden promotion paths cannot be discovered by the managed untracked-file crawler before commit.
      const proposedPath =
        outcome === 'reused'
          ? candidate!.originalPath
          : join(
              dirname(StorageCore.getNestedPath(StorageFolder.Upload, input.ownerId, name)),
              '.icloud-recovery',
              name,
            );
      const reservation = await this.repository.reserve({
        ...input,
        verified: staged,
        candidate,
        outcome,
        proposedPath,
        matchedExternalAssetId: candidate ? undefined : matchedExternal?.id,
      });
      if (!reservation) {
        return { outcome: 'retry', reason: 'reservation_changed' };
      }
      let hardlinked = false;
      if (reservation.target.outcome !== 'reused') {
        await step(() => mkdir(dirname(reservation.promotedPath), { recursive: true, mode: 0o700 }));
        if (input.audit?.purpose === 'scheduled-weekly') {
          if (!this.scheduledStaging) {
            throw new Error('scheduled_private_copy_producer_unavailable');
          }
          await this.scheduledStaging.copyRecovery(
            {
              authority: input.audit,
              ownerId: input.ownerId,
              resource: { id: input.resourceId, leaseToken: input.leaseToken },
            },
            reservation.promotedPath,
          );
        } else {
          // On the same filesystem (the default bundled staging directory inside the media location),
          // hard-linking stagedPath directly publishes the already-fsynced, already-validated inode with
          // zero byte copy while retaining stagedPath until finalize() unlinks it. Fall back to copyFile
          // across filesystems (EXDEV) or on filesystems without hardlink support, and keep copyFile for audits.
          let needsCopy = Boolean(input.audit);
          if (!needsCopy) {
            try {
              await step(() => link(input.stagedPath, reservation.promotedPath));
              hardlinked = true;
            } catch (error) {
              const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
              if (code === 'EEXIST') {
                // Retry of an existing promoted file: verify it below instead of copying over it.
              } else if (
                typeof code === 'string' &&
                ['EXDEV', 'EPERM', 'EACCES', 'ENOTSUP', 'EMLINK', 'ENOSYS'].includes(code)
              ) {
                needsCopy = true;
              } else {
                throw error;
              }
            }
          }
          if (needsCopy) {
            const temporary = `${reservation.promotedPath}.${randomUUID()}.partial`;
            try {
              await step(() => copyFile(input.stagedPath, temporary, constants.COPYFILE_EXCL));
              const file = await open(temporary, 'r');
              try {
                await step(() => file.sync());
              } finally {
                await file.close();
              }
              // link() publishes complete bytes exclusively; a retry verifies an existing final rather than replacing it.
              try {
                await step(() => link(temporary, reservation.promotedPath));
              } catch (error) {
                if (!(error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST')) {
                  throw error;
                }
              }
            } finally {
              await unlink(temporary).catch(() => {});
            }
          }
          const directory = await open(dirname(reservation.promotedPath), 'r');
          try {
            await step(() => directory.sync());
          } finally {
            await directory.close();
          }
        }
      }
      const verifyFinal = async (): Promise<MediaIntegrityResult> => {
        if (input.scheduledValidate) {
          return input.scheduledValidate(reservation.promotedPath);
        }
        // When reusing an existing library original we already deep-validated `candidate.originalPath` above;
        // confirm the inode is unchanged instead of decoding/hashing the same file a second time.
        if (reservation.target.outcome === 'reused' && reusedVerified) {
          const now = await stat(reservation.promotedPath).catch(() => {});
          if (
            now?.isFile() &&
            now.dev === reusedVerified.identity.dev &&
            now.ino === reusedVerified.identity.ino &&
            now.size === reusedVerified.identity.size &&
            now.mtimeMs === reusedVerified.identity.mtimeMs &&
            now.ctimeMs === reusedVerified.identity.ctimeMs
          ) {
            return reusedVerified;
          }
        }
        // When hard-linked on the same filesystem, promotedPath points to the exact staged inode that already
        // passed deep validation and dual hashing above (hard-linking only updates ctimeMs).
        if (hardlinked) {
          const now = await stat(reservation.promotedPath).catch(() => {});
          if (
            now?.isFile() &&
            now.dev === staged.identity.dev &&
            now.ino === staged.identity.ino &&
            now.size === staged.identity.size &&
            now.mtimeMs === staged.identity.mtimeMs
          ) {
            return {
              ...staged,
              identity: {
                dev: now.dev,
                ino: now.ino,
                size: now.size,
                mtimeMs: now.mtimeMs,
                ctimeMs: now.ctimeMs,
              },
            };
          }
        }
        // Cross-filesystem copy or existing file retry: bytes were already deep-decoded on stagedPath, so
        // verifying SHA-1 + SHA-256 + size proves byte-for-byte identity without decoding/scanning packets twice.
        return this.validate({
          path: reservation.promotedPath,
          originalFileName: input.originalFileName,
          type: input.type,
          expected: staged,
          deep: false,
        });
      };
      const committed = await this.repository.commit({
        ...input,
        originalFileName: basename(input.originalFileName),
        reservation,
        verified: staged,
        // a weekly check settles its own reading; its files are held under its own authority
        unchanged: input.scheduledValidate ? undefined : this.unchanged(reservation.promotedPath),
        verifyFinal,
      });
      if (
        committed.assetId &&
        ['reused', 'imported', 'repaired-missing', 'repaired-corrupt'].includes(committed.outcome) &&
        resource.auditRequestId === null &&
        ['edited-image', 'edited-video'].includes(resource.role)
      ) {
        try {
          await this.repository.enqueueLocalEffects();
        } catch {
          throw new LocalEffectsPendingError();
        }
      }
      return committed;
    } catch (error) {
      // A lost database lock says nothing about the file: the caller decides, and must not count it as a try.
      if (error instanceof LocalEffectsPendingError || isLockContention(error)) throw error;
      if (
        input.audit &&
        input.audit.purpose !== 'scheduled-weekly' &&
        error instanceof Error &&
        ['audit_authority_changed', 'audit_authority_expired'].includes(error.message)
      ) {
        return { outcome: 'retry', reason: 'manual_audit_authority_changed' };
      }
      const reason = editAuthorityReviewReason(error);
      if (reason) {
        return { outcome: 'needs-review', reason };
      }
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      return { outcome: 'retry', reason: code === '23505' ? 'concurrent_content_match' : 'recovery_not_committed' };
    }
  }
}
