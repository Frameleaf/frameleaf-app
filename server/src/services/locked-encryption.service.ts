import {
  type LockedFileInfo,
  type LockedKeyFile,
  LockedPepperError,
  type WrapKind,
  WrongSecretError,
  encryptFile,
  generateKeyPair,
  generateRecoveryKey,
  hasUnpepperedPinWrap,
  isLockedFile,
  keyId as toKeyId,
  openSealed,
  readHeader,
  removeWrap,
  sealTo,
  unwrapKey,
  wrapKey,
} from '@frameleaf/locked-crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { stat } from 'node:fs/promises';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import { SALT_ROUNDS } from 'src/constants.js';
import { OnEvent } from 'src/decorators.js';
import {
  LOCKED_ASK_AGAIN_DEFAULT,
  LockedEncryptionDisableDto,
  LockedEncryptionEnableDto,
  LockedEncryptionPartnerUnlockDto,
  LockedEncryptionRecoverDto,
  LockedEncryptionRecoveryKeyDto,
  LockedEncryptionRecoveryKeyResponseDto,
  LockedEncryptionStatusResponseDto,
  LockedEncryptionUnlockDto,
  LockedEncryptionUpdateDto,
} from 'src/dtos/locked-encryption.dto.js';
import { FrameleafWorker, JobName } from 'src/enum.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LegacyContactRepository } from 'src/repositories/legacy-contact.repository.js';
import {
  type LockedEncryptionAsset,
  LockedEncryptionRepository,
} from 'src/repositories/locked-encryption.repository.js';
import { LockedKeyRepository, LockedPepperFileError } from 'src/repositories/locked-key.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SessionRepository } from 'src/repositories/session.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { boundGrant, lockedHourMs, lockedKeys } from 'src/utils/locked-key-holder.js';
import { publishLockedKey } from 'src/utils/locked-key-ipc.js';
import { hasUsableLockedKey, setLockedPartnerPolicy } from 'src/utils/locked-read.js';
import { queueLockedPartnerChecks } from 'src/utils/locked-seal-queue.js';
import { type PartnerLockedEncryptionView, partnerLockedEncryptionView } from 'src/utils/locked.js';
import { checkSecret } from 'src/utils/secret-attempts.js';

type Mode = LockedKeyFile['mode'];

/** New key files start as format 1; `wrapKey` with the pepper makes them format 2 (peppered PIN wrap). */
const FORMAT = 'frameleaf-locked-key/1';
/**
 * One key-file change at a time per person, from reading the file to writing the row (a double
 * submit must never write two key pairs or roll back the other request's file). Separate from the
 * secret-check queue in `secret-attempts.ts`, which runs inside it.
 */
const keyFileChanges = new Map<string, Promise<void>>();
/** How many originals are opened at once to count encrypted ones. */
const COUNT_CONCURRENCY = 16;

/**
 * FL-721 (spec §8): a Locked view needs the person's key and it isn't open. The web app turns the
 * `locked_key_unavailable` code into the PIN or passphrase prompt for `mode`.
 */
export class LockedKeyUnavailableException extends HttpException {
  constructor(
    mode: Mode,
    message = mode === 'pin' ? 'Enter your PIN to open Locked' : 'Type your passphrase to open Locked',
  ) {
    super({ code: 'locked_key_unavailable', mode, message }, HttpStatus.LOCKED);
  }
}

const secretName = (kind: WrapKind) => ({ pin: 'PIN', passphrase: 'passphrase', recovery: 'recovery key' })[kind];
const modeKind = (mode: Mode): WrapKind => (mode === 'pin' ? 'pin' : 'passphrase');

const assertPassphrase = (passphrase: string | undefined): string => {
  if (typeof passphrase !== 'string' || passphrase.length < 12 || Buffer.byteLength(passphrase) > 1024) {
    throw new BadRequestException('Use a passphrase of at least 12 characters and at most 1024 bytes');
  }
  return passphrase;
};

/** Binds a legacy contact's sealed copy of an owner's key to that owner and contact (FL-833). */
const legacyWrapContext = (ownerId: string, contactId: string) =>
  `frameleaf-legacy-key/1:${ownerId.toLowerCase()}:${contactId.toLowerCase()}`;

const notSharing = () => new BadRequestException('This person doesn’t share encrypted Locked items with you');
/**
 * Fix round 1, I2: a partner's tries at an owner's passphrase count on a counter of their own for
 * that owner (same backoff as PIN unlock), never on the owner's, which guards the owner's own secrets.
 */
const partnerAttemptKey = (ownerId: string, partnerId: string) =>
  `${ownerId.toLowerCase()}:partner:${partnerId.toLowerCase()}`;

const unreadableKeyFile = () =>
  new ConflictException(
    'Your Locked key file is on this server but can’t be read, so nothing was changed. Restore it from a backup.',
  );

/**
 * FL-833: owner keys a legacy handover opened, with the contacts it opened them for. Owner decision 2026-12-09:
 * such a key closes when its last contact locks (or their grant ends), unless the owner has opened their key
 * themselves since (any other load clears the entry); a key the owner opened stays as it is. Module-level, like
 * the holder it shadows.
 */
const handoverOpened = new Map<string, Set<string>>();

/**
 * FL-721: the person's Locked encryption settings (spec §7, §10) and the PIN hooks `AuthService`,
 * `UserAdminService` and `SessionService` call.
 *
 * - The key file (`LockedKeyRepository`) is the source of truth for the key pair and its mode; the
 *   `locked_encryption` row mirrors state only. An existing key file is never replaced unless it
 *   could be read and encrypts nothing (a PIN-only partner key pair, spec §4.1).
 * - Every unwrapped private key goes to this process's holder and, by `publishLockedKey`, to the job
 *   workers; nothing else keeps it. Buffers not handed to the holder are zero-filled.
 * - Every secret check shares PIN unlock's per-user queue and attempt limit (`checkSecret`).
 */
@Injectable()
export class LockedEncryptionService {
  constructor(
    private logger: LoggingRepository,
    private lockedKeyRepository: LockedKeyRepository,
    private lockedEncryptionRepository: LockedEncryptionRepository,
    private userRepository: UserRepository,
    private sessionRepository: SessionRepository,
    private jobRepository: JobRepository,
    private cryptoRepository: CryptoRepository,
    private websocketRepository: WebsocketRepository,
    private databaseRepository: DatabaseRepository,
    private legacyContactRepository: LegacyContactRepository,
  ) {
    this.logger.setContext(LockedEncryptionService.name);
    // spec §6.2: the partner rules `openLockedRead` applies to a viewer's own key on another's file
    setLockedPartnerPolicy({
      isPartnerKey: async (ownerKeyId, viewerId) => !!(await this.partnerOwnerOf(ownerKeyId, viewerId)),
      reasonFor: (keyIds, viewerId) => this.partnerReason(keyIds, viewerId),
    });
  }

  async getStatus(auth: AuthDto): Promise<LockedEncryptionStatusResponseDto> {
    const userId = auth.user.id;
    const row = await this.lockedEncryptionRepository.get(userId);
    const assets = await this.lockedEncryptionRepository.getLockedAssets(userId);
    const encryptable = assets.filter((asset) => asset.encryptable);

    let encrypted = 0;
    let progress: LockedEncryptionStatusResponseDto['progress'] = null;
    if (row?.status === 'on') {
      encrypted = encryptable.length;
    } else if (row) {
      encrypted = await this.countEncrypted(encryptable);
      const total = encryptable.length;
      progress = { done: row.status === 'encrypting' ? encrypted : total - encrypted, total };
    }

    return {
      enabled: !!row,
      mode: row?.mode ?? null,
      status: row?.status ?? null,
      keyLoaded: lockedKeys.has(userId),
      expiresAt: lockedKeys.expiresAt(userId)?.toISOString() ?? null,
      askAgainHours: row ? row.askAgainHours : LOCKED_ASK_AGAIN_DEFAULT,
      recoveryKeyCreatedAt: row ? new Date(row.recoveryKeyCreatedAt).toISOString() : null,
      progress,
      counts: {
        encrypted,
        notEncryptable: assets.length - encryptable.length,
        // N5: a file deleted outside Frameleaf keeps turning off (or an item's unlock) waiting
        missing: row
          ? await this.countMissing(
              encryptable.filter((asset) => row.status === 'decrypting' || !!asset.pendingUnlockAt),
            )
          : 0,
        // I3: a partner's items in this person's Locked folder are the partner's files, plain unless the partner encrypts
        ...(row && { sharedNotEncrypted: await this.lockedEncryptionRepository.countPlainPartnerCopies(userId) }),
      },
    };
  }

