import { Kysely } from 'kysely';
import { DateTime } from 'luxon';
import { FrameleafEnvironment, JobName, JobStatus, UserAvatarColor, UserMetadataKey } from 'src/enum.js';
import { ClusterGroupRepository } from 'src/repositories/cluster-group.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { FrameleafAccountRepository } from 'src/repositories/frameleaf-account.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SessionRepository } from 'src/repositories/session.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { DB } from 'src/schema/index.js';
import { UserService } from 'src/services/user.service.js';
import { DecimalSize } from 'src/utils/bytes.js';
import { mediumFactory, newMediumService } from 'test/medium.factory.js';
import { factory, newUuid } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let testDb: Kysely<DB>;

const createUserHarness = (database?: Kysely<DB>) => {
  process.env.FRAMELEAF_ENV = FrameleafEnvironment.Testing;

  const harness = newMediumService(UserService, {
    database: database ?? testDb,
    real: [
      ClusterGroupRepository,
      CryptoRepository,
      ConfigRepository,
      // FL-67: preference mutations serialize via DatabaseRepository.withUserPreferencesLock
      DatabaseRepository,
      // FL-235: Frameleaf Cloud ownership and account state resolved on GET /users/me
      FrameleafAccountRepository,
      SystemMetadataRepository,
      UserRepository,
      SessionRepository,
    ],
    mock: [LoggingRepository, JobRepository, EventRepository, WebsocketRepository],
  });

  const events = harness.ctx.getMock(EventRepository);
  // Locked rule mutations emit LockedRulesChanged
  events.emit.mockResolvedValue();

  return {
    service: harness.sut,
    env: harness.ctx,
    events,
    jobs: harness.ctx.getMock(JobRepository),
    users: harness.ctx.get(UserRepository),
  };
};

const createAuthForUser = (userId: string, options: { elevated?: boolean; isAdmin?: boolean } = {}) =>
  factory.auth({
    user: { id: userId, ...(options.isAdmin !== undefined && { isAdmin: options.isAdmin }) },
    ...(options.elevated && { session: { id: newUuid(), hasElevatedPermission: true } }),
  });

beforeAll(async () => {
  testDb = await getKyselyDB();
  const { env } = createUserHarness();
  await env.newUser({ isAdmin: true, email: 'admin@example.com' });
});

