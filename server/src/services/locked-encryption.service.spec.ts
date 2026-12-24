import {
  type LockedKeyFile,
  LockedPepperError,
  encryptFile,
  generateKeyPair,
  keyId,
  readHeader,
  unwrapKey,
  wrapKey,
} from '@frameleaf/locked-crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { JobName, JobStatus } from 'src/enum.js';
import { type LockedSealState } from 'src/repositories/locked-file.repository.js';
import { LockedPepperFileError } from 'src/repositories/locked-key.repository.js';
import { LockedEncryptionService, LockedKeyUnavailableException } from 'src/services/locked-encryption.service.js';
import { lockedHourMs, lockedKeys } from 'src/utils/locked-key-holder.js';
import { publishLockedKey } from 'src/utils/locked-key-ipc.js';
import { LockedKeyUnavailableError, lockedKeyHttpException, openLockedRead } from 'src/utils/locked-read.js';
import { AuthFactory } from 'test/factories/auth.factory.js';
import { ServiceMocks, getMocks, newLockedEncryptionService, newLockedSealService } from 'test/utils.js';

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return {
    ...actual,
    scrypt: (
      password: Parameters<typeof actual.scrypt>[0],
      salt: Parameters<typeof actual.scrypt>[1],
      keylen: number,
      optionsOrCallback: Parameters<typeof actual.scrypt>[3],
      callback?: Parameters<typeof actual.scrypt>[4],
    ) => {
      if (typeof optionsOrCallback === 'function') {
        actual.scrypt(password, salt, keylen, optionsOrCallback);
      } else {
        actual.scrypt(password, salt, keylen, { ...optionsOrCallback, N: 1024 }, callback!);
      }
    },
  };
});
vi.mock('src/utils/locked-key-ipc.js', () => ({ publishLockedKey: vi.fn() }));

const RECOVERY_KEY = /^FLRK(-[A-Z2-7]{4}){8}$/;
const PIN = '123456';
const PASSPHRASE = 'correct horse battery staple';
const HOUR = 60 * 60 * 1000;
/** The server-held pepper every PIN wrap is made with (M1 of the packages review). */
const PEPPER = Buffer.alloc(32, 7);

type Row = { userId: string; mode: 'pin' | 'advanced'; status: 'encrypting' | 'on' | 'decrypting' } & Record<
  string,
  unknown
>;