  /** Spec §7.1 step 1: key pair, key file, row, loaded key; then the sweep queues the seals. */
  enable(auth: AuthDto, dto: LockedEncryptionEnableDto): Promise<LockedEncryptionRecoveryKeyResponseDto> {
    return this.withKeyFileLock(auth.user.id, () => this.enableLocked(auth, dto));
  }

  private async enableLocked(
    auth: AuthDto,
    dto: LockedEncryptionEnableDto,
  ): Promise<LockedEncryptionRecoveryKeyResponseDto> {
    const userId = auth.user.id;
    const passphrase = dto.mode === 'advanced' ? assertPassphrase(dto.passphrase) : undefined;
    if (dto.mode === 'pin' && dto.passphrase !== undefined) {
      throw new BadRequestException('A passphrase is only used with Advanced Security');
    }
    if (await this.lockedEncryptionRepository.get(userId)) {
      throw new ConflictException('Locked encryption is already on');
    }
    await this.verifyPin(userId, dto.pinCode);

    const existing = await this.readKeyFile(userId);
    let publicKey: Buffer;
    let privateKey: Buffer;
    let createdAt = new Date().toISOString();
    let newKeyPair = false;
    const reused = existing ? await this.privateKeyOf(userId, existing, dto.pinCode) : null;
    if (existing && reused) {
      // a PIN-only key pair (spec §4.1): partners' files already carry entries for it
      publicKey = Buffer.from(existing.publicKey, 'base64');
      privateKey = reused;
      createdAt = existing.createdAt;
    } else if (!existing || this.isReplaceable(existing, false)) {
      ({ publicKey, privateKey } = generateKeyPair());
      newKeyPair = true;
    } else {
      throw new ConflictException(
        'A Locked key file is already on this server and your PIN doesn’t open it, so nothing was changed.',
      );
    }

    const recoveryKey = generateRecoveryKey();
    let file: LockedKeyFile;
    try {
      // the row is the claim: its primary key refuses a second turn-on before any file is written
      try {
        await this.lockedEncryptionRepository.create({
          userId,
          mode: dto.mode,
          status: 'encrypting',
          recoveryKeyCreatedAt: new Date(),
        });
      } catch (error) {
        if (await this.lockedEncryptionRepository.get(userId)) {
          throw new ConflictException('Locked encryption is already on');
        }
        throw error;
      }
      try {
        const base = {
          format: FORMAT,
          userId,
          label: auth.user.name,
          publicKey: publicKey.toString('base64'),
          mode: dto.mode,
          encrypting: true,
          createdAt,
          updatedAt: createdAt,
        } as const;
        file = await wrapKey(
          base,
          privateKey,
          modeKind(dto.mode),
          passphrase ?? dto.pinCode,
          // only a PIN wrap uses the pepper; a passphrase must not need the pepper file at all
          modeKind(dto.mode) === 'pin' ? await this.pepper() : {},
        );
        file = await wrapKey(file, privateKey, 'recovery', recoveryKey);
        await this.lockedKeyRepository.write(file);
      } catch (error) {
        // nothing of this request reached the key file (the write is atomic and comes last), so
        // only the claim is undone; a retry can then turn it on
        await this.lockedEncryptionRepository.delete(userId);
        throw error;
      }
    } catch (error) {
      privateKey.fill(0);
      throw error;
    }

    // PIN mode: the key follows the PIN unlock; sealing needs only the public key
    const expiresAt =
      dto.mode === 'pin'
        ? await this.sessionRepository.getPinUnlockedUntil(userId)
        : this.askAgainExpiry(LOCKED_ASK_AGAIN_DEFAULT);
    if (dto.mode === 'pin' && !expiresAt) {
      privateKey.fill(0);
    } else {
      this.load(userId, file, privateKey, expiresAt);
    }
    // turned on whatever happens next: the recovery key must reach the person; a failed queue is
    // picked up again by the sweep
    try {
      await this.jobRepository.queue({ name: JobName.LockedSweep, data: { userId } });
    } catch (error) {
      this.logger.error(`Could not queue the Locked sweep of user ${userId}: ${(error as Error).name}`);
    }
    if (newKeyPair) {
      await this.queuePartnerChecks(userId);
    }
    return { recoveryKey };
  }

  /** Spec §7.4: the key stays loaded (pinned) until the last file is decrypted. */
  disable(auth: AuthDto, dto: LockedEncryptionDisableDto): Promise<void> {
    return this.withKeyFileLock(auth.user.id, () => this.disableLocked(auth, dto));
  }

  private async disableLocked(auth: AuthDto, dto: LockedEncryptionDisableDto): Promise<void> {
    const userId = auth.user.id;
    const row = await this.requireRow(userId);
    const file = await this.requireKeyFile(userId);
    const secret = file.mode === 'pin' ? dto.pinCode : dto.passphrase;
    if (!secret) {
      throw new BadRequestException(file.mode === 'pin' ? 'Enter your PIN' : 'Type your passphrase');
    }
    const privateKey = await this.unwrap(userId, file, modeKind(file.mode), secret);
    this.load(userId, file, privateKey, null, true);
    if (row.status !== 'decrypting') {
      await this.lockedEncryptionRepository.update(userId, { status: 'decrypting' });
    }
    await this.queueFor(userId, JobName.LockedUnseal);
    // finishes turning off when nothing is left to decrypt (Task 5's sweep)
    await this.jobRepository.queue({ name: JobName.LockedSweep, data: { userId } });
  }

  /** Advanced Security: the passphrase opens the key until the ask-again time (spec §4.3). */
  async unlock(auth: AuthDto, dto: LockedEncryptionUnlockDto): Promise<void> {
    const userId = auth.user.id;
    const row = await this.requireRow(userId);
    const file = await this.requireKeyFile(userId);
    if (file.mode !== 'advanced') {
      throw new BadRequestException('Locked encryption uses your PIN; enter it to open Locked');
    }
    const privateKey = await this.unwrap(userId, file, 'passphrase', dto.passphrase);
    const decrypting = row.status === 'decrypting';
    // spec §6.2: the owner typing their passphrase never grants partners, nor keeps a partner's
    // grant going; each partner types it for themselves (`unlockPartner`)
    lockedKeys.setGrants(userId, []);
    this.load(userId, file, privateKey, decrypting ? null : this.askAgainExpiry(row.askAgainHours), decrypting);
    await this.onKeyOpened(userId);
  }

  /**
   * Spec §6.2, owner decision: a partner opens an Advanced Security owner's encrypted Locked items by
   * typing the owner's passphrase as well as their own PIN (an unlocked session) or, when they use
   * Advanced Security themselves, their own passphrase (their key open). It loads the owner's key, if
   * it isn't open, and grants this partner only, until the owner's key is closed (ask-again time, Lock
   * now, a restart). A PIN-mode owner's items open with the partner's own key, so there is nothing to
   * type.
   *
   * - Tries are limited per partner and owner (`partnerAttemptKey`), with PIN unlock's backoff: a
   *   partner's wrong tries never lock the owner out of their own PIN or passphrase (fix round 1, I2).
   * - The partnership is checked again after the passphrase, under the owner's key-file lock that
   *   `onPartnershipEnded` takes to drop grants, so a partnership that ends meanwhile leaves no grant
   *   and no key loaded by this request (I4).
   */
  async unlockPartner(auth: AuthDto, dto: LockedEncryptionPartnerUnlockDto): Promise<void> {
    const viewerId = auth.user.id;
    const ownerId = dto.ownerId.toLowerCase();
    if (ownerId === viewerId.toLowerCase()) {
      throw new BadRequestException('Type your own passphrase to open your Locked items');
    }
    if (!auth.session?.hasElevatedPermission || auth.sharedLink) {
      throw new ForbiddenException('Enter your Locked PIN first');
    }
    const own = await this.readKeyFile(viewerId);
    if (own?.mode === 'advanced' && !lockedKeys.has(viewerId)) {
      throw new LockedKeyUnavailableException('advanced', 'Type your own passphrase first');
    }
    if (!(await this.isPartner(ownerId, viewerId))) {
      throw notSharing();
    }
    const row = await this.requireRow(ownerId);
    if (row.status === 'decrypting') {
      // M4: only the owner's own secret resumes their turn-off (spec §7.4)
      throw new ConflictException('Their items are being decrypted');
    }
    const file = await this.requireKeyFile(ownerId);
    if (file.mode !== 'advanced') {
      throw new BadRequestException('Their Locked items open with your own PIN');
    }

    const privateKey = await this.unwrap(partnerAttemptKey(ownerId, viewerId), file, 'passphrase', dto.passphrase);
    const publicKey = Buffer.from(file.publicKey, 'base64');
    await this.withKeyFileLock(ownerId, async () => {
      // turning off takes this lock too: checked again here, so it never starts between the two
      if ((await this.lockedEncryptionRepository.get(ownerId))?.status === 'decrypting') {
        privateKey.fill(0);
        throw new ConflictException('Their items are being decrypted');
      }
      if (!(await this.isPartner(ownerId, viewerId))) {
        privateKey.fill(0);
        throw notSharing();
      }
      // from here to the grant nothing awaits, so the partnership checked above is the one granted
      if (this.held(ownerId)?.publicKey.equals(publicKey)) {
        // already open: the passphrase was still checked, and the grant ends with that key
        privateKey.fill(0);
      } else {
        const expiresAt = this.askAgainExpiry(row.askAgainHours);
        try {
          lockedKeys.load(ownerId, publicKey, privateKey, expiresAt);
        } catch (error) {
          privateKey.fill(0);
          throw error;
        }
      }
      // another partner proved the owner's passphrase, so the key no longer belongs only to a legacy handover
      handoverOpened.delete(ownerId);
      lockedKeys.grant(viewerId, ownerId);
      this.publishHeld(ownerId);
    });
  }

