import request from 'supertest';
import { UserController } from 'src/controllers/user.controller.js';
import { Permission } from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { FrameleafLicenseService } from 'src/services/frameleaf-license.service.js';
import { PinnedCollectionService } from 'src/services/pinned-collection.service.js';
import { UserService } from 'src/services/user.service.js';
import { errorDto } from 'test/medium/responses.js';
import { ControllerContext, automock, controllerSetup, mockBaseService } from 'test/utils.js';

function createUserHarness() {
  const userService = mockBaseService(UserService);
  let context: ControllerContext;

  const init = async () => {
    context = await controllerSetup(UserController, [
      { provide: LoggingRepository, useValue: automock(LoggingRepository, { strict: false }) },
      { provide: UserService, useValue: userService },
      { provide: PinnedCollectionService, useValue: automock(PinnedCollectionService, { strict: false }) },
      { provide: FrameleafLicenseService, useValue: mockBaseService(FrameleafLicenseService) },
    ]);
  };

  const dispose = () => context.close();
  const reset = () => {
    userService.resetAllMocks();
    context.reset();
  };
  const client = () => request(context.getHttpServer());
  const authenticate = () => context.authenticate;

  return { authenticate, client, dispose, init, reset, userService };
}

describe('UserController', () => {
  const harness = createUserHarness();
  const authHeader = 'Bearer token';

  beforeAll(async () => {
    await harness.init();
    return () => harness.dispose();
  });

  beforeEach(() => {
    harness.reset();
  });

  describe('GET /users/me/unseen-count', () => {
    it('enforces UserRead permission', async () => {
      await harness.client().get('/users/me/unseen-count');

      expect(harness.authenticate()).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ permission: Permission.UserRead }) }),
      );
    });

    it('returns the unseen notification count', async () => {
      harness.userService.getUnseenCount.mockResolvedValue({ count: 7 });

      const response = await harness.client().get('/users/me/unseen-count').set('Authorization', authHeader);

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ count: 7 });
    });
  });

  describe('PUT /users/me', () => {
    it.each([
      ['email', 'Invalid input: expected email, received object'],
      ['name', 'Invalid input: expected string, received null'],
    ] as const)('rejects null %s', async (field, message) => {
      const response = await harness
        .client()
        .put('/users/me')
        .set('Authorization', authHeader)
        .send({ [field]: null });

      expect(response.status).toBe(400);
      expect(response.body).toEqual(errorDto.validationError([{ path: [field], message }]));
    });

    it('accepts clearing avatarColor with null', async () => {
      await harness.client().put('/users/me').set('Authorization', authHeader).send({ avatarColor: null });

      expect(harness.userService.updateMe).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({ avatarColor: null }),
      );
    });
  });

  describe('PUT /users/me/preferences', () => {
    const updatePreferences = (body: Record<string, unknown>) =>
      harness.client().put('/users/me/preferences').set('Authorization', authHeader).send(body);

    it.each([
      {
        label: 'non-integer download.archiveSize',
        payload: { download: { archiveSize: 1_234_567.89 } },
        path: ['download', 'archiveSize'],
        message: 'Invalid input: expected int, received number',
      },
      {
        label: 'non-boolean download.includeEmbeddedVideos',
        payload: { download: { includeEmbeddedVideos: 1_234_567.89 } },
        path: ['download', 'includeEmbeddedVideos'],
        message: 'Invalid input: expected boolean, received number',
      },
    ])('rejects $label', async ({ payload, path, message }) => {
      const response = await updatePreferences(payload);

      expect(response.status).toBe(400);
      expect(response.body).toEqual(errorDto.validationError([{ path, message }]));
    });

    it('trims and stores valid savedSearches payloads', async () => {
      const response = await updatePreferences({
        savedSearches: [{ name: ' Beach ', query: { filter: { city: { eq: 'Lisbon' } } } }],
      });

      expect(response.status).toBe(200);
      expect(harness.userService.updateMyPreferences).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({
          savedSearches: [{ name: 'Beach', query: { filter: { city: { eq: 'Lisbon' } } } }],
        }),
      );
    });

    it.each([
      { label: 'blank search name', savedSearches: [{ name: '  ', query: {} }] },
      {
        label: 'case-insensitive duplicate names',
        savedSearches: [
          { name: 'A', query: {} },
          { name: 'a', query: {} },
        ],
      },
      {
        label: 'more than 50 saved searches',
        savedSearches: Array.from({ length: 51 }, (_, idx) => ({ name: `s${idx}`, query: {} })),
      },
      { label: 'oversized query object', savedSearches: [{ name: 'big', query: { text: 'x'.repeat(9000) } }] },
      { label: 'non-object array query', savedSearches: [{ name: 'list', query: ['a'] }] },
    ])('rejects savedSearches with $label', async ({ savedSearches }) => {
      const response = await updatePreferences({ savedSearches });

      expect(response.status).toBe(400);
    });
  });

  describe('upload skips', () => {
    const validChecksum = 'ab'.repeat(32);

    it('lists upload skips with UserPreferenceRead permission and default pagination', async () => {
      harness.userService.getUploadSkips.mockResolvedValue({ enabled: true, items: [], total: 0 });

      const firstPage = await harness.client().get('/users/me/upload-skips');
      expect(firstPage.status).toBe(200);
      expect(firstPage.body).toEqual({ enabled: true, items: [], total: 0 });
      expect(harness.userService.getUploadSkips).toHaveBeenCalledWith(undefined, { limit: 50, offset: 0 });
      expect(harness.authenticate()).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ adminRoute: false, permission: Permission.UserPreferenceRead }),
        }),
      );

      await harness.client().get('/users/me/upload-skips?limit=20&offset=40');
      expect(harness.userService.getUploadSkips).toHaveBeenLastCalledWith(undefined, { limit: 20, offset: 40 });
    });

    it('rejects upload-skip limits above 500 without calling the service', async () => {
      const response = await harness.client().get('/users/me/upload-skips?limit=501');

      expect(response.status).toBe(400);
      expect(harness.userService.getUploadSkips).not.toHaveBeenCalled();
    });

    it('re-allows skipped checksums with UserPreferenceUpdate permission', async () => {
      harness.userService.allowUploadSkips.mockResolvedValue({ allowed: 1 });

      const response = await harness
        .client()
        .post('/users/me/upload-skips/allow')
        .send({ checksums: [validChecksum] });

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ allowed: 1 });
      expect(harness.userService.allowUploadSkips).toHaveBeenCalledWith(undefined, { checksums: [validChecksum] });
      expect(harness.authenticate()).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ adminRoute: false, permission: Permission.UserPreferenceUpdate }),
        }),
      );
    });

    it.each([{ checksums: [] }, { checksums: ['not-a-checksum'] }, {}])(
      'rejects invalid allow payload %j',
      async (payload) => {
        const response = await harness.client().post('/users/me/upload-skips/allow').send(payload);

        expect(response.status).toBe(400);
        expect(harness.userService.allowUploadSkips).not.toHaveBeenCalled();
      },
    );
  });

  describe('GET /users/me/preferences/history', () => {
    it('returns preference history under UserPreferenceRead permission', async () => {
      harness.userService.getMyPreferenceHistory.mockResolvedValue({ entries: [] });

      const response = await harness.client().get('/users/me/preferences/history');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ entries: [] });
      expect(harness.userService.getMyPreferenceHistory).toHaveBeenCalledWith(undefined);
      expect(harness.authenticate()).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ adminRoute: false, permission: Permission.UserPreferenceRead }),
        }),
      );
    });
  });
});