describe(LockedEncryptionService.name, () => {
  let sut: LockedEncryptionService;
  let mocks: ServiceMocks;
  let auth: AuthDto;
  let userId: string;
  let files: Map<string, LockedKeyFile>;
  let rows: Map<string, Row>;

  const fileOf = () => files.get(userId)!;
  const kinds = () => fileOf().wraps.map(({ kind }) => kind);

  beforeEach(() => {
    mocks = getMocks();
    sut = newLockedEncryptionService(mocks);
    auth = AuthFactory.from({ name: 'Taylor' }).session().build();
    userId = auth.user.id;
    files = new Map();
    rows = new Map();

    mocks.lockedKey.read.mockImplementation((id) => Promise.resolve(files.get(id) ?? null));
    mocks.lockedKey.exists.mockImplementation((id) => Promise.resolve(files.has(id)));
    mocks.lockedKey.write.mockImplementation((file) => {
      files.set(file.userId, structuredClone(file));
      return Promise.resolve();
    });
    mocks.lockedKey.delete.mockImplementation((id) => {
      files.delete(id);
      return Promise.resolve();
    });
    mocks.lockedKey.list.mockImplementation(() => Promise.resolve(files.values().toArray()));
    mocks.lockedEncryption.get.mockImplementation((id) => Promise.resolve(rows.get(id) as never));
    mocks.lockedEncryption.create.mockImplementation((values) => {
      const row = { askAgainHours: 72, enabledAt: new Date(), ...values } as Row;
      if (rows.has(row.userId)) {
        return Promise.reject(new Error('duplicate key value violates unique constraint "locked_encryption_pkey"'));
      }
      rows.set(row.userId, row);
      return Promise.resolve(row as never);
    });
    mocks.lockedEncryption.update.mockImplementation((id, values) => {
      const row = { ...rows.get(id)!, ...values } as Row;
      rows.set(id, row);
      return Promise.resolve(row as never);
    });
    mocks.lockedEncryption.delete.mockImplementation((id) => {
      rows.delete(id);
      return Promise.resolve();
    });
    mocks.lockedEncryption.getAllUserIds.mockImplementation(() => Promise.resolve(rows.keys().toArray()));
    mocks.lockedKey.userIds.mockImplementation(() => Promise.resolve(files.keys().toArray()));
    mocks.lockedKey.pepper.mockResolvedValue(PEPPER);
    mocks.lockedEncryption.getLockedAssets.mockResolvedValue([]);
    mocks.lockedEncryption.getUnlockedCareAssetIds.mockResolvedValue([]);
    mocks.user.getForPinCode.mockImplementation(() =>
      Promise.resolve({ pinCode: `${PIN} (hashed)`, password: 'password (hashed)' }),
    );
    mocks.user.get.mockResolvedValue({ name: 'Taylor' } as never);
    mocks.user.setPinCodeAndLockSessions.mockResolvedValue(true);
    mocks.crypto.compareBcrypt.mockImplementation((input, hash) =>
      Promise.resolve(`${String(input)} (hashed)` === hash),
    );
    mocks.session.getPinUnlockedUntil.mockResolvedValue(new Date(Date.now() + HOUR));
    mocks.session.lockAll.mockResolvedValue();
    vi.mocked(publishLockedKey).mockClear();
  });

  afterEach(() => {
    lockedKeys.clear();
    vi.useRealTimers();
  });

  const enablePin = () => sut.enable(auth, { mode: 'pin', pinCode: PIN });
  const enableAdvanced = () => sut.enable(auth, { mode: 'advanced', pinCode: PIN, passphrase: PASSPHRASE });

  describe('enable', () => {
    it('enable(pin) writes a key file with pin+recovery wraps, inserts status encrypting, loads the key, queues LockedSweep and returns an FLRK recovery key', async () => {
      const { recoveryKey } = await enablePin();

      expect(recoveryKey).toMatch(RECOVERY_KEY);
      expect(kinds().toSorted()).toEqual(['pin', 'recovery']);
      expect(fileOf()).toMatchObject({ userId, mode: 'pin', encrypting: true, label: 'Taylor' });
      expect(rows.get(userId)).toMatchObject({ mode: 'pin', status: 'encrypting' });
      expect(lockedKeys.has(userId)).toBe(true);
      expect(publishLockedKey).toHaveBeenCalledWith(expect.objectContaining({ action: 'load', userId }));
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.LockedSweep, data: { userId } });
      // both wraps open the same key
      const viaPin = await unwrapKey(fileOf(), 'pin', PIN, { pepper: PEPPER });
      const viaRecovery = await unwrapKey(fileOf(), 'recovery', recoveryKey);
      expect(viaPin.equals(viaRecovery)).toBe(true);
    });

    it('enable(pin) makes a format-2 PIN wrap that needs the server pepper, so a copy of the key file alone is not enough', async () => {
      await enablePin();
      expect(fileOf().format).toBe('frameleaf-locked-key/2');
      expect(fileOf().wraps.find(({ kind }) => kind === 'pin')).toMatchObject({ pepper: { kdf: 'hkdf-sha256' } });
      await expect(unwrapKey(fileOf(), 'pin', PIN)).rejects.toBeInstanceOf(LockedPepperError);
      await expect(unwrapKey(fileOf(), 'pin', PIN, { pepper: Buffer.alloc(32, 8) })).rejects.toBeInstanceOf(
        LockedPepperError,
      );
      await expect(unwrapKey(fileOf(), 'pin', PIN, { pepper: PEPPER })).resolves.toHaveLength(32);
    });

    it('enable(pin) from a session that is not PIN-unlocked leaves the key closed (sealing needs only the public key)', async () => {
      mocks.session.getPinUnlockedUntil.mockResolvedValue(null);
      await enablePin();
      expect(lockedKeys.has(userId)).toBe(false);
      expect(publishLockedKey).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'load' }));
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.LockedSweep, data: { userId } });
    });

    it('enable(advanced) writes passphrase+recovery wraps and no pin wrap', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-10-31T12:00:00.000Z'));
      await enableAdvanced();

      expect(kinds().toSorted()).toEqual(['passphrase', 'recovery']);
      expect(fileOf().mode).toBe('advanced');
      expect(lockedKeys.expiresAt(userId)).toEqual(new Date('2026-11-03T12:00:00.000Z'));
    });

    it('enable rejects a passphrase shorter than 12 characters (400)', async () => {
      await expect(sut.enable(auth, { mode: 'advanced', pinCode: PIN, passphrase: 'too short' })).rejects.toThrow(
        BadRequestException,
      );
      expect(files.size).toBe(0);
    });

    it('enable rejects a wrong PIN (401) and loads nothing', async () => {
      await expect(sut.enable(auth, { mode: 'pin', pinCode: '000000' })).rejects.toThrow(UnauthorizedException);
      expect(files.size).toBe(0);
      expect(rows.size).toBe(0);
      expect(lockedKeys.has(userId)).toBe(false);
      expect(publishLockedKey).not.toHaveBeenCalled();
    });

    it('never overwrites a key file that exists but cannot be read', async () => {
      mocks.lockedKey.exists.mockResolvedValue(true);

      await expect(enablePin()).rejects.toThrow(ConflictException);
      expect(mocks.lockedKey.write).not.toHaveBeenCalled();
      expect(mocks.lockedEncryption.create).not.toHaveBeenCalled();
    });

    it('refuses when it is already on', async () => {
      await enablePin();
      await expect(enablePin()).rejects.toThrow(ConflictException);
    });

    it('keeps an existing PIN-only key pair, which partners may already use', async () => {
      const undo = await sut.onPinSet(userId, PIN);
      expect(undo).toBeTypeOf('function');
      const before = fileOf().publicKey;

      await enablePin();

      expect(fileOf().publicKey).toBe(before);
      expect(fileOf().encrypting).toBe(true);
    });

    it('writes no key file when the row cannot be stored', async () => {
      mocks.lockedEncryption.create.mockRejectedValue(new Error('db down'));
      await expect(enablePin()).rejects.toThrow('db down');
      expect(files.size).toBe(0);
      expect(lockedKeys.has(userId)).toBe(false);
    });
  });

  describe('one key-file change at a time (fix round 1)', () => {
    it('two enables at once leave exactly one key file, matching the row, and the second gets 409', async () => {
      const results = await Promise.allSettled([enablePin(), enablePin()]);

      const fulfilled = results.filter((result) => result.status === 'fulfilled');
      const rejected = results.filter((result) => result.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(ConflictException);
      expect(mocks.lockedKey.write).toHaveBeenCalledTimes(1);
      expect(mocks.lockedKey.delete).not.toHaveBeenCalled();
      expect(rows.get(userId)).toMatchObject({ mode: 'pin', status: 'encrypting' });
      expect(fileOf()).toMatchObject({ mode: 'pin', encrypting: true });
      // the recovery key the winner returned opens the file on disk, which is the loaded key
      const { recoveryKey } = (fulfilled[0] as PromiseFulfilledResult<{ recoveryKey: string }>).value;
      await expect(unwrapKey(fileOf(), 'recovery', recoveryKey)).resolves.toHaveLength(32);
      expect(lockedKeys.list()[0].publicKey.toString('base64')).toBe(fileOf().publicKey);
    }, 30_000);

    it('a second enable whose claim loses the race gets 409 and writes nothing', async () => {
      // the row appears between the "already on" check and the insert (another server process)
      mocks.lockedEncryption.get.mockResolvedValueOnce(undefined);
      rows.set(userId, { userId, mode: 'advanced', status: 'encrypting' });
      await expect(enablePin()).rejects.toThrow(ConflictException);
      expect(mocks.lockedKey.write).not.toHaveBeenCalled();
      expect(rows.get(userId)!.mode).toBe('advanced');
    });

    it('removes only its own claim when the key file cannot be written', async () => {
      mocks.lockedKey.write.mockRejectedValueOnce(new Error('ENOSPC'));
      await expect(enablePin()).rejects.toThrow('ENOSPC');
      expect(rows.size).toBe(0);
      expect(mocks.lockedKey.delete).not.toHaveBeenCalled();
      expect(lockedKeys.has(userId)).toBe(false);
    });

    it('a wrap that fails after the claim leaves no row and no key file, and a retry succeeds', async () => {
      const crypto = await import('@frameleaf/locked-crypto');
      const wrap = vi.spyOn(crypto, 'wrapKey').mockRejectedValueOnce(new Error('scrypt: memory limit exceeded'));

      await expect(enablePin()).rejects.toThrow('scrypt');
      expect(rows.size).toBe(0);
      expect(files.size).toBe(0);
      expect(mocks.lockedKey.write).not.toHaveBeenCalled();
      expect(lockedKeys.has(userId)).toBe(false);

      wrap.mockRestore();
      const { recoveryKey } = await enablePin();
      expect(rows.get(userId)).toMatchObject({ status: 'encrypting' });
      await expect(unwrapKey(fileOf(), 'recovery', recoveryKey)).resolves.toHaveLength(32);
    }, 20_000);

    it('a new recovery key and a passphrase change at once both survive', async () => {
      await enableAdvanced();
      const [{ recoveryKey }] = await Promise.all([
        sut.newRecoveryKey(auth, { secret: PASSPHRASE }),
        sut.update(auth, { currentSecret: PASSPHRASE, newPassphrase: 'a brand new passphrase' }),
      ]);
      await expect(unwrapKey(fileOf(), 'recovery', recoveryKey)).resolves.toHaveLength(32);
      await expect(unwrapKey(fileOf(), 'passphrase', 'a brand new passphrase')).resolves.toHaveLength(32);
    }, 30_000);

    it('two first PIN unlocks at once create one key pair', async () => {
      await Promise.all([sut.onPinVerified(userId, PIN), sut.onPinVerified(userId, PIN)]);
      expect(mocks.lockedKey.write).toHaveBeenCalledTimes(1);
      expect(lockedKeys.list()[0].publicKey.toString('base64')).toBe(fileOf().publicKey);
    }, 20_000);

    it('an undo never touches a key file another change wrote', async () => {
      const undo = await sut.withKeyFileLock(userId, () => sut.onPinSet(userId, PIN));
      const ours = structuredClone(fileOf());
      files.set(userId, { ...ours, publicKey: Buffer.alloc(32, 9).toString('base64') });
      const theirs = structuredClone(fileOf());

      await undo();

      expect(fileOf()).toEqual(theirs);
      expect(mocks.lockedKey.delete).not.toHaveBeenCalled();
    });
  });

  describe('key-file changes across processes (Task 5, Ruling 12)', () => {
    it('every key-file change also holds the per-user database lock', async () => {
      let inside = false;
      mocks.database.withLockedKeyFileLock.mockImplementation(async (id, fn) => {
        expect(id).toBe(userId);
        inside = true;
        try {
          return await fn();
        } finally {
          inside = false;
        }
      });
      mocks.lockedKey.write.mockImplementation((file) => {
        expect(inside).toBe(true);
        files.set(file.userId, structuredClone(file));
        return Promise.resolve();
      });

      await enablePin();

      expect(mocks.database.withLockedKeyFileLock).toHaveBeenCalledTimes(1);
      expect(mocks.lockedKey.write).toHaveBeenCalled();
    });

    it('the worker finishing turn-off releases the pinned key in the API process once the row is gone', async () => {
      await enablePin();
      await sut.disable(auth, { pinCode: PIN });
      expect(lockedKeys.has(userId)).toBe(true);
      vi.mocked(publishLockedKey).mockClear();

      // still turning off: ignored
      await sut.onLockedEncryptionOff({ userId });
      expect(lockedKeys.has(userId)).toBe(true);

      rows.delete(userId);
      await sut.onLockedEncryptionOff({ userId });

      expect(lockedKeys.has(userId)).toBe(false);
      expect(lockedKeys.pinnedUsers()).not.toContain(userId);
      expect(publishLockedKey).toHaveBeenCalledWith({ type: 'locked-key', action: 'unpin', userId });
      expect(publishLockedKey).toHaveBeenCalledWith({ type: 'locked-key', action: 'drop', userId });
    });
  });

  describe('a restore changed a key file (FL-721 backups)', () => {
    it('drops the loaded key, pinned or not, with its grants, here and in the workers', async () => {
      await enablePin();
      await sut.disable(auth, { pinCode: PIN });
      lockedKeys.grant('partner-1', userId);
      expect(lockedKeys.has(userId)).toBe(true);
      vi.mocked(publishLockedKey).mockClear();

      sut.onLockedKeyChanged({ userId });

      expect(lockedKeys.has(userId)).toBe(false);
      expect(lockedKeys.pinnedUsers()).not.toContain(userId);
      expect(lockedKeys.canRead('partner-1', userId)).toBe(false);
      expect(publishLockedKey).toHaveBeenCalledWith({ type: 'locked-key', action: 'unpin', userId });
      expect(publishLockedKey).toHaveBeenCalledWith({ type: 'locked-key', action: 'drop', userId });
    });
  });

  describe('queue failures after the change is stored (fix round 1)', () => {
    it('enable returns the recovery key when queueing the sweep fails, and logs it', async () => {
      mocks.job.queue.mockRejectedValue(new Error('redis down'));
      const { recoveryKey } = await enablePin();
      expect(recoveryKey).toMatch(RECOVERY_KEY);
      expect(rows.get(userId)!.status).toBe('encrypting');
      await expect(unwrapKey(fileOf(), 'recovery', recoveryKey)).resolves.toHaveLength(32);
      expect(mocks.logger.error).toHaveBeenCalledWith(expect.stringContaining('Locked sweep'));
    });

    it('a mode switch is saved when queueing the re-wrap fails, and PUT {mode} queues it again', async () => {
      await enablePin();
      mocks.lockedEncryption.getLockedAssets.mockResolvedValue([
        { id: 'asset-1', originalPath: '/a', encryptable: true, pendingUnlockAt: null },
      ]);
      mocks.job.queueAll.mockRejectedValueOnce(new Error('redis down'));

      await expect(
        sut.update(auth, { mode: 'advanced', currentSecret: PIN, newPassphrase: PASSPHRASE }),
      ).resolves.toBeUndefined();
      expect(fileOf().mode).toBe('advanced');
      expect(rows.get(userId)!.mode).toBe('advanced');
      expect(mocks.logger.error).toHaveBeenCalledWith(expect.stringContaining('re-wrap'));

      mocks.job.queueAll.mockClear();
      await sut.update(auth, { mode: 'advanced' });
      expect(mocks.job.queueAll).toHaveBeenCalledWith([{ name: JobName.LockedRewrap, data: { id: 'asset-1' } }]);
    }, 30_000);

    it('a new recovery key is returned when recording its date fails, since the old one no longer opens the file', async () => {
      await enableAdvanced();
      mocks.lockedEncryption.update.mockRejectedValueOnce(new Error('db down'));

      const { recoveryKey } = await sut.newRecoveryKey(auth, { secret: PASSPHRASE });

      expect(recoveryKey).toMatch(RECOVERY_KEY);
      await expect(unwrapKey(fileOf(), 'recovery', recoveryKey)).resolves.toHaveLength(32);
      expect(mocks.logger.error).toHaveBeenCalledWith(expect.stringContaining('recovery key date'));
    }, 30_000);

    it('puts the key file back when the new mode cannot be stored', async () => {
      await enablePin();
      const before = structuredClone(fileOf());
      mocks.lockedEncryption.update.mockRejectedValueOnce(new Error('db down'));
      await expect(
        sut.update(auth, { mode: 'advanced', currentSecret: PIN, newPassphrase: PASSPHRASE }),
      ).rejects.toThrow('db down');
      expect(fileOf()).toEqual(before);
    }, 30_000);
  });

  describe('unlock', () => {
    it('unlock with a wrong passphrase is limited after 5 tries', async () => {
      await enableAdvanced();
      lockedKeys.clear();
      for (let attempt = 0; attempt < 5; attempt++) {
        await expect(sut.unlock(auth, { passphrase: 'not the passphrase' })).rejects.toThrow('Wrong passphrase');
      }
      // even the right one is refused now, and nothing is loaded
      await expect(sut.unlock(auth, { passphrase: PASSPHRASE })).rejects.toThrow('Too many failed');
      expect(lockedKeys.has(userId)).toBe(false);
    }, 30_000);

    it('unlock loads the key with expiresAt = now + askAgainHours, and null when askAgainHours is null', async () => {
      await enableAdvanced();
      lockedKeys.clear();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-10-31T12:00:00.000Z'));
      rows.set(userId, { ...rows.get(userId)!, askAgainHours: 8 });

      await sut.unlock(auth, { passphrase: PASSPHRASE });
      expect(lockedKeys.expiresAt(userId)).toEqual(new Date('2026-10-31T20:00:00.000Z'));

      rows.set(userId, { ...rows.get(userId)!, askAgainHours: null });
      await sut.unlock(auth, { passphrase: PASSPHRASE });
      expect(lockedKeys.has(userId)).toBe(true);
      expect(lockedKeys.expiresAt(userId)).toBeNull();
    }, 20_000);

    it('refuses in PIN mode', async () => {
      await enablePin();
      await expect(sut.unlock(auth, { passphrase: PASSPHRASE })).rejects.toThrow(BadRequestException);
    });
  });

  describe('lock', () => {
    it('lock drops the key and is refused while status is decrypting', async () => {
      await enableAdvanced();
      await sut.lock(auth);
      expect(lockedKeys.has(userId)).toBe(false);
      expect(publishLockedKey).toHaveBeenCalledWith({ type: 'locked-key', action: 'drop', userId });

      rows.set(userId, { ...rows.get(userId)!, status: 'decrypting' });
      await expect(sut.lock(auth)).rejects.toThrow(ConflictException);
    });

    it('also ends the PIN unlocks in PIN mode', async () => {
      await enablePin();
      await sut.lock(auth);
      expect(lockedKeys.has(userId)).toBe(false);
      expect(mocks.session.lockAll).toHaveBeenCalledWith(userId);
      expect(mocks.websocket.clientSend).toHaveBeenCalledWith('on_session_lock', userId);
    });
  });

  describe('update', () => {
    it("update(mode:'advanced') replaces the pin wrap with a passphrase wrap and queues LockedRewrap for every asset in the set", async () => {
      await enablePin();
      mocks.lockedEncryption.getLockedAssets.mockResolvedValue([
        { id: 'asset-1', originalPath: '/a', encryptable: true, pendingUnlockAt: null },
        { id: 'asset-2', originalPath: '/b', encryptable: true, pendingUnlockAt: null },
        { id: 'external', originalPath: '/c', encryptable: false, pendingUnlockAt: null },
      ]);

      await sut.update(auth, { mode: 'advanced', currentSecret: PIN, newPassphrase: PASSPHRASE });

      expect(kinds().toSorted()).toEqual(['passphrase', 'recovery']);
      expect(fileOf().mode).toBe('advanced');
      expect(rows.get(userId)!.mode).toBe('advanced');
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.LockedRewrap, data: { id: 'asset-1' } },
        { name: JobName.LockedRewrap, data: { id: 'asset-2' } },
      ]);
      await expect(unwrapKey(fileOf(), 'passphrase', PASSPHRASE)).resolves.toHaveLength(32);
    }, 20_000);

    it('needs the current secret to switch', async () => {
      await enablePin();
      await expect(sut.update(auth, { mode: 'advanced', newPassphrase: PASSPHRASE })).rejects.toThrow(
        BadRequestException,
      );
      await expect(
        sut.update(auth, { mode: 'advanced', currentSecret: '000000', newPassphrase: PASSPHRASE }),
      ).rejects.toThrow(UnauthorizedException);
      expect(fileOf().mode).toBe('pin');
    }, 20_000);

    it('changes only the ask-again time without a secret', async () => {
      await enableAdvanced();
      await sut.update(auth, { askAgainHours: 24 });
      expect(rows.get(userId)!.askAgainHours).toBe(24);
    });

    it('a shorter ask-again time shortens the open key now and tells the workers (M3)', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-10-31T12:00:00.000Z'));
      await enableAdvanced();
      await sut.lock(auth);
      await sut.unlock(auth, { passphrase: PASSPHRASE });
      expect(lockedKeys.expiresAt(userId)).toEqual(new Date('2026-11-03T12:00:00.000Z'));
      vi.mocked(publishLockedKey).mockClear();

      await sut.update(auth, { askAgainHours: 8 });

      expect(lockedKeys.expiresAt(userId)).toEqual(new Date('2026-10-31T20:00:00.000Z'));
      expect(publishLockedKey).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'load', userId, expiresAt: '2026-10-31T20:00:00.000Z' }),
      );
      vi.useRealTimers();
    }, 30_000);

    it('a longer ask-again time, or only after a restart, needs an unlocked session or the current secret (M3)', async () => {
      await enableAdvanced();
      await sut.update(auth, { askAgainHours: 8 });

      await expect(sut.update(auth, { askAgainHours: 24 })).rejects.toThrow(ForbiddenException);
      await expect(sut.update(auth, { askAgainHours: null })).rejects.toThrow(ForbiddenException);
      await expect(sut.update(auth, { askAgainHours: null, currentSecret: 'not the passphrase' })).rejects.toThrow(
        UnauthorizedException,
      );
      expect(rows.get(userId)!.askAgainHours).toBe(8);

      await sut.update(auth, { askAgainHours: null, currentSecret: PASSPHRASE });
      expect(rows.get(userId)!.askAgainHours).toBeNull();
      const elevated = { ...auth, session: { ...auth.session!, hasElevatedPermission: true } };
      await sut.update(elevated, { askAgainHours: 24 });
      expect(rows.get(userId)!.askAgainHours).toBe(24);
    }, 60_000);
  });

  describe('recover', () => {
    it('recover with a good recovery key sets a new PIN through setPinCodeAndLockSessions and re-wraps', async () => {
      const { recoveryKey } = await enablePin();

      await sut.recover(auth, { recoveryKey, newPinCode: '654321' });

      expect(mocks.user.setPinCodeAndLockSessions).toHaveBeenCalledWith(
        userId,
        { pinCode: `${PIN} (hashed)`, password: 'password (hashed)' },
        '654321 (hashed)',
      );
      await expect(unwrapKey(fileOf(), 'pin', '654321', { pepper: PEPPER })).resolves.toHaveLength(32);
      expect(mocks.websocket.clientSend).toHaveBeenCalledWith('on_session_lock', userId);
    }, 20_000);

    it('puts the key file back when the new PIN is not stored', async () => {
      const { recoveryKey } = await enablePin();
      const before = structuredClone(fileOf());
      mocks.user.setPinCodeAndLockSessions.mockResolvedValue(false);

      await expect(sut.recover(auth, { recoveryKey, newPinCode: '654321' })).rejects.toThrow(UnauthorizedException);
      expect(fileOf()).toEqual(before);
    }, 20_000);

    it('refuses a wrong recovery key (401)', async () => {
      await enablePin();
      await expect(
        sut.recover(auth, { recoveryKey: 'FLRK-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA', newPinCode: '654321' }),
      ).rejects.toThrow(UnauthorizedException);
      expect(mocks.user.setPinCodeAndLockSessions).not.toHaveBeenCalled();
    });
  });

  describe('disable', () => {
    it('disable sets status decrypting, pins the key and queues LockedUnseal for every sealed asset', async () => {
      await enableAdvanced();
      lockedKeys.clear();
      mocks.lockedEncryption.getLockedAssets.mockResolvedValue([
        { id: 'asset-1', originalPath: '/a', encryptable: true, pendingUnlockAt: null },
        { id: 'external', originalPath: '/c', encryptable: false, pendingUnlockAt: null },
      ]);

      await sut.disable(auth, { passphrase: PASSPHRASE });

      expect(rows.get(userId)!.status).toBe('decrypting');
      expect(lockedKeys.has(userId)).toBe(true);
      expect(lockedKeys.pinnedUsers()).toContain(userId);
      expect(publishLockedKey).toHaveBeenCalledWith({ type: 'locked-key', action: 'pin', userId });
      expect(mocks.job.queueAll).toHaveBeenCalledWith([{ name: JobName.LockedUnseal, data: { id: 'asset-1' } }]);
      // pinned: Lock now and expiry keep it
      lockedKeys.drop(userId);
      expect(lockedKeys.has(userId)).toBe(true);
    }, 20_000);

    it('refuses a wrong PIN and changes nothing', async () => {
      await enablePin();
      await expect(sut.disable(auth, { pinCode: '000000' })).rejects.toThrow(UnauthorizedException);
      expect(rows.get(userId)!.status).toBe('encrypting');
    });
  });

  describe('getStatus', () => {
    it('the recovery key never appears in the status response', async () => {
      const { recoveryKey } = await enablePin();
      const media = await fs.mkdtemp(join(tmpdir(), 'locked-status-'));
      try {
        await fs.writeFile(join(media, 'sealed'), 'FLLK....');
        await fs.writeFile(join(media, 'plain'), 'JPEG....');
        mocks.lockedEncryption.getLockedAssets.mockResolvedValue([
          { id: 'a', originalPath: join(media, 'sealed'), encryptable: true, pendingUnlockAt: null },
          { id: 'b', originalPath: join(media, 'plain'), encryptable: true, pendingUnlockAt: null },
          { id: 'c', originalPath: join(media, 'missing'), encryptable: true, pendingUnlockAt: null },
          { id: 'd', originalPath: '/external', encryptable: false, pendingUnlockAt: null },
        ]);

        const status = await sut.getStatus(auth);

        expect(status).toMatchObject({
          enabled: true,
          mode: 'pin',
          status: 'encrypting',
          keyLoaded: true,
          progress: { done: 1, total: 3 },
          counts: { encrypted: 1, notEncryptable: 1 },
        });
        expect(JSON.stringify(status)).not.toContain(recoveryKey);
        expect(JSON.stringify(status)).not.toContain(recoveryKey.replaceAll('-', ''));
      } finally {
        await fs.rm(media, { recursive: true, force: true });
      }
    });

    it('counts items whose original is missing while turning off or unlocking waits on them (N5)', async () => {
      await enablePin();
      const media = await fs.mkdtemp(join(tmpdir(), 'locked-status-'));
      try {
        await fs.writeFile(join(media, 'sealed'), 'FLLK....');
        const lockedAssets = [
          { id: 'a', originalPath: join(media, 'sealed'), encryptable: true, pendingUnlockAt: null },
          { id: 'b', originalPath: join(media, 'gone-1'), encryptable: true, pendingUnlockAt: null },
          { id: 'c', originalPath: join(media, 'gone-2'), encryptable: true, pendingUnlockAt: new Date() },
          { id: 'd', originalPath: '/external/gone', encryptable: false, pendingUnlockAt: null },
        ];
        mocks.lockedEncryption.getLockedAssets.mockResolvedValue(lockedAssets);

        // encrypting: only the pending unlock waits on its missing file
        await expect(sut.getStatus(auth)).resolves.toMatchObject({ counts: { missing: 1 } });

        rows.set(userId, { ...rows.get(userId)!, status: 'decrypting' });
        await expect(sut.getStatus(auth)).resolves.toMatchObject({ counts: { missing: 2 } });
      } finally {
        await fs.rm(media, { recursive: true, force: true });
      }
    });

    it('counts Locked items shared by a partner whose files stay unencrypted (I3)', async () => {
      await enablePin();
      rows.set(userId, { ...rows.get(userId)!, status: 'on' });
      mocks.lockedEncryption.countPlainPartnerCopies.mockResolvedValue(40);

      await expect(sut.getStatus(auth)).resolves.toMatchObject({
        status: 'on',
        counts: { encrypted: 0, notEncryptable: 0, sharedNotEncrypted: 40 },
      });
      expect(mocks.lockedEncryption.countPlainPartnerCopies).toHaveBeenCalledWith(userId);
    });

    it('never counts partner copies while encryption is off', async () => {
      const status = await sut.getStatus(auth);
      expect(status.counts.sharedNotEncrypted).toBeUndefined();
      expect(mocks.lockedEncryption.countPlainPartnerCopies).not.toHaveBeenCalled();
    });

    it('reports off with the default ask-again time', async () => {
      await expect(sut.getStatus(auth)).resolves.toMatchObject({
        enabled: false,
        mode: null,
        status: null,
        keyLoaded: false,
        askAgainHours: 72,
        progress: null,
      });
    });
  });

  describe('onUserDelete (M8)', () => {
    it('deletes the removed person’s key file, drops their key and checks every encrypting owner', async () => {
      await enablePin();
      expect(lockedKeys.has(userId)).toBe(true);
      mocks.job.queue.mockClear();

      await sut.onUserDelete({ id: userId } as never);

      expect(mocks.lockedKey.delete).toHaveBeenCalledWith(userId);
      expect(files.has(userId)).toBe(false);
      expect(lockedKeys.has(userId)).toBe(false);
      // their key may be on others' files as a partner's: every owner's sweep re-wraps without it
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.LockedSweep, data: {} });
    });

    it('never throws when the key file can’t be removed', async () => {
      await enablePin();
      mocks.lockedKey.delete.mockRejectedValueOnce(new Error('EACCES'));
      await expect(sut.onUserDelete({ id: userId } as never)).resolves.toBeUndefined();
      expect(mocks.logger.error).toHaveBeenCalledWith(expect.stringContaining('key file'));
    });
  });

  describe('PIN hooks', () => {
    it('onPinSet creates a PIN-only key pair when there is no key file (spec §4.1), with no row', async () => {
      await sut.onPinSet(userId, PIN);
      expect(fileOf()).toMatchObject({ mode: 'pin', encrypting: false });
      expect(kinds()).toEqual(['pin']);
      expect(rows.size).toBe(0);
    });

    it('onPinSet re-wraps the pin wrap with the new PIN in PIN mode, keeping the key pair', async () => {
      await enablePin();
      const before = fileOf().publicKey;
      lockedKeys.clear();

      const undo = await sut.onPinSet(userId, '654321', PIN);

      expect(fileOf().publicKey).toBe(before);
      await expect(unwrapKey(fileOf(), 'pin', '654321', { pepper: PEPPER })).resolves.toHaveLength(32);
      await undo();
      await expect(unwrapKey(fileOf(), 'pin', PIN, { pepper: PEPPER })).resolves.toHaveLength(32);
    }, 20_000);

    it('onPinSet refuses while encryption is on and neither the old PIN nor a loaded key opens the file', async () => {
      await enablePin();
      lockedKeys.clear();
      await expect(sut.onPinSet(userId, '654321')).rejects.toThrow(ConflictException);
      await expect(unwrapKey(fileOf(), 'pin', PIN, { pepper: PEPPER })).resolves.toHaveLength(32);
    });

    it('onPinSet changes nothing in Advanced Security', async () => {
      await enableAdvanced();
      mocks.lockedKey.write.mockClear();
      await sut.onPinSet(userId, '654321');
      expect(mocks.lockedKey.write).not.toHaveBeenCalled();
    });

    it('onPinSet never replaces a key file that exists but cannot be read', async () => {
      mocks.lockedKey.read.mockRejectedValue(new SyntaxError('Unexpected token'));
      mocks.lockedKey.exists.mockResolvedValue(true);
      await expect(sut.onPinSet(userId, PIN)).rejects.toThrow(ConflictException);
      expect(mocks.lockedKey.write).not.toHaveBeenCalled();
    });

    it('onPinVerified loads a PIN-mode key until the last PIN unlock ends', async () => {
      await enablePin();
      lockedKeys.clear();
      const until = new Date(Date.now() + HOUR);
      mocks.session.getPinUnlockedUntil.mockResolvedValue(until);

      await sut.onPinVerified(userId, PIN);

      expect(lockedKeys.expiresAt(userId)).toEqual(until);
    });

    it('onPinVerified opens a format-1 key file (no pepper) and rewrites its PIN wrap with the pepper', async () => {
      const { publicKey, privateKey } = generateKeyPair();
      const legacy = await wrapKey(
        {
          format: 'frameleaf-locked-key/1',
          userId,
          label: 'Taylor',
          publicKey: publicKey.toString('base64'),
          mode: 'pin',
          encrypting: false,
          createdAt: '2026-10-31T00:00:00.000Z',
          updatedAt: '2026-10-31T00:00:00.000Z',
        },
        privateKey,
        'pin',
        PIN,
      );
      files.set(userId, legacy);
      const until = new Date(Date.now() + HOUR);
      mocks.session.getPinUnlockedUntil.mockResolvedValue(until);

      await sut.onPinVerified(userId, PIN);

      expect(lockedKeys.expiresAt(userId)).toEqual(until);
      expect(fileOf()).toMatchObject({ format: 'frameleaf-locked-key/2', publicKey: legacy.publicKey });
      expect(fileOf().wraps.find(({ kind }) => kind === 'pin')).toMatchObject({ pepper: { kdf: 'hkdf-sha256' } });
      await expect(unwrapKey(fileOf(), 'pin', PIN)).rejects.toBeInstanceOf(LockedPepperError);
      await expect(unwrapKey(fileOf(), 'pin', PIN, { pepper: PEPPER })).resolves.toEqual(privateKey);
      // a second unlock finds nothing to rewrite
      mocks.lockedKey.write.mockClear();
      lockedKeys.clear();
      await sut.onPinVerified(userId, PIN);
      expect(mocks.lockedKey.write).not.toHaveBeenCalled();
    });

    it('onPinVerified keeps a format-1 key file as it is when the peppered rewrite cannot be written', async () => {
      const { publicKey, privateKey } = generateKeyPair();
      const legacy = await wrapKey(
        {
          format: 'frameleaf-locked-key/1',
          userId,
          label: 'Taylor',
          publicKey: publicKey.toString('base64'),
          mode: 'pin',
          encrypting: false,
          createdAt: '2026-10-31T00:00:00.000Z',
          updatedAt: '2026-10-31T00:00:00.000Z',
        },
        privateKey,
        'pin',
        PIN,
      );
      files.set(userId, legacy);
      mocks.lockedKey.write.mockRejectedValueOnce(new Error('EROFS'));
      mocks.session.getPinUnlockedUntil.mockResolvedValue(new Date(Date.now() + HOUR));

      await sut.onPinVerified(userId, PIN);

      expect(lockedKeys.has(userId)).toBe(true);
      expect(fileOf()).toEqual(legacy);
      expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining('pepper'));
    });

    it('onPinVerified reports a lost pepper file as 503 with what to do, logged in full for the operator', async () => {
      await enablePin();
      lockedKeys.clear();
      mocks.lockedKey.write.mockClear();
      mocks.lockedKey.pepper.mockRejectedValue(
        new LockedPepperFileError('The Locked pepper file /identity/locked-pin-pepper.key is missing', 'missing'),
      );

      const unlock = sut.onPinVerified(userId, PIN);

      await expect(unlock).rejects.toBeInstanceOf(ServiceUnavailableException);
      await expect(unlock).rejects.toThrow(/administrator must restore it from a backup/);
      expect(lockedKeys.has(userId)).toBe(false);
      // the key pair is kept: this is not a PIN that does not open it
      expect(mocks.lockedKey.write).not.toHaveBeenCalled();
      expect(mocks.logger.error).toHaveBeenCalledWith(
        expect.stringContaining('/identity/locked-pin-pepper.key is missing'),
      );
    });

    it('a pepper that is not the one the PIN wrap was made with is 503, never a wrong PIN or a replaced key pair', async () => {
      await enablePin();
      lockedKeys.clear();
      mocks.lockedKey.write.mockClear();
      mocks.lockedKey.pepper.mockResolvedValue(Buffer.alloc(32, 8));

      await expect(sut.onPinVerified(userId, PIN)).rejects.toBeInstanceOf(ServiceUnavailableException);
      await expect(sut.onPinSet(userId, '654321', PIN)).rejects.toBeInstanceOf(ServiceUnavailableException);
      await expect(
        sut.update(auth, { mode: 'advanced', currentSecret: PIN, newPassphrase: PASSPHRASE }),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(lockedKeys.has(userId)).toBe(false);
      expect(mocks.lockedKey.write).not.toHaveBeenCalled();
      expect(fileOf().mode).toBe('pin');
      expect(mocks.logger.error).toHaveBeenCalledWith(expect.stringContaining('pepper'));
      // the right pepper, restored, opens it again
      mocks.lockedKey.pepper.mockResolvedValue(PEPPER);
      await sut.onPinVerified(userId, PIN);
      expect(lockedKeys.has(userId)).toBe(true);
    });

    it('onPinVerified creates and loads a key pair for a PIN with no key file', async () => {
      const until = new Date(Date.now() + HOUR);
      mocks.session.getPinUnlockedUntil.mockResolvedValue(until);
      await sut.onPinVerified(userId, PIN);
      expect(fileOf()).toMatchObject({ mode: 'pin', encrypting: false });
      expect(lockedKeys.expiresAt(userId)).toEqual(until);
    });

    it('onPinVerified loads nothing in Advanced Security', async () => {
      await enableAdvanced();
      lockedKeys.clear();
      mocks.session.getPinUnlockedUntil.mockResolvedValue(new Date(Date.now() + HOUR));
      await sut.onPinVerified(userId, PIN);
      expect(lockedKeys.has(userId)).toBe(false);
    });

    it('onPinExtended extends a loaded PIN-mode key, and onSessionsLocked drops it once no unlock remains', async () => {
      await enablePin();
      const until = new Date(Date.now() + 2 * HOUR);

      await sut.onPinExtended(userId, until);
      expect(lockedKeys.expiresAt(userId)).toEqual(until);
      expect(publishLockedKey).toHaveBeenLastCalledWith(
        expect.objectContaining({ action: 'load', expiresAt: until.toISOString() }),
      );

      mocks.session.getPinUnlockedUntil.mockResolvedValue(null);
      await sut.onSessionsLocked(userId);
      expect(lockedKeys.has(userId)).toBe(false);
      expect(publishLockedKey).toHaveBeenLastCalledWith({ type: 'locked-key', action: 'drop', userId });
    });

    it('onSessionsLocked never throws and drops the key when the key file cannot be read', async () => {
      await enablePin();
      mocks.lockedKey.read.mockRejectedValue(new SyntaxError('Unexpected token'));
      mocks.lockedKey.exists.mockResolvedValue(true);

      await expect(sut.onSessionsLocked(userId)).resolves.toBeUndefined();
      expect(lockedKeys.has(userId)).toBe(false);
      expect(publishLockedKey).toHaveBeenLastCalledWith({ type: 'locked-key', action: 'drop', userId });
    });

    it('onSessionsLocked drops the key when the sessions cannot be read', async () => {
      await enablePin();
      mocks.session.getPinUnlockedUntil.mockRejectedValue(new Error('db down'));
      await expect(sut.onSessionsLocked(userId)).resolves.toBeUndefined();
      expect(lockedKeys.has(userId)).toBe(false);
    });

    it('the boot list includes unreadable key files and rows without one, not readable Advanced files', async () => {
      await enableAdvanced();
      const unreadable = '11111111-1111-4111-8111-111111111111';
      const rowOnly = '22222222-2222-4222-8222-222222222222';
      const pinOnly = '33333333-3333-4333-8333-333333333333';
      mocks.lockedKey.userIds.mockResolvedValue([userId, unreadable, pinOnly]);
      mocks.lockedKey.list.mockResolvedValue([fileOf(), { ...fileOf(), userId: pinOnly, mode: 'pin' }]);
      rows.set(rowOnly, { userId: rowOnly, mode: 'pin', status: 'on' });

      expect((await sut.usersWithKeyFiles()).toSorted()).toEqual([unreadable, rowOnly, pinOnly].toSorted());
    });

    it('onSessionsLocked leaves an Advanced key loaded', async () => {
      await enableAdvanced();
      await sut.onSessionsLocked(userId);
      expect(lockedKeys.has(userId)).toBe(true);
    });

    it('assertPinResettable refuses with "use your recovery key" while encryption is on', async () => {
      await expect(sut.assertPinResettable(userId)).resolves.toBeUndefined();
      await enablePin();
      await expect(sut.assertPinResettable(userId)).rejects.toThrow(/recovery key/);
    });
  });

  describe('partners (Task 8)', () => {
    const ASSET = '00000000-0000-4000-8000-0000000000a1';
    let dir: string;
    let partner: AuthDto;
    let partnerId: string;
    let path: string;
    let plain: Buffer;
    let sharing: boolean;

    const publicKeyOf = (id: string) => Buffer.from(files.get(id)!.publicKey, 'base64');
    /** The owner's file, sealed as LockedSeal seals it: the owner, then (PIN mode) partners with a key pair. */
    const seal = async (withPartner: boolean) => {
      const source = join(dir, 'plain.jpg');
      await fs.writeFile(source, plain);
      await fs.rm(path, { force: true });
      await encryptFile(
        source,
        path,
        [{ publicKey: publicKeyOf(userId) }, ...(withPartner ? [{ publicKey: publicKeyOf(partnerId) }] : [])],
        { assetId: ASSET, kind: 'original', originalFileName: 'IMG_0001.jpg', mime: 'image/jpeg' },
      );
      await fs.rm(source);
    };
    const readAs = async (viewerId: string) => {
      const { stream } = await openLockedRead(path, viewerId);
      const chunks: Buffer[] = [];
      for await (const chunk of stream as AsyncIterable<Buffer>) {
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    };
    const viewOf = (viewerId = partnerId) => sut.getPartnerItemView(viewerId, userId, 'Taylor', path);
    /** The owner's LockedSeal jobs, on the same key files and rows. */
    const sealService = () => {
      const state: LockedSealState = {
        id: ASSET,
        ownerId: userId,
        originalFileName: 'IMG_0001.jpg',
        encryptable: true,
        partnerCopy: false,
        locked: true,
        pendingUnlockAt: null,
        status: 'on',
        mode: rows.get(userId)!.mode,
      };
      mocks.lockedFile.getSealState.mockResolvedValue(state);
      mocks.lockedFile.filesOf.mockImplementation(() =>
        Promise.resolve([{ path, kind: 'original' as const, table: 'asset' }]),
      );
      mocks.lockedFile.withFileLock.mockImplementation(async (_path, _ownerId, work) =>
        work((step) => step({} as never)),
      );
      return newLockedSealService(mocks);
    };

    beforeEach(async () => {
      dir = await fs.mkdtemp(join(tmpdir(), 'locked-partner-'));
      path = join(dir, 'original.jpg');
      plain = randomBytes(70_000);
      partner = AuthFactory.from({ name: 'Jamie' }).session({ hasElevatedPermission: true }).build();
      partnerId = partner.user.id;
      sharing = true;
      // Taylor (the owner) shares their library with Jamie (the partner)
      mocks.lockedEncryption.getOwnersSharingWith.mockImplementation((id) =>
        Promise.resolve(sharing && id === partnerId && rows.has(userId) ? [userId] : []),
      );
      mocks.lockedFile.partnerRecipients.mockImplementation((ownerId) =>
        Promise.resolve(
          sharing && ownerId === userId && files.has(partnerId)
            ? [{ userId: partnerId, publicKey: publicKeyOf(partnerId) }]
            : [],
        ),
      );
      mocks.lockedEncryption.getLockedAssets.mockImplementation((id) =>
        Promise.resolve(
          id === userId ? [{ id: ASSET, originalPath: path, encryptable: true, pendingUnlockAt: null }] : [],
        ),
      );
    });

    afterEach(async () => {
      await fs.rm(dir, { recursive: true, force: true });
    });

    it('PIN-mode owner: a partner with a key pair opens the shared item with their own PIN-loaded key', async () => {
      await enablePin();
      // Jamie enters their own PIN: their PIN-only key pair is created and loaded (spec §4.1)
      await sut.onPinVerified(partnerId, PIN);
      await seal(true);
      // Taylor's key is not open
      await sut.lock(auth);
      expect(lockedKeys.has(userId)).toBe(false);

      expect((await readAs(partnerId)).equals(plain)).toBe(true);
      await expect(viewOf()).resolves.toEqual({ openable: true, ownerName: 'Taylor' });
      // nobody else opens it with Jamie's key
      await expect(readAs('00000000-0000-4000-8000-0000000000ff')).rejects.toBeInstanceOf(LockedKeyUnavailableError);
    }, 30_000);

    it("a partner without a key pair sees reason 'not-ready'; after the partner sets a PIN and the owner unlocks, LockedRewrap adds them and the item opens", async () => {
      await enablePin();
      await seal(false);
      await sut.lock(auth);
      await expect(viewOf()).resolves.toEqual({ openable: false, reason: 'not-ready', ownerName: 'Taylor' });

      // Jamie sets a PIN: their key pair is made, and Taylor's items are checked for a re-wrap
      mocks.job.queueAll.mockClear();
      await sut.onPinSet(partnerId, PIN);
      expect(files.has(partnerId)).toBe(true);
      expect(mocks.job.queueAll).toHaveBeenCalledWith([{ name: JobName.LockedSweep, data: { userId } }]);
      await sut.onPinVerified(partnerId, PIN);
      // still sealed to Taylor only, whose key isn't open: not ready yet
      await expect(readAs(partnerId)).rejects.toBeInstanceOf(LockedKeyUnavailableError);
      await expect(viewOf()).resolves.toEqual({ openable: false, reason: 'not-ready', ownerName: 'Taylor' });

      // Taylor unlocks: the sweep the key load queues finds the missing entry and queues LockedRewrap
      await sut.onPinVerified(userId, PIN);
      const jobs = sealService();
      mocks.job.queueAll.mockClear();
      await jobs.handleSweep({ userId });
      expect(mocks.job.queueAll).toHaveBeenCalledWith([{ name: JobName.LockedRewrap, data: { id: ASSET } }]);
      await expect(jobs.handleRewrap({ id: ASSET })).resolves.toBe(JobStatus.Success);
      expect((await readHeader(path)).keyIds).toEqual([keyId(publicKeyOf(userId)), keyId(publicKeyOf(partnerId))]);

      await sut.lock(auth);
      expect((await readAs(partnerId)).equals(plain)).toBe(true);
      await expect(viewOf()).resolves.toEqual({ openable: true, ownerName: 'Taylor' });
    }, 60_000);

    it("ending the partnership queues LockedRewrap that removes the partner's entry", async () => {
      await enablePin();
      await sut.onPinVerified(partnerId, PIN);
      await seal(true);

      sharing = false;
      mocks.job.queueAll.mockClear();
      await sut.onPartnershipEnded(userId, partnerId);
      expect(mocks.job.queueAll).toHaveBeenCalledWith([{ name: JobName.LockedRewrap, data: { id: ASSET } }]);

      await expect(sealService().handleRewrap({ id: ASSET })).resolves.toBe(JobStatus.Success);
      expect((await readHeader(path)).keyIds).toEqual([keyId(publicKeyOf(userId))]);
      await sut.lock(auth);
      await expect(readAs(partnerId)).rejects.toBeInstanceOf(LockedKeyUnavailableError);
    }, 30_000);

    it('ending one channel skips revoking grants and rewrapping while another channel still shares', async () => {
      await enablePin();
      await sut.onPinVerified(partnerId, PIN);
      await seal(true);

      // Simulate another active channel (e.g. a shared space with Locked sync) remaining open
      sharing = true;
      mocks.job.queueAll.mockClear();
      await sut.onPartnershipEnded(userId, partnerId);
      expect(mocks.job.queueAll).not.toHaveBeenCalled();

      await sut.lock(auth);
      expect((await readAs(partnerId)).equals(plain)).toBe(true);
    }, 30_000);

    it('starting a partnership queues LockedRewrap for the owner’s encrypted set', async () => {
      await enablePin();
      mocks.job.queueAll.mockClear();
      await sut.onPartnershipStarted(userId, partnerId);
      expect(mocks.job.queueAll).toHaveBeenCalledWith([{ name: JobName.LockedRewrap, data: { id: ASSET } }]);

      // nothing to do for someone without encryption
      mocks.job.queueAll.mockClear();
      await sut.onPartnershipStarted(partnerId, userId);
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
    });

    describe('a legacy contact release (FL-833)', () => {
      // a release starts a partnership owner → contact like adding a partner, then calls onPartnershipStarted

      it('encryption on: the release queues the re-wrap, and once it runs the contact opens Locked items with their own PIN', async () => {
        await enablePin();
        // the contact has a PIN (and so a key pair); the owner's items were sealed before any partnership
        await sut.onPinVerified(partnerId, PIN);
        sharing = false;
        await seal(false);
        await expect(readAs(partnerId)).rejects.toBeInstanceOf(LockedKeyUnavailableError);

        // the wait ended with no refusal: the partnership exists
        sharing = true;
        mocks.job.queueAll.mockClear();
        await sut.onPartnershipStarted(userId, partnerId);
        expect(mocks.job.queueAll).toHaveBeenCalledWith([{ name: JobName.LockedRewrap, data: { id: ASSET } }]);

        await expect(sealService().handleRewrap({ id: ASSET })).resolves.toBe(JobStatus.Success);
        expect((await readHeader(path)).keyIds).toEqual([keyId(publicKeyOf(userId)), keyId(publicKeyOf(partnerId))]);
        await sut.lock(auth);
        expect((await readAs(partnerId)).equals(plain)).toBe(true);
        await expect(viewOf()).resolves.toEqual({ openable: true, ownerName: 'Taylor' });
      }, 60_000);

      it("encryption on, owner's key not open: the re-wrap is queued but the contact can't open the items until it runs", async () => {
        await enablePin();
        await sut.onPinVerified(partnerId, PIN);
        await seal(false);
        await sut.lock(auth);

        mocks.job.queueAll.mockClear();
        await sut.onPartnershipStarted(userId, partnerId);

        expect(mocks.job.queueAll).toHaveBeenCalledWith([{ name: JobName.LockedRewrap, data: { id: ASSET } }]);
        await expect(readAs(partnerId)).rejects.toBeInstanceOf(LockedKeyUnavailableError);
        await expect(viewOf()).resolves.toEqual({ openable: false, reason: 'not-ready', ownerName: 'Taylor' });
      }, 30_000);

      it('encryption off: the release queues no re-wrap and leaves the files as they are, so the contact gets normal locked copies', async () => {
        await fs.writeFile(path, plain);
        mocks.job.queueAll.mockClear();
        mocks.job.queue.mockClear();

        await sut.onPartnershipStarted(userId, partnerId);

        expect(mocks.job.queueAll).not.toHaveBeenCalled();
        expect(mocks.job.queue).not.toHaveBeenCalled();
        await expect(sut.isOn(userId)).resolves.toBe(false);
        expect((await fs.readFile(path)).equals(plain)).toBe(true);
      });

      describe('wrap at naming (owner decision 2026-12-08)', () => {
        const NEW_CONTACT = '00000000-0000-4000-8000-0000000000c2';
        type Row = {
          contactId: string;
          acceptedAt: Date | null;
          lockedKeyWrap: Buffer | null;
          lockedKeyWrapOwnerKey: string | null;
        };
        let contact: Row;
        /** The released claim, which keeps its own copy of the wrap. */
        let claim: (Omit<Row, 'acceptedAt'> & { revokedAt: Date | null }) | null;
        /** As `activeRelease` does: released, not revoked, and the partnership exists. */
        const active = () => (claim && !claim.revokedAt && sharing ? claim : null);
        /** As `LegacyContactRepository.setContact` does: naming someone else starts over, with no wrap. */
        const nameContact = (contactId: string) => {
          contact = { contactId, acceptedAt: null, lockedKeyWrap: null, lockedKeyWrapOwnerKey: null };
        };
        /** As `markReleased` does: the claim of the accepted contact is released, taking the wrap with it. */
        const release = () => {
          const { contactId, lockedKeyWrap, lockedKeyWrapOwnerKey } = contact;
          claim = { contactId, lockedKeyWrap, lockedKeyWrapOwnerKey, revokedAt: null };
        };
        const sealedTo = (id: string, row: { lockedKeyWrap: Buffer | null } | null = contact) =>
          !!row?.lockedKeyWrap?.subarray(0, 8).equals(keyId(publicKeyOf(id)));

        beforeEach(() => {
          nameContact(partnerId);
          claim = null;
          mocks.legacyContact.getContact.mockImplementation((ownerId) =>
            Promise.resolve(
              ownerId === userId
                ? ({
                    ownerId,
                    waitDays: 7,
                    invitedAt: new Date(),
                    ownerName: 'Taylor',
                    contactName: '',
                    ...contact,
                  } as never)
                : undefined,
            ),
          );
          mocks.legacyContact.setLockedKeyWrap.mockImplementation((ownerId, contactId, wrap, ownerKey) => {
            const values = { lockedKeyWrap: wrap, lockedKeyWrapOwnerKey: ownerKey };
            if (ownerId === userId && contactId === contact.contactId && contact.acceptedAt) {
              Object.assign(contact, values);
            }
            if (ownerId === userId && contactId === active()?.contactId) {
              Object.assign(claim!, values);
            }
            return Promise.resolve();
          });
          mocks.legacyContact.getReleasedClaims.mockImplementation(() =>
            Promise.resolve(active() ? [{ ...claim } as never] : []),
          );
          // ponytail: the owner list has no partnership filter here (the SQL has one, see the medium spec), so the
          // service's own checks under the owner lock run
          mocks.legacyContact.getReleasedWrapOwners.mockImplementation((contactId) =>
            Promise.resolve(claim?.contactId === contactId && claim.lockedKeyWrap ? [userId] : []),
          );
          mocks.legacyContact.getReleasedWrap.mockImplementation((ownerId, contactId) => {
            const row = active();
            return Promise.resolve(
              ownerId === userId && row?.contactId === contactId && row.lockedKeyWrap
                ? { lockedKeyWrap: row.lockedKeyWrap, ownerKey: row.lockedKeyWrapOwnerKey! }
                : undefined,
            );
          });
          mocks.legacyContact.revokeReleases.mockImplementation((_ownerId, contactId) => {
            if (claim?.contactId === contactId) {
              Object.assign(claim, { revokedAt: new Date(), lockedKeyWrap: null, lockedKeyWrapOwnerKey: null });
            }
            return Promise.resolve();
          });
        });

        it("once the contact accepted, the owner's next unlock seals the owner's key to the contact, unusable before a release", async () => {
          await enablePin();
          await sut.onPinVerified(partnerId, PIN);
          await sut.lock(auth);

          // the contact accepts while the owner's key is closed: nothing to wrap yet
          contact.acceptedAt = new Date();
          await sut.wrapForLegacyContact(userId);
          expect(contact.lockedKeyWrap).toBeNull();

          await sut.onPinVerified(userId, PIN);
          expect(sealedTo(partnerId)).toBe(true);
          expect(contact.lockedKeyWrapOwnerKey).toBe(files.get(userId)!.publicKey);
          // the wrap is for the current key pairs, so a later unlock keeps it
          await sut.onPinVerified(userId, PIN);
          expect(mocks.legacyContact.setLockedKeyWrap).toHaveBeenCalledTimes(1);

          // no release: the contact's unlock opens nothing of the owner's
          await sut.lock(auth);
          lockedKeys.drop(partnerId);
          await sut.onPinVerified(partnerId, PIN);
          expect(lockedKeys.has(userId)).toBe(false);
        }, 30_000);

        it('a release hands the wrap over: the contact’s unlock opens the owner’s key and the re-wrap adds them, with no owner unlock', async () => {
          await enablePin();
          await sut.onPinVerified(partnerId, PIN);
          sharing = false;
          await seal(false);
          contact.acceptedAt = new Date();
          await sut.onPinVerified(userId, PIN);
          expect(sealedTo(partnerId)).toBe(true);
          // the owner never unlocks again; the contact is locked too
          await sut.lock(auth);
          lockedKeys.drop(partnerId);

          // the wait ends with no refusal: the partnership exists and the claim is released
          sharing = true;
          release();
          await sut.onPartnershipStarted(userId, partnerId);
          await sut.onLegacyClaimReleased(partnerId);
          // the wrap opens only with the contact's key, so the handover waits for their unlock
          expect(lockedKeys.has(userId)).toBe(false);
          await expect(sealService().handleRewrap({ id: ASSET })).resolves.toBe(JobStatus.Skipped);

          mocks.job.queueAll.mockClear();
          await sut.onPinVerified(partnerId, PIN);
          expect(lockedKeys.has(userId)).toBe(true);
          expect(lockedKeys.canRead(partnerId, userId)).toBe(true);
          expect(mocks.job.queueAll).toHaveBeenCalledWith([{ name: JobName.LockedRewrap, data: { id: ASSET } }]);
          await expect(sealService().handleRewrap({ id: ASSET })).resolves.toBe(JobStatus.Success);
          expect((await readHeader(path)).keyIds).toEqual([keyId(publicKeyOf(userId)), keyId(publicKeyOf(partnerId))]);

          // with the owner's key closed again, the contact opens the item with their own key
          lockedKeys.drop(userId);
          expect((await readAs(partnerId)).equals(plain)).toBe(true);
          await expect(viewOf()).resolves.toEqual({ openable: true, ownerName: 'Taylor' });
        }, 60_000);

        it('naming someone else before a release deletes the wrap: the old contact gets nothing, and the new one is wrapped for once they accept', async () => {
          await enablePin();
          await sut.onPinVerified(partnerId, PIN);
          await sut.onPinVerified(NEW_CONTACT, PIN);
          contact.acceptedAt = new Date();
          await sut.onPinVerified(userId, PIN);
          expect(sealedTo(partnerId)).toBe(true);
          await sut.lock(auth);

          nameContact(NEW_CONTACT);
          expect(contact.lockedKeyWrap).toBeNull();
          // the old contact has nothing to open
          await sut.onLegacyClaimReleased(partnerId);
          expect(lockedKeys.has(userId)).toBe(false);

          // not accepted yet: the owner's unlock wraps nothing
          await sut.onPinVerified(userId, PIN);
          expect(contact.lockedKeyWrap).toBeNull();
          // the new contact accepts while the owner is unlocked: wrapped for them at once
          contact.acceptedAt = new Date();
          await sut.wrapForLegacyContact(userId);
          expect(sealedTo(NEW_CONTACT)).toBe(true);
          expect(sealedTo(partnerId)).toBe(false);
        }, 30_000);

        it("Lock now while the contact's key file is read stores no wrap (the holder's zeroed buffer is never sealed)", async () => {
          await enablePin();
          await sut.onPinVerified(partnerId, PIN);
          contact.acceptedAt = new Date();
          mocks.lockedKey.read.mockImplementation((id) => {
            if (id === partnerId) {
              lockedKeys.drop(userId);
            }
            return Promise.resolve(files.get(id) ?? null);
          });

          await sut.wrapForLegacyContact(userId);

          expect(contact.lockedKeyWrap).toBeNull();
          expect(mocks.legacyContact.setLockedKeyWrap).not.toHaveBeenCalled();
        });

        /** The owner names the contact, who accepts; the owner's unlock wraps; then both lock and the claim is released. */
        const wrapAndRelease = async () => {
          await enablePin();
          await sut.onPinVerified(partnerId, PIN);
          sharing = false;
          await seal(false);
          contact.acceptedAt = new Date();
          await sut.onPinVerified(userId, PIN);
          await sut.lock(auth);
          lockedKeys.drop(partnerId);
          sharing = true;
          release();
          await sut.onPartnershipStarted(userId, partnerId);
        };

        it('a released claim keeps its wrap when the owner removes or replaces the contact afterwards', async () => {
          await wrapAndRelease();
          nameContact(NEW_CONTACT);
          expect(sealedTo(partnerId, claim)).toBe(true);

          await sut.onPinVerified(partnerId, PIN);
          expect(lockedKeys.canRead(partnerId, userId)).toBe(true);
          await expect(sealService().handleRewrap({ id: ASSET })).resolves.toBe(JobStatus.Success);
          lockedKeys.drop(userId);
          expect((await readAs(partnerId)).equals(plain)).toBe(true);
        }, 60_000);

        it('ending the partnership revokes the handover: the wrap is deleted and a later unlock opens nothing', async () => {
          await wrapAndRelease();

          // revoke and delete under the owner lock, stop the copies, then end the grants
          const stopCopies = vi.fn(() => {
            sharing = false;
            return Promise.resolve();
          });
          await sut.removePartnership(userId, partnerId, stopCopies);
          expect(mocks.legacyContact.withOwnerLock).toHaveBeenCalledWith(userId, expect.any(Function));
          expect(mocks.legacyContact.revokeReleases).toHaveBeenCalledWith(userId, partnerId);
          expect(mocks.legacyContact.removePartnership).toHaveBeenCalledWith(userId, partnerId);
          expect(stopCopies).toHaveBeenCalled();
          expect(claim!.revokedAt).not.toBeNull();
          expect(claim!.lockedKeyWrap).toBeNull();

          await sut.onPinVerified(partnerId, PIN);
          expect(lockedKeys.has(userId)).toBe(false);
        }, 30_000);

        it('ending the partnership ends the handover even while a shared space still shares Locked items', async () => {
          await wrapAndRelease();
          await sut.onPinVerified(partnerId, PIN);
          expect(lockedKeys.canRead(partnerId, userId)).toBe(true);

          // `sharing` stays true: the space sync still links them
          await sut.removePartnership(userId, partnerId, () => Promise.resolve());
          expect(lockedKeys.canRead(partnerId, userId)).toBe(false);
        }, 30_000);

        it('a later ordinary partnership never revives a revoked handover: no new wrap, nothing opened', async () => {
          await wrapAndRelease();
          await sut.removePartnership(userId, partnerId, () => {
            sharing = false;
            return Promise.resolve();
          });

          // the owner adds the same person back as an ordinary partner, and unlocks
          sharing = true;
          await sut.onPartnershipStarted(userId, partnerId);
          mocks.legacyContact.setLockedKeyWrap.mockClear();
          nameContact(NEW_CONTACT);
          await sut.onPinVerified(userId, PIN);
          expect(claim!.lockedKeyWrap).toBeNull();
          await sut.lock(auth);

          await sut.onPinVerified(partnerId, PIN);
          expect(lockedKeys.has(userId)).toBe(false);
          expect(lockedKeys.canRead(partnerId, userId)).toBe(false);
        }, 30_000);

        it('the handover re-reads the wrap under the owner lock: one revoked after the list was read opens nothing', async () => {
          await wrapAndRelease();
          // the owner list is read, then the owner revokes before the lock is taken
          mocks.legacyContact.getReleasedWrapOwners.mockImplementationOnce(async () => {
            await sut.removePartnership(userId, partnerId, () => Promise.resolve());
            return [userId];
          });

          await sut.onPinVerified(partnerId, PIN);
          expect(mocks.legacyContact.getReleasedWrap).toHaveBeenCalledWith(userId, partnerId);
          expect(lockedKeys.has(userId)).toBe(false);
        }, 30_000);

        it('a failing copy cleanup still ends the Locked grants, and its error is thrown', async () => {
          await wrapAndRelease();
          await sut.onPinVerified(partnerId, PIN);
          expect(lockedKeys.canRead(partnerId, userId)).toBe(true);

          const failure = new Error('stopFollowing failed');
          await expect(
            sut.removePartnership(userId, partnerId, () => {
              sharing = false;
              return Promise.reject(failure);
            }),
          ).rejects.toBe(failure);
          expect(lockedKeys.canRead(partnerId, userId)).toBe(false);
        }, 60_000);

        it('a key the owner opens while the handover reads is granted, never replaced or taken over', async () => {
          await wrapAndRelease();
          // a copy of the owner's private key, to open it the way an Advanced unlock does (no key-file lock)
          await sut.onPinVerified(userId, PIN);
          const ownerPrivate = Buffer.from(lockedKeys.forKeyId(keyId(publicKeyOf(userId)))!.privateKey);
          await sut.lock(auth);
          // the owner's unlock lands during the handover's reads
          mocks.lockedEncryption.get.mockImplementation((id) => {
            if (id === userId && !lockedKeys.has(userId)) {
              lockedKeys.load(userId, publicKeyOf(userId), Buffer.from(ownerPrivate), null);
            }
            return Promise.resolve(rows.get(id) as never);
          });
          await sut.onPinVerified(partnerId, PIN);
          const opened = lockedKeys.forKeyId(keyId(publicKeyOf(userId)))!;
          expect(lockedKeys.canRead(partnerId, userId)).toBe(true);

          // the contact locking ends only their grant: the key stays the owner's, the same buffer
          mocks.session.getPinUnlockedUntil.mockResolvedValueOnce(null);
          await sut.onSessionsLocked(partnerId);
          expect(lockedKeys.canRead(partnerId, userId)).toBe(false);
          expect(lockedKeys.has(userId)).toBe(true);
          expect(lockedKeys.forKeyId(keyId(publicKeyOf(userId)))!.privateKey).toBe(opened.privateKey);
        }, 60_000);

        it('the legacy grant ends when the contact locks, and never closes a key the owner opened', async () => {
          // new-key branch: the handover opened the owner's key
          await wrapAndRelease();
          await sut.onPinVerified(partnerId, PIN);
          expect(lockedKeys.canRead(partnerId, userId)).toBe(true);
          lockedKeys.drop(partnerId);
          expect(lockedKeys.canRead(partnerId, userId)).toBe(false);

          // owner-key-held branch: the owner opened their own key; the contact's Lock now ends only the grant
          await sut.onPinVerified(userId, PIN);
          await sut.onPinVerified(partnerId, PIN);
          expect(lockedKeys.canRead(partnerId, userId)).toBe(true);
          lockedKeys.drop(partnerId);
          expect(lockedKeys.canRead(partnerId, userId)).toBe(false);
          expect(lockedKeys.has(userId)).toBe(true);
          expect(lockedKeys.canRead(userId, userId)).toBe(true);
        }, 60_000);

        /** The contact's PIN unlock ends (their Locked key is dropped), as when they lock their sessions. */
        const contactLocks = async () => {
          mocks.session.getPinUnlockedUntil.mockResolvedValueOnce(null);
          await sut.onSessionsLocked(partnerId);
          expect(lockedKeys.has(partnerId)).toBe(false);
        };

        it('the contact locking closes an owner key the handover opened; one the owner opened themselves stays', async () => {
          await wrapAndRelease();
          await sut.onPinVerified(partnerId, PIN);
          expect(lockedKeys.has(userId)).toBe(true);
          await contactLocks();
          expect(lockedKeys.has(userId)).toBe(false);

          // the owner opens their key themselves (taking over a handover-opened one too): the contact locking
          // ends only the grant
          await sut.onPinVerified(partnerId, PIN);
          expect(lockedKeys.has(userId)).toBe(true);
          await sut.onPinVerified(userId, PIN);
          await contactLocks();
          expect(lockedKeys.canRead(partnerId, userId)).toBe(false);
          expect(lockedKeys.has(userId)).toBe(true);
        }, 60_000);

        it("an owner key the handover opens lasts no longer than the owner's ask-again window, and never unbounded", async () => {
          await wrapAndRelease();
          const hour = lockedHourMs();

          // the contact's key lasts 72 hours, the owner asks again after 2: the owner's key closes at 2
          // (the clock is frozen, so the expiry is exact however long the handover takes)
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.setSystemTime(new Date('2026-12-09T12:00:00.000Z'));
          const now = Date.now();
          rows.set(userId, { ...rows.get(userId)!, askAgainHours: 2 });
          mocks.session.getPinUnlockedUntil.mockResolvedValue(new Date(now + 72 * hour));
          await sut.onPinVerified(partnerId, PIN);
          expect(lockedKeys.expiresAt(userId)!.getTime()).toBe(now + 2 * hour);

          // the owner never asks again and the contact's key lasts far longer: the default window still bounds it
          await contactLocks();
          rows.set(userId, { ...rows.get(userId)!, askAgainHours: null });
          mocks.session.getPinUnlockedUntil.mockResolvedValue(new Date(Date.now() + 1000 * hour));
          await sut.onPinVerified(partnerId, PIN);
          expect(lockedKeys.expiresAt(userId)!.getTime()).toBe(now + 72 * hour);
          vi.useRealTimers();
        }, 60_000);

        it('a revoked unfinished release ends the legacy grant; a completed one (nothing revoked) keeps it', async () => {
          await wrapAndRelease();
          await sut.onPinVerified(partnerId, PIN);
          expect(lockedKeys.canRead(partnerId, userId)).toBe(true);

          // the designation is dropped after the handover completed: nothing revoked, the grant survives
          await sut.onLegacyReleasesRevoked(userId, []);
          expect(lockedKeys.canRead(partnerId, userId)).toBe(true);

          // dropped mid-release: that contact's grant ends, and the owner key the handover opened closes with it
          await sut.onLegacyReleasesRevoked(userId, [partnerId]);
          expect(lockedKeys.canRead(partnerId, userId)).toBe(false);
          expect(lockedKeys.has(userId)).toBe(false);
        }, 60_000);

        it("one contact's unreadable key file doesn't stop the wraps of the others", async () => {
          await wrapAndRelease();
          // the released claim needs a fresh wrap; the current contact's key file can't be read
          claim!.lockedKeyWrap = null;
          nameContact(NEW_CONTACT);
          contact.acceptedAt = new Date();
          mocks.legacyContact.getReleasedClaims.mockImplementation(() => Promise.resolve([{ ...claim } as never]));
          const read = mocks.lockedKey.read.getMockImplementation()!;
          mocks.lockedKey.read.mockImplementation((id) =>
            id === NEW_CONTACT ? Promise.reject(new Error('unreadable')) : read(id),
          );

          await sut.onPinVerified(userId, PIN);
          expect(sealedTo(partnerId, claim)).toBe(true);
        }, 30_000);

        it('a wrap left behind after the partnership ended still opens nothing: the partnership is checked at the handover', async () => {
          await wrapAndRelease();
          // the partnership is gone, but its wrap was not deleted
          sharing = false;

          await sut.onPinVerified(partnerId, PIN);
          expect(lockedKeys.has(userId)).toBe(false);
          expect(lockedKeys.canRead(partnerId, userId)).toBe(false);
        }, 30_000);

        it("one owner's stale wrap does not stop the handover of the next", async () => {
          await wrapAndRelease();
          const stale = {
            ownerId: '00000000-0000-4000-8000-0000000000d4',
            lockedKeyWrap: Buffer.alloc(80),
            ownerKey: 'x',
          };
          const valid = { lockedKeyWrap: claim!.lockedKeyWrap!, ownerKey: claim!.lockedKeyWrapOwnerKey! };
          mocks.legacyContact.getReleasedWrapOwners.mockResolvedValue([stale.ownerId, userId]);
          mocks.legacyContact.getReleasedWrap.mockImplementation((ownerId) =>
            Promise.resolve(ownerId === userId ? valid : stale),
          );
          mocks.lockedEncryption.getOwnersSharingWith.mockResolvedValue([stale.ownerId, userId]);
          files.set(stale.ownerId, { ...files.get(userId)!, userId: stale.ownerId });

          await sut.onPinVerified(partnerId, PIN);
          expect(lockedKeys.has(stale.ownerId)).toBe(false);
          expect(lockedKeys.canRead(partnerId, userId)).toBe(true);
        }, 30_000);
      });
    });

    it("Advanced owner: the partner sees 'owner-passphrase'; unlockPartner with the owner's passphrase grants that partner only, until the owner's key expires", async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-10-31T12:00:00.000Z'));
      await enableAdvanced();
      await sut.onPinVerified(partnerId, PIN);
      await seal(false);
      await sut.lock(auth);

      await expect(viewOf()).resolves.toEqual({ openable: false, reason: 'owner-passphrase', ownerName: 'Taylor' });
      await expect(readAs(partnerId)).rejects.toBeInstanceOf(LockedKeyUnavailableError);
      await expect(sut.unlockPartner(partner, { ownerId: userId, passphrase: 'not the passphrase' })).rejects.toThrow(
        UnauthorizedException,
      );
      expect(lockedKeys.has(userId)).toBe(false);

      vi.mocked(publishLockedKey).mockClear();
      await sut.unlockPartner(partner, { ownerId: userId, passphrase: PASSPHRASE });
      expect((await readAs(partnerId)).equals(plain)).toBe(true);
      await expect(viewOf()).resolves.toEqual({ openable: true, ownerName: 'Taylor' });
      // the grant reaches the job workers with the key, and lasts for the owner's ask-again time
      expect(publishLockedKey).toHaveBeenLastCalledWith(
        expect.objectContaining({ action: 'load', userId, grants: [partnerId] }),
      );
      expect(lockedKeys.expiresAt(userId)).toEqual(new Date('2026-11-03T12:00:00.000Z'));
      // that partner only
      const other = '00000000-0000-4000-8000-0000000000ff';
      expect(lockedKeys.canRead(other, userId)).toBe(false);
      await expect(readAs(other)).rejects.toBeInstanceOf(LockedKeyUnavailableError);

      // the grant ends with the owner's key: Lock now
      await sut.lock(auth);
      expect(lockedKeys.canRead(partnerId, userId)).toBe(false);
      await expect(readAs(partnerId)).rejects.toBeInstanceOf(LockedKeyUnavailableError);

      // and its ask-again time
      await sut.unlockPartner(partner, { ownerId: userId, passphrase: PASSPHRASE });
      vi.setSystemTime(new Date('2026-11-03T12:00:01.000Z'));
      lockedKeys.sweepExpired();
      expect(lockedKeys.canRead(partnerId, userId)).toBe(false);
    }, 60_000);

    it('the owner typing their own passphrase does not grant partners', async () => {
      await enableAdvanced();
      await sut.onPinVerified(partnerId, PIN);
      await seal(false);
      await sut.lock(auth);

      await sut.unlock(auth, { passphrase: PASSPHRASE });
      expect(lockedKeys.canRead(userId, userId)).toBe(true);
      expect(lockedKeys.canRead(partnerId, userId)).toBe(false);
      await expect(readAs(partnerId)).rejects.toBeInstanceOf(LockedKeyUnavailableError);
      await expect(viewOf()).resolves.toEqual({ openable: false, reason: 'owner-passphrase', ownerName: 'Taylor' });

      // nor does typing it again keep a partner's grant going past what the partner typed for
      await sut.unlockPartner(partner, { ownerId: userId, passphrase: PASSPHRASE });
      expect(lockedKeys.canRead(partnerId, userId)).toBe(true);
      await sut.unlock(auth, { passphrase: PASSPHRASE });
      expect(lockedKeys.canRead(partnerId, userId)).toBe(false);
    }, 60_000);

    it('ending the partnership drops a grant the partner holds for that owner at once', async () => {
      await enableAdvanced();
      await sut.onPinVerified(partnerId, PIN);
      await sut.unlockPartner(partner, { ownerId: userId, passphrase: PASSPHRASE });
      expect(lockedKeys.canRead(partnerId, userId)).toBe(true);

      sharing = false;
      vi.mocked(publishLockedKey).mockClear();
      await sut.onPartnershipEnded(userId, partnerId);
      expect(lockedKeys.canRead(partnerId, userId)).toBe(false);
      // the owner keeps their own key, and the workers drop the grant too
      expect(lockedKeys.has(userId)).toBe(true);
      expect(publishLockedKey).toHaveBeenCalledWith(expect.objectContaining({ action: 'load', userId, grants: [] }));
    }, 30_000);

    it('unlockPartner refuses someone who is not a partner, a PIN-mode owner, and a session that is not unlocked', async () => {
      await enableAdvanced();
      await sut.onPinVerified(partnerId, PIN);
      sharing = false;
      await expect(sut.unlockPartner(partner, { ownerId: userId, passphrase: PASSPHRASE })).rejects.toThrow(
        BadRequestException,
      );
      sharing = true;
      const locked = { ...partner, session: { ...partner.session!, hasElevatedPermission: false } };
      await expect(sut.unlockPartner(locked, { ownerId: userId, passphrase: PASSPHRASE })).rejects.toThrow(
        ForbiddenException,
      );
      await expect(sut.unlockPartner(auth, { ownerId: userId, passphrase: PASSPHRASE })).rejects.toThrow(
        BadRequestException,
      );
      expect(lockedKeys.canRead(partnerId, userId)).toBe(false);

      rows.set(userId, { ...rows.get(userId)!, mode: 'pin' });
      files.set(userId, { ...files.get(userId)!, mode: 'pin' });
      await expect(sut.unlockPartner(partner, { ownerId: userId, passphrase: PASSPHRASE })).rejects.toThrow(
        BadRequestException,
      );
    }, 30_000);

    it('unlockPartner is refused while the owner is turning encryption off (M4)', async () => {
      await enableAdvanced();
      await sut.onPinVerified(partnerId, PIN);
      await sut.lock(auth);
      rows.set(userId, { ...rows.get(userId)!, status: 'decrypting' });

      await expect(sut.unlockPartner(partner, { ownerId: userId, passphrase: PASSPHRASE })).rejects.toThrow(
        'Their items are being decrypted',
      );
      // the owner's turn-off never resumes from a partner's passphrase
      expect(lockedKeys.has(userId)).toBe(false);
      expect(lockedKeys.canRead(partnerId, userId)).toBe(false);
    }, 30_000);

    it('an Advanced partner must have typed their own passphrase first (423)', async () => {
      await enableAdvanced();
      files.set(partnerId, { ...files.get(userId)!, userId: partnerId, mode: 'advanced' });
      const error = await sut
        .unlockPartner(partner, { ownerId: userId, passphrase: PASSPHRASE })
        .catch((error_) => error_);
      expect(error).toBeInstanceOf(HttpException);
      expect((error as HttpException).getStatus()).toBe(423);
      expect(lockedKeys.canRead(partnerId, userId)).toBe(false);
    }, 30_000);

    describe('fix round 1', () => {
      const refusal = async (viewerId = partnerId) => {
        const error = await readAs(viewerId).catch((error_: unknown) => error_);
        expect(error).toBeInstanceOf(LockedKeyUnavailableError);
        return error as LockedKeyUnavailableError;
      };

      it('I1: a former partner’s own key no longer opens a copy they kept, though the stale entry is still in the file', async () => {
        await enablePin();
        await sut.onPinVerified(partnerId, PIN);
        await seal(true);
        await sut.lock(auth);
        expect((await readAs(partnerId)).equals(plain)).toBe(true);

        // the partnership ends; Taylor's key isn't open, so no re-wrap has run
        sharing = false;
        await sut.onPartnershipEnded(userId, partnerId);
        expect((await readHeader(path)).keyIds).toContainEqual(keyId(publicKeyOf(partnerId)));
        expect(lockedKeys.has(partnerId)).toBe(true);

        expect((await refusal()).reason).toBe('not-ready');
        await expect(viewOf()).resolves.toEqual({ openable: false, reason: 'not-ready', ownerName: 'Taylor' });
        // the owner still reads their own file once their key is open
        await sut.onPinVerified(userId, PIN);
        expect((await readAs(userId)).equals(plain)).toBe(true);
      }, 30_000);

      it('I2: a partner’s wrong tries never lock the owner out of their own passphrase or PIN', async () => {
        await enableAdvanced();
        await sut.onPinVerified(partnerId, PIN);
        await sut.lock(auth);
        for (let attempt = 0; attempt < 5; attempt++) {
          await expect(
            sut.unlockPartner(partner, { ownerId: userId, passphrase: 'not the passphrase' }),
          ).rejects.toThrow('Wrong passphrase');
        }
        // the partner waits out the same backoff as a PIN unlock
        await expect(sut.unlockPartner(partner, { ownerId: userId, passphrase: PASSPHRASE })).rejects.toThrow(
          'Too many failed',
        );
        expect(lockedKeys.canRead(partnerId, userId)).toBe(false);

        // the owner's own counter is untouched: their passphrase and PIN work at once
        await sut.unlock(auth, { passphrase: PASSPHRASE });
        expect(lockedKeys.has(userId)).toBe(true);
        await expect(sut.disable(auth, { passphrase: PASSPHRASE })).resolves.toBeUndefined();
      }, 60_000);

      it('I4: a partnership that ends during the passphrase check leaves no grant and no key loaded', async () => {
        await enableAdvanced();
        await sut.onPinVerified(partnerId, PIN);
        await sut.lock(auth);
        let ended: Promise<void> | undefined;
        mocks.lockedEncryption.getOwnersSharingWith.mockImplementationOnce(() => {
          // the first check passes; the owner ends the partnership while the passphrase is checked
          setImmediate(() => {
            sharing = false;
            ended = sut.onPartnershipEnded(userId, partnerId);
          });
          return Promise.resolve([userId]);
        });

        await expect(sut.unlockPartner(partner, { ownerId: userId, passphrase: PASSPHRASE })).rejects.toThrow(
          BadRequestException,
        );
        await ended;
        expect(lockedKeys.canRead(partnerId, userId)).toBe(false);
        expect(lockedKeys.has(userId)).toBe(false);
      }, 30_000);

      it('I4: a grant made just before the partnership ends is dropped by the end hook', async () => {
        await enableAdvanced();
        await sut.onPinVerified(partnerId, PIN);
        await sut.lock(auth);
        const unlocking = sut.unlockPartner(partner, { ownerId: userId, passphrase: PASSPHRASE });
        await unlocking;
        sharing = false;
        await sut.onPartnershipEnded(userId, partnerId);
        expect(lockedKeys.canRead(partnerId, userId)).toBe(false);
      }, 30_000);

      it('a partner’s 423 says why: the owner’s passphrase, or not ready; their own key missing gives no reason', async () => {
        await enableAdvanced();
        await sut.onPinVerified(partnerId, PIN);
        await seal(false);
        await sut.lock(auth);
        const advanced = await refusal();
        expect(advanced.reason).toBe('owner-passphrase');
        expect(lockedKeyHttpException(advanced).getResponse()).toMatchObject({
          code: 'locked_key_unavailable',
          reason: 'owner-passphrase',
        });

        rows.set(userId, { ...rows.get(userId)!, mode: 'pin' });
        expect((await refusal()).reason).toBe('not-ready');

        // sealed with Jamie's entry, but Jamie's key isn't open: their own PIN opens it, so no reason
        await seal(true);
        lockedKeys.drop(partnerId);
        const own = await refusal();
        expect(own.reason).toBeUndefined();
        expect(lockedKeyHttpException(own).getResponse()).not.toHaveProperty('reason');
        // and the owner reading their own file never gets one
        expect((await refusal(userId)).reason).toBeUndefined();
      }, 60_000);
    });

    it('a partner key pair that is replaced or deleted queues a check of the owners who share with them', async () => {
      await enablePin();
      // a PIN the old key pair doesn't open replaces a PIN-only key pair (spec §4.1)
      await sut.onPinSet(partnerId, PIN);
      mocks.job.queueAll.mockClear();
      await sut.onPinSet(partnerId, '654321');
      expect(mocks.job.queueAll).toHaveBeenCalledWith([{ name: JobName.LockedSweep, data: { userId } }]);
      // a new PIN on the same key pair changes no recipient
      mocks.job.queueAll.mockClear();
      await sut.onPinSet(partnerId, '111111', '654321');
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
    }, 30_000);
  });

  it('LockedKeyUnavailableException is a 423 with the code and mode the web app reads', () => {
    const error = new LockedKeyUnavailableException('advanced');
    expect(error.getStatus()).toBe(423);
    expect(error.getResponse()).toEqual({
      code: 'locked_key_unavailable',
      mode: 'advanced',
      message: 'Type your passphrase to open Locked',
    });
    expect(new LockedKeyUnavailableException('pin').getResponse()).toMatchObject({ mode: 'pin' });
  });

  it('never logs a secret', async () => {
    const { recoveryKey } = await enableAdvanced();
    await sut.unlock(auth, { passphrase: PASSPHRASE });
    await expect(sut.unlock(auth, { passphrase: 'not the passphrase' })).rejects.toThrow();
    const logged = JSON.stringify(
      Object.values(mocks.logger).map((fn) => (fn as ReturnType<typeof vi.fn>).mock?.calls),
    );
    for (const secret of [recoveryKey, PASSPHRASE, PIN]) {
      expect(logged).not.toContain(secret);
    }
  }, 20_000);
});