  /** Lock now. Refused while turning off, which needs the key until it finishes (spec §4.3). */
  async lock(auth: AuthDto): Promise<void> {
    const userId = auth.user.id;
    const row = await this.requireRow(userId);
    if (row.status === 'decrypting') {
      throw new ConflictException('Lock now is off while Locked encryption is being turned off');
    }
    this.drop(userId);
    if (row.mode === 'pin') {
      // in PIN mode the key follows the PIN unlock, so the unlock ends too
      await this.sessionRepository.lockAll(userId);
      this.websocketRepository.clientSend('on_session_lock', userId);
    }
  }

  /** Spec §7.5: switch mode, change the passphrase, or the ask-again time. No file is encrypted again. */
  update(auth: AuthDto, dto: LockedEncryptionUpdateDto): Promise<void> {
    return this.withKeyFileLock(auth.user.id, () => this.updateLocked(auth, dto));
  }

  private async updateLocked(auth: AuthDto, dto: LockedEncryptionUpdateDto): Promise<void> {
    const userId = auth.user.id;
    const row = await this.requireRow(userId);
    const askAgainHours = dto.askAgainHours === undefined ? row.askAgainHours : dto.askAgainHours;
    const file = await this.requireKeyFile(userId);
    const target = dto.mode ?? file.mode;
    const switching = target !== file.mode;

    if (!switching && dto.newPassphrase === undefined) {
      if (dto.askAgainHours === undefined && dto.mode === undefined) {
        throw new BadRequestException('Nothing to change');
      }
      if (dto.askAgainHours !== undefined) {
        // M3: keeping Locked open longer (or until a restart) needs the PIN unlock or the current secret
        const longer = row.askAgainHours !== null && (askAgainHours === null || askAgainHours > row.askAgainHours);
        if (longer && !auth.session?.hasElevatedPermission) {
          if (!dto.currentSecret) {
            throw new ForbiddenException('Enter your PIN or passphrase to keep Locked open longer');
          }
          (await this.unwrap(userId, file, modeKind(file.mode), dto.currentSecret)).fill(0);
        }
        await this.lockedEncryptionRepository.update(userId, { askAgainHours });
        if (file.mode === 'advanced' && row.status !== 'decrypting') {
          this.shorten(userId, file, askAgainHours);
        }
      }
      if (dto.mode !== undefined && row.status !== 'decrypting') {
        // the current mode again: queue the partner re-wrap again, in case a switch couldn't (§6.2)
        await this.queueFor(userId, JobName.LockedRewrap);
      }
      return;
    }
    if (row.status === 'decrypting') {
      throw new ConflictException('Locked encryption is being turned off');
    }
    if (!dto.currentSecret) {
      throw new BadRequestException(file.mode === 'pin' ? 'Enter your current PIN' : 'Type your current passphrase');
    }
    if (target === 'advanced') {
      assertPassphrase(dto.newPassphrase);
    } else if (dto.newPassphrase !== undefined) {
      throw new BadRequestException('A passphrase is only used with Advanced Security');
    } else if (!dto.pinCode) {
      throw new BadRequestException('Enter your Locked PIN');
    }

    const privateKey = await this.unwrap(userId, file, modeKind(file.mode), dto.currentSecret);
    let next: LockedKeyFile;
    try {
      if (target === 'advanced') {
        next = await wrapKey({ ...file, mode: 'advanced' }, privateKey, 'passphrase', dto.newPassphrase!);
        // spec §4.2: an advanced key file never holds a PIN wrap
        next = switching ? removeWrap(next, 'pin') : next;
      } else {
        await this.verifyPin(userId, dto.pinCode!);
        next = removeWrap(
          await wrapKey({ ...file, mode: 'pin' }, privateKey, 'pin', dto.pinCode!, await this.pepper()),
          'passphrase',
        );
      }
      await this.lockedKeyRepository.write(next);
      try {
        await this.lockedEncryptionRepository.update(userId, { mode: target, askAgainHours });
      } catch (error) {
        await this.lockedKeyRepository.write(file);
        throw error;
      }
    } catch (error) {
      privateKey.fill(0);
      throw error;
    }

    const expiresAt =
      target === 'advanced'
        ? this.askAgainExpiry(askAgainHours)
        : await this.sessionRepository.getPinUnlockedUntil(userId);
    if (target === 'pin' && !expiresAt) {
      privateKey.fill(0);
      this.drop(userId);
    } else {
      this.load(userId, next, privateKey, expiresAt);
    }
    if (switching) {
      // spec §6.2: partner entries are added (PIN) or removed (Advanced) on every file. The switch
      // is saved either way; `PUT {mode}` with the current mode (or the sweep) queues it again.
      try {
        await this.queueFor(userId, JobName.LockedRewrap);
      } catch (error) {
        this.logger.error(`Could not queue the Locked re-wrap of user ${userId}: ${(error as Error).name}`);
      }
    }
  }

  newRecoveryKey(auth: AuthDto, dto: LockedEncryptionRecoveryKeyDto): Promise<LockedEncryptionRecoveryKeyResponseDto> {
    return this.withKeyFileLock(auth.user.id, () => this.newRecoveryKeyLocked(auth, dto));
  }

  private async newRecoveryKeyLocked(
    auth: AuthDto,
    dto: LockedEncryptionRecoveryKeyDto,
  ): Promise<LockedEncryptionRecoveryKeyResponseDto> {
    const userId = auth.user.id;
    const row = await this.requireRow(userId);
    if (row.status === 'decrypting') {
      throw new ConflictException('Locked encryption is being turned off');
    }
    const file = await this.requireKeyFile(userId);
    const privateKey = await this.unwrap(userId, file, modeKind(file.mode), dto.secret);
    const recoveryKey = generateRecoveryKey();
    try {
      await this.lockedKeyRepository.write(await wrapKey(file, privateKey, 'recovery', recoveryKey));
    } finally {
      privateKey.fill(0);
    }
    // the new recovery key is on disk and the old one no longer opens the file: it must reach the
    // person; the date is only shown
    try {
      await this.lockedEncryptionRepository.update(userId, { recoveryKeyCreatedAt: new Date() });
    } catch (error) {
      this.logger.error(`Could not record the new recovery key date of user ${userId}: ${(error as Error).name}`);
    }
    return { recoveryKey };
  }

  /** Spec §7.5 "Forgot PIN or passphrase": the recovery key opens the key file and a new secret wraps it. */
  recover(auth: AuthDto, dto: LockedEncryptionRecoverDto): Promise<void> {
    return this.withKeyFileLock(auth.user.id, () => this.recoverLocked(auth, dto));
  }

