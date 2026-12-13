import {
  BadRequestException,
  ExecutionContext,
  ForbiddenException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { AccountRequestController } from 'src/controllers/account-request.controller.js';
import { AlbumUserRole, NotificationType } from 'src/enum.js';
import { RateLimitGuard, type RateLimitedRequest } from 'src/middleware/rate-limit.guard.js';
import {
  AccountRequest,
  AccountRequestOutcome,
  AccountRequestRepository,
} from 'src/repositories/account-request.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { RateLimitRepository } from 'src/repositories/rate-limit.repository.js';
import { AccountRequestService } from 'src/services/account-request.service.js';
import { AlbumService } from 'src/services/album.service.js';
import { UserAdminService } from 'src/services/user-admin.service.js';
import { newConfigRepositoryMock } from 'test/repositories/config.repository.mock.js';
import { newCryptoRepositoryMock } from 'test/repositories/crypto.repository.mock.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const ADMIN = '7a1b0c2d-0000-4000-8000-0000000000a1';
const MEMBER = '7a1b0c2d-0000-4000-8000-0000000000a2';
const REQUEST = '7a1b0c2d-0000-4000-8000-0000000000b1';
const NEW_USER = '7a1b0c2d-0000-4000-8000-0000000000c1';
const SPACE = '7a1b0c2d-0000-4000-8000-0000000000d1';

const authFor = (id: string, isAdmin: boolean): AuthDto => ({
  user: {
    id,
    name: isAdmin ? 'Taylor' : 'Morgan',
    email: `${id}@example.com`,
    isAdmin,
    quotaSizeInBytes: null,
    quotaUsageInBytes: 0,
  },
});
const admin = authFor(ADMIN, true);
const member = authFor(MEMBER, false);

const requestRow = (overrides: Partial<AccountRequest> = {}): AccountRequest => ({
  id: REQUEST,
  name: 'Sam Rivera',
  email: 'sam.rivera@example.test',
  message: 'Hi Taylor, it’s Sam from next door.',
  createdAt: new Date('2026-12-10T09:12:00Z') as never,
  decidedAt: null,
  decidedById: null,
  outcome: null,
  ...overrides,
});

/**
 * An in-memory stand-in for the request table: `create` saves nothing for an address that has an account or a
 * waiting request, and `approve` runs its work only while the request waits, as the row lock does.
 */
const memoryRequests = (existingEmails: string[] = []) => {
  const rows = new Map<string, AccountRequest>();
  const repository = {
    rows,
    create: vi.fn(({ name, email, message }: { name: string; email: string; message: string | null }) => {
      const taken =
        existingEmails.includes(email) || rows.values().some((row) => row.email === email && !row.decidedAt);
      if (taken) {
        return Promise.resolve(undefined);
      }
      const row = requestRow({ id: `${REQUEST.slice(0, -2)}${String(rows.size + 10)}`, name, email, message });
      rows.set(row.id, row);
      return Promise.resolve(row);
    }),
    getWaiting: vi.fn(() =>
      Promise.resolve(
        rows
          .values()
          .filter((row) => !row.decidedAt)
          .toArray(),
      ),
    ),
    approve: vi.fn(async <T>(id: string, decidedById: string, work: (request: AccountRequest) => Promise<T>) => {
      const row = rows.get(id);
      if (!row || row.decidedAt) {
        return;
      }
      const result = await work(row);
      rows.set(id, { ...row, decidedAt: new Date() as never, decidedById, outcome: AccountRequestOutcome.Approved });
      return result;
    }),
    decline: vi.fn((id: string, decidedById: string) => {
      const row = rows.get(id);
      if (!row || row.decidedAt) {
        return Promise.resolve(undefined);
      }
      const declined = { ...row, decidedAt: new Date() as never, decidedById, outcome: AccountRequestOutcome.Declined };
      rows.set(id, declined);
      return Promise.resolve(declined);
    }),
  };
  return repository;
};

describe(AccountRequestService.name, () => {
  let sut: AccountRequestService;
  let mocks: ServiceMocks;
  let repository: ReturnType<typeof memoryRequests>;
  let createUser: ReturnType<typeof vi.fn>;
  let addUsers: ReturnType<typeof vi.fn>;

  const setRequests = (on: boolean) =>
    mocks.systemMetadata.get.mockResolvedValue({ server: { accountRequests: on } } as never);

  beforeEach(() => {
    ({ sut, mocks } = newTestService(AccountRequestService));
    repository = memoryRequests(['taylor@example.test']);
    createUser = vi.fn((_auth: AuthDto, dto: { name: string; email: string }) =>
      Promise.resolve({ id: NEW_USER, name: dto.name, email: dto.email }),
    );
    addUsers = vi.fn().mockResolvedValue({});
    Object.assign(sut, {
      accountRequestRepository: repository as unknown as AccountRequestRepository,
      userAdminService: { create: createUser } as unknown as UserAdminService,
      albumService: { addUsers } as unknown as AlbumService,
    });
    mocks.event.emit.mockResolvedValue();
    mocks.user.getByEmail.mockResolvedValue(void 0);
    setRequests(true);
  });

  describe('create', () => {
    const ask = { name: 'Sam Rivera', email: 'sam.rivera@example.test', message: 'Hi' };

    it('is not found while the server is not taking requests', async () => {
      setRequests(false);
      await expect(sut.create(ask)).rejects.toBeInstanceOf(NotFoundException);
      expect(repository.create).not.toHaveBeenCalled();
    });

    it('is not found by default, when the setting was never saved', async () => {
      mocks.systemMetadata.get.mockResolvedValue({});
      await expect(sut.create(ask)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('saves the request, with no password, and tells the administrators', async () => {
      await expect(sut.create(ask)).resolves.toBeUndefined();
      expect(repository.create).toHaveBeenCalledWith({
        name: 'Sam Rivera',
        email: 'sam.rivera@example.test',
        message: 'Hi',
      });
      expect(Object.keys(repository.create.mock.calls[0][0])).not.toContain('password');
      await vi.waitFor(() =>
        expect(mocks.event.emit).toHaveBeenCalledWith(
          'AdminNotify',
          expect.objectContaining({
            type: NotificationType.SystemMessage,
            title: 'Sam Rivera asked for an account',
            systemTemplate: { version: 1, key: 'account-request-admin', args: { name: 'Sam Rivera' } },
          }),
        ),
      );
    });

    it('answers a repeated request and one for an existing account exactly like a new one', async () => {
      const fresh = await sut.create(ask);
      const repeated = await sut.create(ask);
      const existing = await sut.create({ name: 'Someone', email: 'taylor@example.test' });

      expect(repeated).toEqual(fresh);
      expect(existing).toEqual(fresh);
      // one statement for every case, so nothing slower runs only in one of them
      expect(repository.create).toHaveBeenCalledTimes(3);
      expect(repository.rows.size).toBe(1);
      await vi.waitFor(() => expect(mocks.event.emit).toHaveBeenCalledTimes(1));
    });

    it('answers the same even when telling the administrators fails', async () => {
      mocks.event.emit.mockRejectedValue(new Error('down'));
      await expect(sut.create(ask)).resolves.toBeUndefined();
    });
  });

  describe('rate limit', () => {
    it('refuses the sixth request from one address within an hour', async () => {
      const counters = new Map<string, number>();
      const store = {
        hit: vi.fn((key: string, windowSeconds: number) => {
          const count = (counters.get(key) ?? 0) + 1;
          counters.set(key, count);
          return Promise.resolve({ count, resetSeconds: windowSeconds, windowExpiresAt: '2030-01-01 00:00:00+00' });
        }),
        release: vi.fn(),
      };
      const logger = { setContext: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const guard = new RateLimitGuard(
        logger as unknown as LoggingRepository,
        new Reflector(),
        store as unknown as RateLimitRepository,
        newConfigRepositoryMock() as never,
        newCryptoRepositoryMock() as never,
      );
      const contextFor = (ip: string) =>
        ({
          getType: () => 'http',
          getHandler: () => AccountRequestController.prototype.createAccountRequest,
          switchToHttp: () => ({
            getRequest: () =>
              ({
                ip,
                headers: {},
                query: {},
                cookies: {},
                body: {},
                frameleafVia: null,
              }) as unknown as RateLimitedRequest,
            getResponse: () => ({ setHeader: vi.fn() }),
          }),
        }) as unknown as ExecutionContext;

      for (let i = 0; i < 5; i++) {
        await expect(guard.canActivate(contextFor('198.51.100.7'))).resolves.toBe(true);
      }
      const sixth = await guard.canActivate(contextFor('198.51.100.7')).catch((error: unknown) => error);
      expect(sixth).toBeInstanceOf(HttpException);
      expect((sixth as HttpException).getStatus()).toBe(429);
      // another address still gets through
      await expect(guard.canActivate(contextFor('203.0.113.9'))).resolves.toBe(true);
      expect(store.hit).toHaveBeenCalledWith('frameleaf:rate-limit:account-request:ip:198.51.100.7', 3600);
    });
  });

  describe('admin answers', () => {
    beforeEach(async () => {
      await sut.create({ name: 'Sam Rivera', email: 'sam.rivera@example.test', message: 'Hi' });
    });
    const waitingId = () => repository.rows.keys().toArray()[0];

    it('lists waiting requests for administrators only', async () => {
      await expect(sut.getWaiting(admin)).resolves.toEqual([
        expect.objectContaining({ name: 'Sam Rivera', email: 'sam.rivera@example.test', message: 'Hi' }),
      ]);
      await expect(sut.getWaiting(member)).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('refuses someone who is not an administrator', async () => {
      await expect(sut.approve(member, waitingId(), {})).rejects.toBeInstanceOf(ForbiddenException);
      await expect(sut.decline(member, waitingId())).rejects.toBeInstanceOf(ForbiddenException);
      expect(createUser).not.toHaveBeenCalled();
      expect(repository.decline).not.toHaveBeenCalled();
    });

    it('makes exactly one account with the chosen kind and storage, never an administrator', async () => {
      await sut.approve(admin, waitingId(), {
        accountKind: 'guest',
        quotaSizeInBytes: 200_000_000_000,
        // an administrator flag slipped into the body is never passed on
        ...({ isAdmin: true } as object),
      });

      expect(createUser).toHaveBeenCalledTimes(1);
      expect(createUser).toHaveBeenCalledWith(admin, {
        name: 'Sam Rivera',
        email: 'sam.rivera@example.test',
        password: '',
        passwordLink: true,
        accountKind: 'guest',
        quotaSizeInBytes: 200_000_000_000,
        isAdmin: false,
      });
      expect(repository.rows.get(waitingId())).toEqual(
        expect.objectContaining({ outcome: AccountRequestOutcome.Approved, decidedById: ADMIN }),
      );
    });

    it('makes a member account with the space each new person gets when nothing is chosen', async () => {
      await sut.approve(admin, waitingId(), {});
      const [, dto] = createUser.mock.calls[0];
      expect(dto).toEqual(expect.objectContaining({ accountKind: 'standard', isAdmin: false, passwordLink: true }));
      expect(dto).not.toHaveProperty('quotaSizeInBytes');
    });

    it('refuses a child account, which needs guardians, and keeps the request waiting', async () => {
      await expect(sut.approve(admin, waitingId(), { accountKind: 'child' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(createUser).not.toHaveBeenCalled();
      expect(repository.rows.get(waitingId())?.decidedAt).toBeNull();
    });

    it('refuses a second approval of the same request', async () => {
      await sut.approve(admin, waitingId(), {});
      await expect(sut.approve(admin, waitingId(), {})).rejects.toBeInstanceOf(BadRequestException);
      expect(createUser).toHaveBeenCalledTimes(1);
    });

    it('keeps the request waiting when the account could not be made', async () => {
      createUser.mockRejectedValueOnce(new BadRequestException('Email is not set up on this server'));
      await expect(sut.approve(admin, waitingId(), {})).rejects.toBeInstanceOf(BadRequestException);
      expect(repository.rows.get(waitingId())?.decidedAt).toBeNull();
    });

    it('counts as approved when the account was made but its password link failed', async () => {
      createUser.mockRejectedValueOnce(new Error('mail template'));
      mocks.user.getByEmail.mockResolvedValueOnce(void 0).mockResolvedValueOnce({ id: NEW_USER } as never);
      await expect(sut.approve(admin, waitingId(), { spaceIds: [SPACE] })).rejects.toThrow(
        'The account was made, but its password link could not be emailed',
      );
      expect(repository.rows.get(waitingId())?.outcome).toBe(AccountRequestOutcome.Approved);
      expect(addUsers).toHaveBeenCalledTimes(1);
    });

    it('keeps the request waiting when someone else already has an account with the address', async () => {
      mocks.user.getByEmail.mockResolvedValue({ id: MEMBER } as never);
      createUser.mockRejectedValueOnce(new BadRequestException('Email is not available'));
      await expect(sut.approve(admin, waitingId(), { spaceIds: [SPACE] })).rejects.toThrow('Email is not available');
      expect(repository.rows.get(waitingId())?.decidedAt).toBeNull();
      expect(addUsers).not.toHaveBeenCalled();
    });

    it('invites the new account to the chosen shared spaces', async () => {
      await sut.approve(admin, waitingId(), { spaceIds: [SPACE, SPACE] });
      expect(addUsers).toHaveBeenCalledTimes(1);
      expect(addUsers).toHaveBeenCalledWith(admin, SPACE, {
        albumUsers: [{ userId: NEW_USER, role: AlbumUserRole.Editor }],
      });
    });

    it('still approves when a space could not be offered', async () => {
      addUsers.mockRejectedValue(new ForbiddenException());
      await expect(sut.approve(admin, waitingId(), { spaceIds: [SPACE] })).resolves.toBeUndefined();
      expect(repository.rows.get(waitingId())?.outcome).toBe(AccountRequestOutcome.Approved);
    });

    it('declines a request, sends nothing, and refuses to decline it again', async () => {
      await expect(sut.decline(admin, waitingId())).resolves.toBeUndefined();
      expect(repository.rows.get(waitingId())).toEqual(
        expect.objectContaining({ outcome: AccountRequestOutcome.Declined, decidedById: ADMIN }),
      );
      expect(mocks.job.queue).not.toHaveBeenCalled();
      await expect(sut.decline(admin, waitingId())).rejects.toBeInstanceOf(BadRequestException);
      await expect(sut.approve(admin, waitingId(), {})).rejects.toBeInstanceOf(BadRequestException);
      expect(createUser).not.toHaveBeenCalled();
    });

    it('lets the same address ask again after a decline', async () => {
      await sut.decline(admin, waitingId());
      await sut.create({ name: 'Sam Rivera', email: 'sam.rivera@example.test' });
      expect(repository.rows.size).toBe(2);
    });
  });
});