describe(UserService.name, () => {
  describe('account creation', () => {
    it('creates a new account and makes it retrievable by id', async () => {
      const { service } = createUserHarness();
      const draft = mediumFactory.userInsert({ clusterGroupId: newUuid() });
      const created = await service.createUser({ name: draft.name, email: draft.email });

      expect(created).toEqual(expect.objectContaining({ name: draft.name, email: draft.email }));
      await expect(service.get(createAuthForUser(created.id), created.id)).resolves.toMatchObject({
        name: draft.name,
        email: draft.email,
      });
    });

    it('rejects registration when the email is already in use', async () => {
      const { service } = createUserHarness();
      const draft = mediumFactory.userInsert({ clusterGroupId: newUuid() });

      await expect(service.createUser({ name: 'Test', email: draft.email })).resolves.toMatchObject({
        email: draft.email,
      });
      await expect(service.createUser({ name: 'Test', email: draft.email })).rejects.toThrow('Email is not available');
    });

    it('omits password from the response after creating a passworded account', async () => {
      const { service } = createUserHarness();
      const draft = mediumFactory.userInsert({ clusterGroupId: newUuid(), password: 'password' });
      const created = await service.createUser({ name: 'Test', email: draft.email, password: 'password' });

      expect((created as unknown as Record<string, unknown>).password).toBeUndefined();
    });
  });

  describe('directory search', () => {
    it('shows the caller their own email while redacting partner emails to empty strings (FL-865, FL-1871)', async () => {
      const { service, env } = createUserHarness();
      const { user: member } = await env.newUser();
      const { user: partner } = await env.newUser();
      await env.newPartner({ sharedById: partner.id, sharedWithId: member.id });
      const caller = factory.auth({ user: member });

      // FL-1871: non-admin members only see their own address; other users appear by name
      await expect(service.search(caller)).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: member.id, email: member.email }),
          expect.objectContaining({ id: partner.id, name: partner.name, email: '' }),
        ]),
      );
    });

    it('matches a specific account when queried by full email address (FL-1871)', async () => {
      const { service, env } = createUserHarness();
      const { user: callerUser } = await env.newUser();
      const { user: targetUser } = await env.newUser();
      const caller = factory.auth({ user: callerUser });

      await expect(service.search(caller, { email: targetUser.email })).resolves.toEqual([
        expect.objectContaining({ id: targetUser.id, email: targetUser.email }),
      ]);
    });

    it('includes email addresses for all returned users when invoked by an administrator', async () => {
      const { service, env } = createUserHarness();
      const { user: adminUser } = await env.newUser({ isAdmin: true });
      const { user: standardUser } = await env.newUser();
      const adminCaller = createAuthForUser(adminUser.id, { isAdmin: true });

      await expect(service.search(adminCaller)).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: adminUser.id, email: adminUser.email }),
          expect.objectContaining({ id: standardUser.id, email: standardUser.email }),
        ]),
      );
    });
  });

  describe('profile lookup (get)', () => {
    it('returns core profile fields for the requested user', async () => {
      const { service, env } = createUserHarness();
      const { user } = await env.newUser();

      await expect(service.get(createAuthForUser(user.id), user.id)).resolves.toEqual(
        expect.objectContaining({
          id: user.id,
          name: user.name,
          email: user.email,
        }),
      );
    });

    it('omits password from profile lookups', async () => {
      const { service, env } = createUserHarness();
      const { user } = await env.newUser();
      const profile = await service.get(createAuthForUser(user.id), user.id);

      expect((profile as unknown as Record<string, unknown>).password).toBeUndefined();
    });

    it('does not expose private fields such as shouldChangePassword or storageLabel', async () => {
      const { service, env } = createUserHarness();
      const { user } = await env.newUser();

      await expect(service.get(createAuthForUser(user.id), user.id)).resolves.not.toMatchObject({
        shouldChangePassword: expect.anything(),
        storageLabel: expect.anything(),
      });
    });
  });

  describe('current user lookup (getMe)', () => {
    it('returns the authenticated account with initial zero quota usage', async () => {
      const { service, env } = createUserHarness();
      const { user } = await env.newUser();
      const caller = factory.auth({ user });

      await expect(service.getMe(caller)).resolves.toEqual(
        expect.objectContaining({ id: user.id, email: user.email, quotaUsageInBytes: 0 }),
      );
    });

    it('reports current supporter key summaries and ignores prior product license payloads (FL-156)', async () => {
      const { service, env, users } = createUserHarness();
      const { user } = await env.newUser();
      const caller = createAuthForUser(user.id);

      await users.upsertMetadata(user.id, {
        key: UserMetadataKey.License,
        value: { licenseKey: 'IMCL-FF69', activationKey: 'x', activatedAt: '2026-09-01T00:00:00.000Z' } as never,
      });
      await expect(service.getMe(caller)).resolves.toMatchObject({ license: null });

      await users.upsertMetadata(user.id, {
        key: UserMetadataKey.License,
        value: { kind: 'individual', keyHint: 'CMSF', activatedAt: '2026-09-25T00:00:00.000Z' },
      });
      await expect(service.getMe(caller)).resolves.toMatchObject({
        license: {
          kind: 'individual',
          keyHint: 'CMSF',
          activatedAt: new Date('2026-09-25T00:00:00.000Z'),
        },
      });
    });
  });

  describe('self profile updates (updateMe)', () => {
    it('persists profile edits and advances the updatedAt timestamp', async () => {
      const { service, env } = createUserHarness();
      const { user, result: initial } = await env.newUser();
      const caller = createAuthForUser(user.id);
      const updatedName = `${initial.name} Updated`;

      const updated = await service.updateMe(caller, { name: updatedName });

      expect(initial.updatedAt).toBeDefined();
      expect(updated.updatedAt).toBeDefined();
      expect(initial.updatedAt).not.toEqual(updated.updatedAt);

      await expect(service.getMe(caller)).resolves.toMatchObject({
        name: updatedName,
        updatedAt: updated.updatedAt,
      });
    });

    it('updates the display name', async () => {
      const { service, env } = createUserHarness();
      const { user } = await env.newUser();
      const caller = createAuthForUser(user.id);
      const patch = { name: 'Name' };

      await expect(service.updateMe(caller, patch)).resolves.toMatchObject(patch);
      await expect(service.getMe(caller)).resolves.toMatchObject(patch);
    });

    it('updates the email address', async () => {
      const { service, env } = createUserHarness();
      const { user } = await env.newUser();
      const caller = createAuthForUser(user.id);
      const patch = { email: 'updated@example.com' };

      await expect(service.updateMe(caller, patch)).resolves.toMatchObject(patch);
      await expect(service.getMe(caller)).resolves.toMatchObject(patch);
    });

    it('rejects changing email to an address already owned by another account', async () => {
      const { service, env } = createUserHarness();
      const { user: existingOwner } = await env.newUser();
      const { user: editor } = await env.newUser();
      const caller = createAuthForUser(editor.id);

      await expect(service.updateMe(caller, { email: existingOwner.email })).rejects.toThrow('Email is not available');
    });

    it('updates the avatar color', async () => {
      const { service, env } = createUserHarness();
      const { user } = await env.newUser();
      const caller = createAuthForUser(user.id);
      const patch = { avatarColor: UserAvatarColor.Blue };

      await expect(service.updateMe(caller, patch)).resolves.toMatchObject(patch);
      await expect(service.getMe(caller)).resolves.toMatchObject(patch);
    });

    it('clears shouldChangePassword when a new password is saved', async () => {
      const { service, env } = createUserHarness();
      const { user } = await env.newUser({ shouldChangePassword: true });
      const caller = createAuthForUser(user.id);

      await expect(service.updateMe(caller, { password: 'super-secret' })).resolves.toMatchObject({
        shouldChangePassword: false,
      });
      await expect(service.getMe(caller)).resolves.toMatchObject({ shouldChangePassword: false });
    });
  });

  describe('user preference updates (updateMyPreferences)', () => {
    it('preserves hidden saved searches referencing Locked people when edited from a locked session (FL-49)', async () => {
      const { service, env } = createUserHarness();
      const { user } = await env.newUser();
      const unlockedAuth = createAuthForUser(user.id, { elevated: true });
      const lockedAuth = createAuthForUser(user.id);
      const suppressedPersonId = newUuid();

      const publicSearch = { name: 'Beach', query: { filter: { city: { eq: 'Lisbon' } } } };
      const hiddenSearch = { name: 'Private', query: { filter: { personIds: { any: [suppressedPersonId] } } } };

      await expect(service.getMyPreferences(lockedAuth)).resolves.toMatchObject({ savedSearches: [] });

      await service.updateMyPreferences(unlockedAuth, {
        savedSearches: [publicSearch, hiddenSearch],
        privacy: { suppression: { personIds: [suppressedPersonId] } },
      });

      await expect(service.getMyPreferences(unlockedAuth)).resolves.toMatchObject({
        savedSearches: [publicSearch, hiddenSearch],
      });

      const lockedSnapshot = await service.getMyPreferences(lockedAuth);
      expect(lockedSnapshot.savedSearches).toEqual([publicSearch]);

      // Replacing savedSearches from a locked session preserves unseen locked-person entries
      const replacementSearch = { name: 'Snow', query: { filter: { city: { eq: 'Banff' } } } };
      await service.updateMyPreferences(lockedAuth, {
        savedSearches: [replacementSearch],
        expectedRevision: lockedSnapshot.revision,
      });

      await expect(service.getMyPreferences(unlockedAuth)).resolves.toMatchObject({
        savedSearches: [replacementSearch, hiddenSearch],
      });
      await expect(service.getMyPreferences(lockedAuth)).resolves.toMatchObject({
        savedSearches: [replacementSearch],
      });

      // An unlocked session can clear the full list
      await service.updateMyPreferences(unlockedAuth, { savedSearches: [] });
      await expect(service.getMyPreferences(unlockedAuth)).resolves.toMatchObject({ savedSearches: [] });
    });

    it('marks user sessions for sync reset only when Locked suppression rules change (FL-218)', async () => {
      const { service, env } = createUserHarness();
      const { user } = await env.newUser();
      const { session: primaryDevice } = await env.newSession({ userId: user.id });
      const { session: secondaryDevice } = await env.newSession({ userId: user.id });
      const unlockedAuth = createAuthForUser(user.id, { elevated: true });

      const allSessionsMarkedForReset = async () => {
        const records = await testDb
          .selectFrom('session')
          .select(['id', 'isPendingSyncReset'])
          .where('id', 'in', [primaryDevice.id, secondaryDevice.id])
          .execute();
        return records.every((record) => record.isPendingSyncReset);
      };

      await service.updateMyPreferences(unlockedAuth, { memories: { enabled: false }, ratings: { enabled: false } });
      await expect(allSessionsMarkedForReset()).resolves.toBe(false);

      await service.updateMyPreferences(unlockedAuth, { privacy: { suppression: { personIds: [newUuid()] } } });
      await expect(allSessionsMarkedForReset()).resolves.toBe(true);
    });

    it('toggles memories.enabled from its default value', async () => {
      const { service, env } = createUserHarness();
      const { user } = await env.newUser();
      const caller = createAuthForUser(user.id);
      const patch = { memories: { enabled: false } };

      await expect(service.getMyPreferences(caller)).resolves.toMatchObject({ memories: { enabled: true } });
      await expect(service.updateMyPreferences(caller, patch)).resolves.toMatchObject(patch);
      await expect(service.getMyPreferences(caller)).resolves.toMatchObject(patch);
    });

    it('updates download.archiveSize from its 4 GB decimal default', async () => {
      const { service, env } = createUserHarness();
      const { user } = await env.newUser();
      const caller = createAuthForUser(user.id);
      const patch = { download: { archiveSize: 1_234_567 } };

      await expect(service.getMyPreferences(caller)).resolves.toMatchObject({
        // D5: archive sizes use decimal gigabytes (4 GB)
        download: { archiveSize: 4 * DecimalSize.GB },
      });
      await expect(service.updateMyPreferences(caller, patch)).resolves.toMatchObject(patch);
      await expect(service.getMyPreferences(caller)).resolves.toMatchObject(patch);
    });

    it('updates download.includeEmbeddedVideos from false to true', async () => {
      const { service, env } = createUserHarness();
      const { user } = await env.newUser();
      const caller = createAuthForUser(user.id);
      const patch = { download: { includeEmbeddedVideos: true } };

      await expect(service.getMyPreferences(caller)).resolves.toMatchObject({
        download: { includeEmbeddedVideos: false },
      });
      await expect(service.updateMyPreferences(caller, patch)).resolves.toMatchObject(patch);
      await expect(service.getMyPreferences(caller)).resolves.toMatchObject(patch);
    });

    it('updates people.minimumFaces from its default of 3', async () => {
      const { service, env } = createUserHarness();
      const { user } = await env.newUser();
      const caller = createAuthForUser(user.id);
      const patch = { people: { minimumFaces: 2 } };

      await expect(service.getMyPreferences(caller)).resolves.toMatchObject({ people: { minimumFaces: 3 } });
      await expect(service.updateMyPreferences(caller, patch)).resolves.toMatchObject(patch);
      await expect(service.getMyPreferences(caller)).resolves.toMatchObject(patch);
    });

    it('requires an unlocked session to edit Locked rules and masks them from locked sessions (FL-67)', async () => {
      const { service, env } = createUserHarness();
      const { user } = await env.newUser();
      const lockedAuth = createAuthForUser(user.id);
      const unlockedAuth = createAuthForUser(user.id, { elevated: true });
      const suppressedTagId = newUuid();

      await expect(
        service.updateMyPreferences(lockedAuth, { privacy: { suppression: { tagIds: [suppressedTagId] } } }),
      ).rejects.toThrow('Unlock with your PIN before changing Locked rules');

      await expect(
        service.updateMyPreferences(unlockedAuth, {
          privacy: { suppression: { tagIds: [suppressedTagId], scope: 'visible' } },
        }),
      ).resolves.toMatchObject({
        privacy: { suppression: { tagIds: [suppressedTagId], scope: 'visible' } },
      });

      await expect(service.getMyPreferences(lockedAuth)).resolves.toMatchObject({
        privacy: { suppression: { tagIds: [], personIds: [], petIds: [], scope: 'visible' } },
      });
      await expect(service.getMyPreferences(unlockedAuth)).resolves.toMatchObject({
        privacy: { suppression: { tagIds: [suppressedTagId] } },
      });
    });

    it('allows only one concurrent preference save when two writes share the same expectedRevision (FL-67)', async () => {
      const { service, env } = createUserHarness();
      const { user } = await env.newUser();
      const unlockedAuth = createAuthForUser(user.id, { elevated: true });
      const { revision } = await service.getMyPreferences(unlockedAuth);

      const outcomes = await Promise.allSettled([
        service.updateMyPreferences(unlockedAuth, {
          expectedRevision: revision,
          privacy: { suppression: { tagIds: [newUuid()] } },
        }),
        service.updateMyPreferences(unlockedAuth, {
          expectedRevision: revision,
          privacy: { suppression: { scope: 'visible' } },
        }),
      ]);

      expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
      expect(outcomes.filter((outcome) => outcome.status === 'rejected')).toHaveLength(1);
    });
  });

  describe('scheduled user deletion sweep (handleUserDeleteCheck)', { concurrent: false }, () => {
    beforeEach(async () => {
      const { service, env } = createUserHarness();
      // Run sequentially so config updates to user.deleteDelay do not race across cases
      const currentConfig = await service.getConfig({ withCache: false });
      currentConfig.user.deleteDelay = 7;
      await env.updateConfig(currentConfig);
    });

    it('succeeds and enqueues no jobs when no accounts are marked deleted', async () => {
      const { service, jobs } = createUserHarness();
      jobs.queueAll.mockResolvedValue(undefined);

      await expect(service.handleUserDeleteCheck()).resolves.toEqual(JobStatus.Success);
      expect(jobs.queueAll).toHaveBeenCalledExactlyOnceWith([]);
    });

    it('enqueues a UserDelete job for an account past the deletion delay', async () => {
      const { service, env, jobs } = createUserHarness(await getKyselyDB());
      const { user } = await env.newUser({ deletedAt: DateTime.now().minus({ days: 60 }).toJSDate() });
      jobs.queueAll.mockResolvedValue(undefined);

      await expect(service.handleUserDeleteCheck()).resolves.toEqual(JobStatus.Success);
      expect(jobs.queueAll).toHaveBeenCalledExactlyOnceWith([{ name: JobName.UserDelete, data: { id: user.id } }]);
    });

    it('skips an account deleted more recently than the default delay', async () => {
      const { service, env, jobs } = createUserHarness(await getKyselyDB());
      await env.newUser({ deletedAt: DateTime.now().minus({ days: 5 }).toJSDate() });
      jobs.queueAll.mockResolvedValue(undefined);

      await expect(service.handleUserDeleteCheck()).resolves.toEqual(JobStatus.Success);
      expect(jobs.queueAll).toHaveBeenCalledExactlyOnceWith([]);
    });

    it('honors a custom user.deleteDelay configuration value', async () => {
      const { service, env, jobs } = createUserHarness(await getKyselyDB());
      await env.newUser({ deletedAt: DateTime.now().minus({ days: 25 }).toJSDate() });
      jobs.queueAll.mockResolvedValue(undefined);

      const currentConfig = await service.getConfig({ withCache: false });
      currentConfig.user.deleteDelay = 30;
      await env.updateConfig(currentConfig);

      await expect(service.handleUserDeleteCheck()).resolves.toEqual(JobStatus.Success);
      expect(jobs.queueAll).toHaveBeenCalledExactlyOnceWith([]);
    });
  });
});