  private async recoverLocked(auth: AuthDto, dto: LockedEncryptionRecoverDto): Promise<void> {
    const userId = auth.user.id;
    const row = await this.requireRow(userId);
    const file = await this.requireKeyFile(userId);
    if (file.mode === 'pin' && !dto.newPinCode) {
      throw new BadRequestException('Choose a new PIN');
    }
    if (file.mode === 'pin' && dto.newPassphrase !== undefined) {
      throw new BadRequestException('A passphrase is only used with Advanced Security');
    }
    if (file.mode === 'advanced') {
      if (dto.newPassphrase === undefined && !dto.newPinCode) {
        throw new BadRequestException('Choose a new passphrase or PIN');
      }
      if (dto.newPassphrase !== undefined) {
        assertPassphrase(dto.newPassphrase);
      }
    }

    const privateKey = await this.unwrap(userId, file, 'recovery', dto.recoveryKey);
    let next = file;
    try {
      if (file.mode === 'pin') {
        next = await wrapKey(file, privateKey, 'pin', dto.newPinCode!, await this.pepper());
      } else if (dto.newPassphrase !== undefined) {
        next = await wrapKey(file, privateKey, 'passphrase', dto.newPassphrase);
      }
      if (next !== file) {
        await this.lockedKeyRepository.write(next);
      }
      if (dto.newPinCode) {
        await this.setPin(userId, dto.newPinCode, () => this.restoreKeyFile(userId, file, next));
      }
    } catch (error) {
      privateKey.fill(0);
      throw error;
    }

    const decrypting = row.status === 'decrypting';
    if (decrypting) {
      // turning off resumes once a secret is typed (spec §4.3)
      this.load(userId, next, privateKey, null, true);
    } else if (file.mode === 'advanced') {
      this.load(userId, next, privateKey, this.askAgainExpiry(row.askAgainHours));
    } else {
      // the new PIN locked every session, and a PIN-mode key follows the PIN unlock
      privateKey.fill(0);
      this.drop(userId);
    }
  }

  /**
   * FL-721 (spec §3): a file made from someone's decrypted Locked originals, such as a memory export,
   * is stored encrypted to that person alone, so a copy of the disk can't read it and only their
   * loaded key opens it.
   */
  async encryptForOwner(src: string, dst: string, ownerId: string, info: Omit<LockedFileInfo, 'kind'>) {
    const file = await this.readKeyFile(ownerId);
    if (!file) {
      throw new Error(`User ${ownerId} has no Locked key pair`);
    }
    await encryptFile(src, dst, [{ publicKey: Buffer.from(file.publicKey, 'base64') }], { ...info, kind: 'other' });
  }

  // ---- Hooks ----

  /** Whether the person has Locked encryption on (or turning on or off): their PIN can't be reset or cleared. */
  async isOn(userId: string): Promise<boolean> {
    return !!(await this.lockedEncryptionRepository.get(userId));
  }

  /** Which of these people have Locked encryption on, for the admin user list. */
  usersWithEncryption(userIds: string[]): Promise<Set<string>> {
    return this.lockedEncryptionRepository.getUserIds(userIds);
  }

  /**
   * Spec §6.2: `ownerId` started sharing their library with `partnerId`. In PIN mode their encrypted
   * Locked items gain the partner's entry (when the partner has a key pair) by a re-wrap, which waits
   * for the owner's key. Never throws: the partnership is stored, and the sweep queues it again.
   */
  async onPartnershipStarted(ownerId: string, partnerId: string): Promise<void> {
    await this.queuePartnerRewrap(ownerId, partnerId);
  }

  /**
   * Spec §6.2: `ownerId` stopped sharing with `partnerId` (the partner row is already gone). Any
   * grant the partner holds for the owner's key ends now, here and in the workers, and a re-wrap
   * removes the partner's entries from the owner's files. Never throws.
   */
  async onPartnershipEnded(ownerId: string, partnerId: string): Promise<void> {
    // Another active channel (partner sharing or another shared space with Locked sync) may still link them.
    try {
      if (await this.isPartner(ownerId, partnerId)) {
        return;
      }
    } catch (error) {
      this.logger.error(`Could not check remaining Locked sharing channels for ${ownerId}: ${(error as Error).name}`);
    }
    const ended = new Set([partnerId, boundGrant(partnerId)]);
    const dropGrant = () => {
      const grants = lockedKeys.grantsOf(ownerId);
      if (grants.some((id) => ended.has(id))) {
        lockedKeys.setGrants(
          ownerId,
          grants.filter((id) => !ended.has(id)),
        );
        this.publishHeld(ownerId);
      }
    };
    // at once, then again under the lock `unlockPartner` grants under (I4)
    dropGrant();
    this.endHandover(ownerId, partnerId);
    try {
      await this.withKeyFileLock(ownerId, () => Promise.resolve(dropGrant()));
    } catch (error) {
      this.logger.error(`Could not re-check the Locked grants of user ${ownerId}: ${(error as Error).name}`);
    }
    await this.queuePartnerRewrap(ownerId, partnerId);
  }

  // ---- Legacy contact (FL-833, owner decision 2026-12-08: "wrap at naming") ----

  /**
   * The one way a partnership ends (partner removal, guardian removal). FL-833: a legacy release that started
   * it is revoked for good and the partner row deleted in one transaction under the owner lock a release takes,
   * so an interrupted release never recreates it, a later ordinary partnership never revives the Locked
   * handover, and a failed delete changes nothing. Then the copies stop (`stopCopies`) and the Locked grants
   * end; the Locked cleanup runs even when stopping the copies fails, whose error is then thrown.
   */
  async removePartnership(ownerId: string, partnerId: string, stopCopies: () => Promise<void>): Promise<void> {
    await this.legacyContactRepository.withOwnerLock(ownerId, async (locked) => {
      await locked.revokeReleases(ownerId, partnerId);
      await locked.removePartnership(ownerId, partnerId);
    });
    try {
      await stopCopies();
    } finally {
      // the releases were revoked above, so the handover ends even while a shared space still shares Locked items
      await this.onLegacyReleasesRevoked(ownerId, [partnerId]);
      await this.onPartnershipEnded(ownerId, partnerId);
    }
  }

  /**
   * FL-833: releases to these contacts were revoked without the partnership ending (the owner dropped the
   * designation before the release was recorded): any legacy grant one of them holds for the owner's key ends.
   */
  async onLegacyReleasesRevoked(ownerId: string, contactIds: string[]): Promise<void> {
    if (contactIds.length === 0) {
      return;
    }
    const ended = new Set(contactIds.map((id) => boundGrant(id)));
    const drop = () => {
      const grants = lockedKeys.grantsOf(ownerId);
      if (grants.some((id) => ended.has(id))) {
        lockedKeys.setGrants(
          ownerId,
          grants.filter((id) => !ended.has(id)),
        );
        this.publishHeld(ownerId);
      }
    };
    drop();
    for (const contactId of contactIds) {
      this.endHandover(ownerId, contactId);
    }
    try {
      // again under the lock the handover grants under
      await this.withKeyFileLock(ownerId, () => Promise.resolve(drop()));
    } catch (error) {
      this.logger.error(`Could not re-check the Locked grants of user ${ownerId}: ${(error as Error).name}`);
    }
  }

  /**
   * FL-833: whether a release would also open the owner's encrypted Locked items for the contact: they
   * accepted, and either Locked encryption is off or the stored wrap is for both people's current key pairs.
   */
  async legacyLockedReady(contact: {
    ownerId: string;
    contactId: string;
    acceptedAt: unknown;
    lockedKeyWrap: Buffer | null;
    lockedKeyWrapOwnerKey: string | null;
  }): Promise<boolean> {
    if (!contact.acceptedAt) {
      return false;
    }
    if (!(await this.isOn(contact.ownerId))) {
      return true;
    }
    if (!contact.lockedKeyWrap) {
      return false;
    }
    try {
      const [ownerFile, contactFile] = await Promise.all([
        this.readKeyFile(contact.ownerId),
        this.readKeyFile(contact.contactId),
      ]);
      return (
        !!ownerFile &&
        !!contactFile &&
        ownerFile.publicKey === contact.lockedKeyWrapOwnerKey &&
        contact.lockedKeyWrap.subarray(0, 8).equals(toKeyId(Buffer.from(contactFile.publicKey, 'base64')))
      );
    } catch {
      return false;
    }
  }

  /** This person's key is open: wrap it for their accepted legacy contact, and open what was released to them. */
  private async onKeyOpened(userId: string): Promise<void> {
    await this.wrapForLegacyContact(userId);
    await this.onLegacyClaimReleased(userId);
  }

  /**
   * Seals the owner's open Locked key to the public key of their accepted legacy contact, and of each
   * contact whose claim was released while that partnership lasts, and stores it, so a release can give
   * the contact openable Locked copies without the owner ever unlocking again. It runs on accept and on
   * each of the owner's unlocks; a wrap for the current key pairs is kept. Waits (a later unlock) while
   * the owner's key is closed or the contact has no key pair. Never throws.
   *
   * ponytail: "sealed until released" is the server's rule (only a release opens it, with the
   * contact's own key); the database alone never opens it, but a server that runs the contact's
   * unlock could. A time-lock or a third party would be needed to make it cryptographic.
   */
  async wrapForLegacyContact(ownerId: string): Promise<void> {
    if (!this.held(ownerId)) {
      return;
    }
    try {
      const contact = await this.legacyContactRepository.getContact(ownerId);
      const wraps = new Map<string, Array<{ lockedKeyWrap: Buffer | null; lockedKeyWrapOwnerKey: string | null }>>();
      const add = (row: { contactId: string; lockedKeyWrap: Buffer | null; lockedKeyWrapOwnerKey: string | null }) =>
        wraps.set(row.contactId, [...(wraps.get(row.contactId) ?? []), row]);
      if (contact?.acceptedAt) {
        add(contact);
      }
      for (const claim of await this.legacyContactRepository.getReleasedClaims(ownerId)) {
        add(claim);
      }

      for (const [contactId, rows] of wraps) {
        // one contact's unreadable key file never stops the others' wraps
        try {
          const contactFile = await this.readKeyFile(contactId);
          if (!contactFile) {
            continue;
          }
          const contactKey = Buffer.from(contactFile.publicKey, 'base64');
          // the holder's buffer is zeroed when the key is dropped: take it again after the reads, and seal it
          // with nothing awaited in between
          const held = this.held(ownerId);
          if (!held) {
            return;
          }
          const ownerKey = held.publicKey.toString('base64');
          const current = rows.every(
            (row) =>
              row.lockedKeyWrap &&
              row.lockedKeyWrapOwnerKey === ownerKey &&
              row.lockedKeyWrap.subarray(0, 8).equals(toKeyId(contactKey)),
          );
          if (current) {
            continue;
          }
          const wrap = sealTo(contactKey, held.privateKey, legacyWrapContext(ownerId, contactId));
          await this.legacyContactRepository.setLockedKeyWrap(ownerId, contactId, wrap, ownerKey);
        } catch (error) {
          this.logger.warn(
            `Could not wrap the Locked key of user ${ownerId} for legacy contact ${contactId}: ${error}`,
          );
        }
      }
    } catch (error) {
      this.logger.warn(`Could not wrap the Locked key of user ${ownerId} for their legacy contact: ${error}`);
    }
  }

  /**
   * Hands released owners' keys to this legacy contact: with the contact's key open, each sealed wrap
   * is opened, the owner's key is loaded for as long as the contact's is (granted to the contact),
   * and the owner's items are re-wrapped to their partners, the contact now among them. Only while the
   * partnership the release started exists: removing it revokes the handover. Runs at a release and on
   * each of the contact's unlocks, so an interrupted re-wrap finishes later. Never throws; one owner's
   * stale wrap does not stop the others.
   */
  async onLegacyClaimReleased(contactId: string): Promise<void> {
    if (!this.held(contactId)) {
      return;
    }
    let owners: string[];
    try {
      owners = await this.legacyContactRepository.getReleasedWrapOwners(contactId);
    } catch (error) {
      this.logger.warn(`Could not read the released Locked keys for legacy contact ${contactId}: ${error}`);
      return;
    }
    for (const ownerId of owners) {
      try {
        const opened = await this.withKeyFileLock(ownerId, async () => {
          // read again under the owner's lock: a revoked, replaced or cleared handover is never used
          const handover = await this.legacyContactRepository.getReleasedWrap(ownerId, contactId);
          if (!handover || !(await this.isPartner(ownerId, contactId))) {
            return false;
          }
          // the owner's key is open already: the contact is granted it, and who opened it stays as it is. The grant
          // lasts only while the contact's own key is held (they lock, or it expires: it ends)
          const grantOnHeld = () => {
            if (this.held(ownerId)?.publicKey.toString('base64') !== handover.ownerKey) {
              return false;
            }
            handoverOpened.get(ownerId)?.add(contactId);
            lockedKeys.grantWhileHeld(contactId, ownerId);
            this.publishHeld(ownerId);
            return true;
          };
          if (grantOnHeld()) {
            return true;
          }
          const ownerFile = await this.readKeyFile(ownerId);
          if (ownerFile?.publicKey !== handover.ownerKey) {
            this.logger.warn(`The legacy Locked key wrap of user ${ownerId} is for a key pair they no longer have`);
            return false;
          }
          const ownerRow = await this.lockedEncryptionRepository.get(ownerId);
          // the owner may have opened their key during the reads (an Advanced unlock takes no key-file lock):
          // never replace it, or mark it as the handover's
          if (grantOnHeld()) {
            return true;
          }
          // the contact's key, taken again after the reads (Lock now zeroes the holder's buffer)
          const contactKey = this.held(contactId);
          if (!contactKey) {
            return false;
          }
          const privateKey = openSealed(
            contactKey.privateKey,
            handover.lockedKeyWrap,
            legacyWrapContext(ownerId, contactId),
          );
          // open no longer than the contact's key and the owner's own ask-again window, never unbounded
          const askAgain = this.askAgainExpiry(ownerRow?.askAgainHours ?? LOCKED_ASK_AGAIN_DEFAULT)!;
          const expiresAt = contactKey.expiresAt && contactKey.expiresAt < askAgain ? contactKey.expiresAt : askAgain;
          this.load(ownerId, ownerFile, privateKey, expiresAt);
          handoverOpened.set(ownerId, new Set([contactId]));
          lockedKeys.grantWhileHeld(contactId, ownerId);
          this.publishHeld(ownerId);
          return true;
        });
        if (opened) {
          await this.queuePartnerRewrap(ownerId, contactId);
        }
      } catch (error) {
        this.logger.warn(
          `Could not open the released Locked key of user ${ownerId} for legacy contact ${contactId}: ${error}`,
        );
      }
    }
  }

  /** Whether `ownerId` (with Locked encryption on) shares their library with `viewerId` now. */
  private async isPartner(ownerId: string, viewerId: string): Promise<boolean> {
    const owners = (await this.lockedEncryptionRepository.getOwnersSharingWith(viewerId)) ?? [];
    return owners.some((id) => id.toLowerCase() === ownerId.toLowerCase());
  }

  /** The partner whose key is `ownerKeyId` (by their key file), among those who share with `viewerId` now. */
  private async partnerOwnerOf(ownerKeyId: Buffer, viewerId: string): Promise<string | undefined> {
    for (const ownerId of await this.lockedEncryptionRepository.getOwnersSharingWith(viewerId)) {
      const file = await this.lockedKeyRepository.read(ownerId).catch(() => null);
      if (file && toKeyId(Buffer.from(file.publicKey, 'base64')).equals(ownerKeyId)) {
        return ownerId;
      }
    }
  }

  /**
   * Spec §6.2 for a viewer who can't open a file with these recipients: undefined when it is their own
   * file (or carries their entry from a live partner: their own PIN opens it), `owner-passphrase` for
   * a live Advanced Security partner's file, `not-ready` otherwise (no entry yet, or no longer a
   * partner).
   */
  private async partnerReason(
    keyIds: Buffer[],
    viewerId: string,
  ): Promise<'not-ready' | 'owner-passphrase' | undefined> {
    const own = await this.lockedKeyRepository.read(viewerId).catch(() => null);
    const ownKeyId = own ? toKeyId(Buffer.from(own.publicKey, 'base64')) : null;
    if (keyIds.length === 0 || (ownKeyId && keyIds[0].equals(ownKeyId))) {
      return undefined;
    }
    const ownerId = await this.partnerOwnerOf(keyIds[0], viewerId);
    if (!ownerId) {
      return 'not-ready';
    }
    if (ownKeyId && keyIds.some((id) => id.equals(ownKeyId))) {
      return undefined;
    }
    const row = await this.lockedEncryptionRepository.get(ownerId);
    return row?.mode === 'advanced' ? 'owner-passphrase' : 'not-ready';
  }

  /**
   * Spec §6.2: what `viewerId`'s own Locked copy of `ownerId`'s item shows, when its file `path` (the
   * owner's) is encrypted; undefined while it is plain or can't be read. Display only: reads are
   * checked by `openLockedRead`.
   */
  async getPartnerItemView(
    viewerId: string,
    ownerId: string,
    ownerName: string,
    path: string,
  ): Promise<PartnerLockedEncryptionView | undefined> {
    let keyIds: Buffer[];
    try {
      if (!(await isLockedFile(path))) {
        return undefined;
      }
      ({ keyIds } = await readHeader(path));
    } catch {
      return undefined;
    }
    const own = await this.lockedKeyRepository.read(viewerId).catch(() => null);
    const ownKeyId = own ? toKeyId(Buffer.from(own.publicKey, 'base64')) : null;
    const row = await this.lockedEncryptionRepository.get(ownerId);
    // carry-over 4: the viewer's own entry counts only while the owner shares with them now
    const live = await this.isPartner(ownerId, viewerId);
    return partnerLockedEncryptionView({
      ownerName,
      ownerMode: live ? (row?.mode ?? null) : null,
      usable: await hasUsableLockedKey(keyIds, viewerId),
      hasOwnEntry: live && !!ownKeyId && keyIds.some((id) => id.equals(ownKeyId)),
    });
  }

  /** `resetPinCode` (forgot PIN, with the password): refused while encryption is on (spec §7.5, owner). */
  async assertPinResettable(userId: string): Promise<void> {
    if (await this.isOn(userId)) {
      throw new ConflictException(
        'Locked encryption is on, so your PIN can’t be reset with your password. Use your recovery key to choose a new PIN.',
      );
    }
  }

  /**
   * A new PIN is about to be stored (`setupPinCode`, `changePinCode`). Spec §4.1: create the key pair
   * when there is no key file; spec §7.5: in PIN mode re-wrap the `pin` wrap with the new PIN. Writes
   * the key file now and returns how to put the previous one back if storing the PIN then fails.
   * Refuses (and changes nothing) when the key file can't be read or opened. The caller holds
   * `withKeyFileLock` across this and storing the PIN.
   */
  async onPinSet(userId: string, pinCode: string, currentPinCode?: string): Promise<() => Promise<void>> {
    const noop = async () => {};
    const file = await this.readKeyFile(userId);
    if (file?.mode === 'advanced') {
      // the PIN isn't a key in Advanced Security
      return noop;
    }
    const encryptionOn = await this.isOn(userId);
    if (!file && encryptionOn) {
      // never make a new key pair for someone whose files may be sealed with a lost one
      this.logger.warn(`Locked encryption is on for user ${userId} but their key file is missing`);
      return noop;
    }

    let next: LockedKeyFile;
    const privateKey = file ? await this.privateKeyOf(userId, file, currentPinCode) : null;
    if (file && privateKey) {
      try {
        next = await wrapKey(file, privateKey, 'pin', pinCode, await this.pepper());
      } finally {
        privateKey.fill(0);
      }
    } else if (!file || this.isReplaceable(file, encryptionOn)) {
      if (file) {
        this.logger.log(`Replacing the PIN-only Locked key pair of user ${userId}, which the new PIN can't open`);
      }
      next = await this.newPinKeyFile(userId, pinCode);
    } else {
      throw new ConflictException(
        'Locked encryption is on, so enter your current PIN to change it, or use your recovery key.',
      );
    }
    await this.lockedKeyRepository.write(next);
    if (next.publicKey !== file?.publicKey) {
      // owners who share with this person re-wrap to the new key pair (or drop the old one)
      await this.queuePartnerChecks(userId);
    }
    return () => this.restoreKeyFile(userId, file, next);
  }

  /**
   * The PIN was entered and the session elevated (`unlockSession`). PIN mode: unwrap the key and keep
   * it until the last PIN unlock ends (spec §4.3); create the key pair when there is none (§4.1).
   */
  async onPinVerified(userId: string, pinCode: string): Promise<void> {
    await this.withKeyFileLock(userId, () => this.onPinVerifiedLocked(userId, pinCode));
    await this.onKeyOpened(userId);
  }

  private async onPinVerifiedLocked(userId: string, pinCode: string): Promise<void> {
    const file = await this.readKeyFile(userId);
    if (file?.mode === 'advanced') {
      return;
    }
    const row = await this.lockedEncryptionRepository.get(userId);
    const decrypting = row?.status === 'decrypting';
    const until = decrypting ? null : await this.sessionRepository.getPinUnlockedUntil(userId);
    if (!decrypting && !until) {
      return;
    }

    if (!file) {
      if (row) {
        this.logger.warn(`Locked encryption is on for user ${userId} but their key file is missing`);
        return;
      }
      const { file: created, privateKey } = await this.newPinKeyPair(userId, pinCode);
      try {
        await this.lockedKeyRepository.write(created);
      } catch (error) {
        privateKey.fill(0);
        throw error;
      }
      this.load(userId, created, privateKey, until);
      await this.queuePartnerChecks(userId);
      return;
    }

    if (!decrypting && this.extend(userId, file, until!)) {
      return;
    }
    let privateKey: Buffer;
    try {
      privateKey = await unwrapKey(file, 'pin', pinCode, await this.pinUnwrapOptions(file));
    } catch (error) {
      if (error instanceof LockedPepperError) {
        throw this.pepperUnavailable(error);
      }
      if (!(error instanceof WrongSecretError)) {
        throw error;
      }
      if (!this.isReplaceable(file, !!row)) {
        this.logger.warn(`The Locked PIN of user ${userId} doesn't open their key file`);
        return;
      }
      this.logger.log(`Replacing the PIN-only Locked key pair of user ${userId}, which their PIN can't open`);
      const replaced = await this.newPinKeyPair(userId, pinCode);
      await this.lockedKeyRepository.write(replaced.file);
      this.load(userId, replaced.file, replaced.privateKey, until);
      await this.queuePartnerChecks(userId);
      return;
    }
    const upgraded = await this.pepperPinWrap(userId, file, privateKey, pinCode);
    this.load(userId, upgraded, privateKey, until, decrypting);
  }

  /**
   * A format-1 PIN wrap (made before the pepper) is rewritten as a peppered one the first time the
   * PIN opens it, so a later copy of the media root no longer holds an offline-crackable wrap. The
   * key file keeps working as it was when the write fails; nothing else depends on it.
   */
  private async pepperPinWrap(
    userId: string,
    file: LockedKeyFile,
    privateKey: Buffer,
    pinCode: string,
  ): Promise<LockedKeyFile> {
    if (!hasUnpepperedPinWrap(file)) {
      return file;
    }
    try {
      const next = await wrapKey(file, privateKey, 'pin', pinCode, await this.pepper());
      await this.lockedKeyRepository.write(next);
      this.logger.log(`Rewrote the Locked PIN wrap of user ${userId} with the server pepper`);
      return next;
    } catch (error) {
      this.logger.warn(`Could not rewrite the Locked PIN wrap of user ${userId} with the server pepper: ${error}`);
      return file;
    }
  }

  /** An elevated session's PIN expiry was extended (`refreshPinExpiry`): a PIN-mode key follows it. */
  async onPinExtended(userId: string, until: Date): Promise<void> {
    const held = this.held(userId);
    if (!held?.expiresAt || held.expiresAt >= until) {
      return;
    }
    const file = await this.readKeyFile(userId);
    if (file?.mode === 'pin') {
      this.extend(userId, file, until);
    }
  }

  /**
   * Sessions were locked or signed out. PIN mode: drop the key once no elevated session remains.
   * Never throws (it runs after locks and revocations are stored) and fails closed: when the key
   * file or the sessions can't be read, the key is dropped.
   */
  async onSessionsLocked(userId: string): Promise<void> {
    const held = this.held(userId);
    if (!held) {
      return;
    }
    let until: Date | null;
    try {
      const file = await this.readKeyFile(userId);
      if (file?.mode === 'advanced') {
        // the Advanced key (and so any partner grant on it) stays: grants end with Lock now, expiry or re-typing
        return;
      }
      until = file ? await this.sessionRepository.getPinUnlockedUntil(userId) : null;
    } catch (error) {
      this.logger.warn(`Dropping the Locked key of user ${userId}: ${(error as Error).name}`);
      this.drop(userId);
      return;
    }
    if (!until) {
      // a pinned key (turning off) stays; the holder and the workers ignore the drop
      this.drop(userId);
    } else if (held.expiresAt && until < held.expiresAt) {
      lockedKeys.load(userId, held.publicKey, held.privateKey, until);
      this.publishLoad(userId, held.publicKey.toString('base64'), held.privateKey, until);
    }
  }

  /**
   * Spec §4.3: whose PIN unlocks must end at boot, since the keys did not survive it: everyone with a
   * key file (readable or not) or a `locked_encryption` row, except a readable Advanced key file,
   * where the PIN isn't the key.
   */
  async usersWithKeyFiles(): Promise<string[]> {
    const users = new Set([
      ...(await this.lockedKeyRepository.userIds()),
      ...(await this.lockedEncryptionRepository.getAllUserIds()),
    ]);
    for (const file of await this.lockedKeyRepository.list()) {
      if (file.mode === 'advanced') {
        users.delete(file.userId);
      }
    }
    return [...users];
  }

  /**
   * Spec §7.4: the job worker finished turning encryption off (every file is plain, the row is gone).
   * The key this process kept pinned for it is released here and in the workers. Ignored while the
   * row still exists: the message only says where to look.
   */
  @OnEvent({ name: 'LockedEncryptionOff', server: true, workers: [FrameleafWorker.Api] })
  async onLockedEncryptionOff({ userId }: ArgOf<'LockedEncryptionOff'>): Promise<void> {
    if (await this.lockedEncryptionRepository.get(userId)) {
      return;
    }
    lockedKeys.pin(userId, false);
    publishLockedKey({ type: 'locked-key', action: 'unpin', userId });
    this.drop(userId);
  }

  /**
   * FL-721 (spec §9): a restore put a key file back for this person. A key loaded from the file it
   * replaces would go on reading (and its grants on serving partners) with a key that is not on disk;
   * it is dropped here and in the workers, pinned or not, so the next unlock reads the live file.
   */
  @OnEvent({ name: 'LockedKeyChanged', server: true, workers: [FrameleafWorker.Api] })
  onLockedKeyChanged({ userId }: ArgOf<'LockedKeyChanged'>): void {
    lockedKeys.pin(userId, false);
    publishLockedKey({ type: 'locked-key', action: 'unpin', userId });
    this.drop(userId);
  }

  /**
   * Spec §10 (M8): a removed account's key file goes with it, overwritten before it is unlinked, so no
   * later backup carries a PIN wrap that could be attacked offline. Their loaded key is dropped, and
   * every encrypting owner gets a sweep: the removed person may be a partner on their files, and the
   * partnership rows are already gone. Never throws; the account is removed either way.
   */
  @OnEvent({ name: 'UserDelete' })
  async onUserDelete({ id }: ArgOf<'UserDelete'>): Promise<void> {
    lockedKeys.pin(id, false);
    publishLockedKey({ type: 'locked-key', action: 'unpin', userId: id });
    this.drop(id);
    try {
      await this.withKeyFileLock(id, () => this.lockedKeyRepository.delete(id));
    } catch (error) {
      this.logger.error(`Could not delete the Locked key file of removed user ${id}: ${(error as Error).name}`);
    }
    try {
      await this.jobRepository.queue({ name: JobName.LockedSweep, data: {} });
    } catch (error) {
      this.logger.warn(
        `Could not queue the Locked sweep after removing user ${id}; the hourly sweep runs it: ${error}`,
      );
    }
  }

  // ---- Helpers ----

  private async requireRow(userId: string) {
    const row = await this.lockedEncryptionRepository.get(userId);
    if (!row) {
      throw new BadRequestException('Locked encryption is off');
    }
    return row;
  }

  /** The key file, or null when there is none. Throws when one is on disk but can't be used. */
  private async readKeyFile(userId: string): Promise<LockedKeyFile | null> {
    let file: LockedKeyFile | null;
    try {
      file = await this.lockedKeyRepository.read(userId);
    } catch {
      // never the error itself: it could quote the file
      this.logger.error(`The Locked key file of user ${userId} can't be read`);
      throw unreadableKeyFile();
    }
    if (!file && (await this.lockedKeyRepository.exists(userId))) {
      this.logger.error(`The Locked key file of user ${userId} isn't a key file for them`);
      throw unreadableKeyFile();
    }
    return file;
  }

  private async requireKeyFile(userId: string): Promise<LockedKeyFile> {
    const file = await this.readKeyFile(userId);
    if (!file) {
      throw new ConflictException('Your Locked key file is missing from this server. Restore it from a backup.');
    }
    return file;
  }

  /** Only a PIN-only key pair that encrypts nothing may be replaced (spec §4.1); never one in use. */
  private isReplaceable(file: LockedKeyFile, encryptionOn: boolean) {
    return !encryptionOn && file.mode === 'pin' && !file.encrypting;
  }

  /** The private key of `file`: a copy of the loaded one, or unwrapped with the PIN. Null if neither works. */
  private async privateKeyOf(userId: string, file: LockedKeyFile, pinCode?: string): Promise<Buffer | null> {
    const held = this.held(userId);
    if (held && held.publicKey.equals(Buffer.from(file.publicKey, 'base64'))) {
      return Buffer.from(held.privateKey);
    }
    if (!pinCode || file.mode !== 'pin') {
      return null;
    }
    try {
      return await unwrapKey(file, 'pin', pinCode, await this.pinUnwrapOptions(file));
    } catch (error) {
      if (error instanceof WrongSecretError) {
        return null;
      }
      if (error instanceof LockedPepperError) {
        throw this.pepperUnavailable(error);
      }
      throw error;
    }
  }

  private async newPinKeyPair(userId: string, pinCode: string) {
    const { publicKey, privateKey } = generateKeyPair();
    const now = new Date().toISOString();
    const user = await this.userRepository.get(userId, {});
    try {
      const file = await wrapKey(
        {
          format: FORMAT,
          userId,
          label: user?.name ?? '',
          publicKey: publicKey.toString('base64'),
          mode: 'pin',
          encrypting: false,
          createdAt: now,
          updatedAt: now,
        },
        privateKey,
        'pin',
        pinCode,
        await this.pepper(),
      );
      return { file, privateKey };
    } catch (error) {
      privateKey.fill(0);
      throw error;
    }
  }

  private async newPinKeyFile(userId: string, pinCode: string) {
    const { file, privateKey } = await this.newPinKeyPair(userId, pinCode);
    privateKey.fill(0);
    return file;
  }

  /**
   * Puts back the key file a failed change replaced, or removes the one it created, but only while
   * the file on disk is still the one this change wrote: never another change's file.
   */
  private async restoreKeyFile(userId: string, previous: LockedKeyFile | null, written: LockedKeyFile) {
    const current = await this.lockedKeyRepository.read(userId).catch(() => null);
    if (current?.publicKey !== written.publicKey || current.updatedAt !== written.updatedAt) {
      this.logger.warn(`Left the Locked key file of user ${userId} as it is: another change wrote it`);
      return;
    }
    await (previous ? this.lockedKeyRepository.write(previous) : this.lockedKeyRepository.delete(userId));
  }

  /**
   * Runs `change` after every earlier key-file change of this person has finished: in this process
   * (see `keyFileChanges`), then across processes under the per-user database lock, which the job
   * worker that finishes turning encryption off takes too (`LockedSealService`).
   */
  async withKeyFileLock<T>(userId: string, change: () => Promise<T>): Promise<T> {
    const previous = keyFileChanges.get(userId);
    const { promise, resolve } = Promise.withResolvers<void>();
    keyFileChanges.set(userId, promise);
    await previous;
    try {
      return await this.databaseRepository.withLockedKeyFileLock(userId, change);
    } finally {
      resolve();
      if (keyFileChanges.get(userId) === promise) {
        keyFileChanges.delete(userId);
      }
    }
  }

  /** Checks the Locked PIN against the account, under PIN unlock's attempt limit. */
  private async verifyPin(userId: string, pinCode: string) {
    await checkSecret(userId, async (verify) => {
      const user = await this.userRepository.getForPinCode(userId);
      if (!user.pinCode) {
        throw new BadRequestException('Set a Locked PIN first');
      }
      await verify(async () => {
        if (!(await this.cryptoRepository.compareBcrypt(pinCode, user.pinCode!))) {
          throw new UnauthorizedException('Wrong PIN code');
        }
      });
    });
  }

  /** The server's Locked pepper as `wrapKey`/`unwrapKey` options; every PIN wrap is made and opened with it. */
  /**
   * The pepper for opening this file's PIN wrap, fetched only when that wrap was made with one: a
   * format-1 PIN wrap opens without the pepper file, so a missing file must not lock it out.
   */
  private pinUnwrapOptions(file: LockedKeyFile): Promise<{ pepper?: Buffer }> {
    return file.wraps.some((wrap) => wrap.kind === 'pin' && wrap.pepper !== undefined)
      ? this.pepper()
      : Promise.resolve({});
  }

  private async pepper(): Promise<{ pepper: Buffer }> {
    try {
      return { pepper: await this.lockedKeyRepository.pepper() };
    } catch (error) {
      if (error instanceof LockedPepperFileError) {
        throw this.pepperUnavailable(error);
      }
      throw error;
    }
  }

  /**
   * A pepper the server cannot use (its file missing or damaged, or not the one a PIN wrap was made
   * with) is an operator problem, never a wrong PIN: it is logged in full, with the file's path, and
   * answered as 503 with what the person can do (an administrator restores the file; recovery keys
   * still open the key file).
   */
  private pepperUnavailable(error: LockedPepperError | LockedPepperFileError): ServiceUnavailableException {
    this.logger.error(`Locked PIN wraps can’t be opened: ${error.message}`);
    return new ServiceUnavailableException(
      'The server’s Locked pepper is missing or isn’t the one your PIN wrap was made with. An administrator must restore it from a backup; your recovery key still opens Locked.',
    );
  }

  /** Unwraps the private key with a secret, under PIN unlock's attempt limit. 401 when it doesn't open. */
  private unwrap(userId: string, file: LockedKeyFile, kind: WrapKind, secret: string): Promise<Buffer> {
    return checkSecret(
      userId,
      (verify) =>
        verify(async () => {
          try {
            return await unwrapKey(file, kind, secret, kind === 'pin' ? await this.pinUnwrapOptions(file) : {});
          } catch (error) {
            if (error instanceof WrongSecretError) {
              throw new UnauthorizedException(kind === 'pin' ? 'Wrong PIN code' : `Wrong ${secretName(kind)}`);
            }
            if (error instanceof LockedPepperError) {
              throw this.pepperUnavailable(error);
            }
            throw error;
          }
        }),
      secretName(kind),
    );
  }

  /** Stores a new Locked PIN, which ends every PIN unlock of the account; `undo` runs if it isn't stored. */
  private async setPin(userId: string, pinCode: string, undo: () => Promise<void>) {
    const verified = await this.userRepository.getForPinCode(userId);
    const hashed = await this.cryptoRepository.hashBcrypt(pinCode, SALT_ROUNDS);
    let stored = false;
    try {
      stored = await this.userRepository.setPinCodeAndLockSessions(userId, verified, hashed);
    } finally {
      if (!stored) {
        await undo();
      }
    }
    if (!stored) {
      throw new UnauthorizedException('Your PIN or password changed; try again');
    }
    this.websocketRepository.clientSend('on_session_lock', userId);
  }

  private askAgainExpiry(hours: number | null) {
    return hours ? new Date(Date.now() + hours * lockedHourMs()) : null;
  }

  private held(userId: string) {
    return lockedKeys.list().find((key) => key.userId === userId);
  }

  /** M3: a shorter ask-again time applies to the key that is open now, here and in the job workers. */
  private shorten(userId: string, file: LockedKeyFile, hours: number | null) {
    const held = this.held(userId);
    const until = this.askAgainExpiry(hours);
    if (!held || !until || !held.publicKey.equals(Buffer.from(file.publicKey, 'base64'))) {
      return;
    }
    if (!held.expiresAt || held.expiresAt > until) {
      lockedKeys.load(userId, held.publicKey, held.privateKey, until);
      this.publishLoad(userId, file.publicKey, held.privateKey, until);
    }
  }

  /** Keeps the loaded key of `file` until `until` if that is later. False when it isn't loaded. */
  private extend(userId: string, file: LockedKeyFile, until: Date): boolean {
    const held = this.held(userId);
    if (!held || !held.publicKey.equals(Buffer.from(file.publicKey, 'base64'))) {
      return false;
    }
    if (held.expiresAt && held.expiresAt < until) {
      lockedKeys.load(userId, held.publicKey, held.privateKey, until);
      this.publishLoad(userId, file.publicKey, held.privateKey, until);
    }
    // the owner's own PIN unlock: a key a handover opened is theirs now (see `handoverOpened`)
    handoverOpened.delete(userId);
    return true;
  }

  /** Hands the key to this process's holder (which then owns the buffer) and to the job workers. */
  private load(userId: string, file: LockedKeyFile, privateKey: Buffer, expiresAt: Date | null, pinned = false) {
    // the owner opening their key themselves: it is theirs now, whoever opened it before (see `handoverOpened`)
    handoverOpened.delete(userId);
    try {
      lockedKeys.load(userId, Buffer.from(file.publicKey, 'base64'), privateKey, expiresAt);
    } catch (error) {
      privateKey.fill(0);
      throw error;
    }
    this.publishLoad(userId, file.publicKey, privateKey, expiresAt);
    if (pinned) {
      lockedKeys.pin(userId, true);
      publishLockedKey({ type: 'locked-key', action: 'pin', userId });
    }
  }

  private publishLoad(userId: string, publicKey: string, privateKey: Buffer, expiresAt: Date | null) {
    publishLockedKey({
      type: 'locked-key',
      action: 'load',
      userId,
      publicKey,
      privateKey: privateKey.toString('base64'),
      expiresAt: expiresAt?.toISOString() ?? null,
      grants: lockedKeys.grantsOf(userId),
    });
  }

  /** Sends the owner's loaded key, with its current grants, to the job workers again. */
  private publishHeld(ownerId: string) {
    const held = this.held(ownerId);
    if (held) {
      this.publishLoad(ownerId, held.publicKey.toString('base64'), held.privateKey, held.expiresAt);
    }
  }

  /** Spec §6.2: the owner's encrypted Locked items are re-wrapped to their current partners. */
  private async queuePartnerRewrap(ownerId: string, partnerId: string) {
    try {
      const row = await this.lockedEncryptionRepository.get(ownerId);
      if (row && row.status !== 'decrypting') {
        await this.queueFor(ownerId, JobName.LockedRewrap);
      }
    } catch (error) {
      this.logger.error(
        `Could not queue the Locked re-wrap of user ${ownerId} for partner ${partnerId}: ${(error as Error).name}`,
      );
    }
  }

  /** This person's key pair is new, replaced or gone: owners who share with them check their entries. */
  private queuePartnerChecks(userId: string) {
    return queueLockedPartnerChecks(
      { lockedEncryption: this.lockedEncryptionRepository, job: this.jobRepository, logger: this.logger },
      userId,
    );
  }

  private drop(userId: string) {
    lockedKeys.drop(userId);
    publishLockedKey({ type: 'locked-key', action: 'drop', userId });
    handoverOpened.delete(userId);
    // the contact locked: owner keys a handover opened only for them close too
    for (const ownerId of handoverOpened.keys()) {
      this.endHandover(ownerId, userId);
    }
  }

  /** `contactId` no longer uses the owner's key; it closes if a handover opened it and no other contact remains. */
  private endHandover(ownerId: string, contactId: string) {
    const contacts = handoverOpened.get(ownerId);
    if (contacts?.delete(contactId) && contacts.size === 0) {
      handoverOpened.delete(ownerId);
      this.drop(ownerId);
    }
  }

  private async queueFor(userId: string, name: JobName.LockedUnseal | JobName.LockedRewrap) {
    const assets = await this.lockedEncryptionRepository.getLockedAssets(userId);
    const jobs = assets.filter((asset) => asset.encryptable).map(({ id }) => ({ name, data: { id } }));
    if (jobs.length > 0) {
      await this.jobRepository.queueAll(jobs);
    }
  }

  /** How many of these items' originals are gone from disk (ENOENT); other errors don't count. */
  private async countMissing(assets: LockedEncryptionAsset[]): Promise<number> {
    let count = 0;
    for (let index = 0; index < assets.length; index += COUNT_CONCURRENCY) {
      const batch = assets.slice(index, index + COUNT_CONCURRENCY);
      const gone = await Promise.all(
        batch.map(({ originalPath }) =>
          stat(originalPath)
            .then(() => false)
            .catch((error: NodeJS.ErrnoException) => error?.code === 'ENOENT'),
        ),
      );
      count += gone.filter(Boolean).length;
    }
    return count;
  }

  /** How many of these items' originals are encrypted now (they start with `FLLK`, spec §5). */
  private async countEncrypted(assets: LockedEncryptionAsset[]): Promise<number> {
    let count = 0;
    for (let index = 0; index < assets.length; index += COUNT_CONCURRENCY) {
      const batch = assets.slice(index, index + COUNT_CONCURRENCY);
      const sealed = await Promise.all(batch.map(({ originalPath }) => isLockedFile(originalPath).catch(() => false)));
      count += sealed.filter(Boolean).length;
    }
    return count;
  }
}
