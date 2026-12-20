import request from 'supertest';
import { UserAdminController } from 'src/controllers/user-admin.controller.js';
import { UserAdminCreateDto } from 'src/dtos/user.dto.js';
import { Permission } from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { UserAdminService } from 'src/services/user-admin.service.js';
import { errorDto } from 'test/medium/responses.js';
import { factory } from 'test/small.factory.js';
import { ControllerContext, automock, controllerSetup, mockBaseService } from 'test/utils.js';

function createUserAdminHarness() {
  const adminService = mockBaseService(UserAdminService);
  let context: ControllerContext;

  const init = async () => {
    context = await controllerSetup(UserAdminController, [
      { provide: LoggingRepository, useValue: automock(LoggingRepository, { strict: false }) },
      { provide: UserAdminService, useValue: adminService },
    ]);
  };

  const dispose = () => context.close();
  const reset = () => {
    adminService.resetAllMocks();
    context.reset();
  };
  const client = () => request(context.getHttpServer());
  const authenticate = () => context.authenticate;

  return { adminService, authenticate, client, dispose, init, reset };
}

describe('UserAdminController', () => {
  const harness = createUserAdminHarness();
  const authHeader = 'Bearer token';

  beforeAll(async () => {
    await harness.init();
    return () => harness.dispose();
  });

  beforeEach(() => {
    harness.reset();
  });

  describe('POST /admin/users', () => {
    it.each(['pinCode', 'avatarColor'] as const)('accepts null %s during user creation', async (nullableField) => {
      await harness
        .client()
        .post('/admin/users')
        .send({
          name: 'Test user',
          email: 'test@example.com',
          password: 'password',
          [nullableField]: null,
        });

      expect(harness.adminService.create).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({ [nullableField]: null }),
      );
    });

    it.each([
      ['password', 'Invalid input: expected string, received null'],
      ['email', 'Invalid input: expected email, received object'],
      ['name', 'Invalid input: expected string, received null'],
      ['shouldChangePassword', 'Invalid input: expected boolean, received null'],
      ['notify', 'Invalid input: expected boolean, received null'],
    ] as const)('rejects null %s during user creation', async (field, message) => {
      const response = await harness
        .client()
        .post('/admin/users')
        .set('Authorization', authHeader)
        .send({ email: 'member@example.test', password: 'test', name: 'Test User', [field]: null });

      expect(response.status).toBe(400);
      expect(response.body).toEqual(errorDto.validationError([{ path: [field], message }]));
    });

    it('rejects non-integer quotaSizeInBytes values', async () => {
      const payload: UserAdminCreateDto = {
        email: 'member@example.test',
        password: 'test',
        name: 'Test User',
        quotaSizeInBytes: 1.2,
      };

      const response = await harness.client().post('/admin/users').set('Authorization', authHeader).send(payload);

      expect(response.status).toBe(400);
      expect(response.body).toEqual(
        errorDto.validationError([
          { path: ['quotaSizeInBytes'], message: 'Invalid input: expected int, received number' },
        ]),
      );
    });
  });

  describe('PUT /admin/users/:id', () => {
    it('rejects non-integer quotaSizeInBytes values on update', async () => {
      const response = await harness
        .client()
        .put(`/admin/users/${factory.uuid()}`)
        .set('Authorization', authHeader)
        .send({ quotaSizeInBytes: 1.2 });

      expect(response.status).toBe(400);
      expect(response.body).toEqual(
        errorDto.validationError([
          { path: ['quotaSizeInBytes'], message: 'Invalid input: expected int, received number' },
        ]),
      );
    });

    it.each(['pinCode', 'avatarColor', 'email'] as const)('accepts null %s on user update', async (nullableField) => {
      const userId = factory.uuid();

      await harness
        .client()
        .put(`/admin/users/${userId}`)
        .send({ [nullableField]: null });

      expect(harness.adminService.update).toHaveBeenCalledWith(
        undefined,
        userId,
        expect.objectContaining({ [nullableField]: null }),
      );
    });

    it.each([
      ['password', 'Invalid input: expected string, received null'],
      ['name', 'Invalid input: expected string, received null'],
      ['shouldChangePassword', 'Invalid input: expected boolean, received null'],
    ] as const)('rejects null %s on user update', async (field, message) => {
      const response = await harness
        .client()
        .put(`/admin/users/${factory.uuid()}`)
        .set('Authorization', authHeader)
        .send({ [field]: null });

      expect(response.status).toBe(400);
      expect(response.body).toEqual(errorDto.validationError([{ path: [field], message }]));
    });
  });

  describe('GET /admin/users/:id/history', () => {
    it('forwards pagination query parameters to getHistory', async () => {
      const userId = factory.uuid();

      const response = await harness.client().get(`/admin/users/${userId}/history`).query({ take: 20 });

      expect(response.status).toBe(200);
      expect(harness.adminService.getHistory).toHaveBeenCalledWith(undefined, userId, { take: 20 });
    });

    it.each([
      { label: 'take above 200', query: { take: 201 } },
      { label: 'non-UUID before cursor', query: { before: 'not-a-uuid' } },
    ])('rejects history queries with $label', async ({ query }) => {
      const response = await harness
        .client()
        .get(`/admin/users/${factory.uuid()}/history`)
        .query(query)
        .set('Authorization', authHeader);

      expect(response.status).toBe(400);
    });
  });

  describe('DELETE /admin/users/:id/sessions/:sessionId', () => {
    it('deletes a user session with both UUID path parameters and responds 204', async () => {
      const userId = factory.uuid();
      const sessionId = factory.uuid();

      const response = await harness.client().delete(`/admin/users/${userId}/sessions/${sessionId}`);

      expect(response.status).toBe(204);
      expect(harness.adminService.deleteSession).toHaveBeenCalledWith(undefined, userId, sessionId);
    });

    it('rejects non-UUID sessionId path parameter', async () => {
      const response = await harness
        .client()
        .delete(`/admin/users/${factory.uuid()}/sessions/not-a-uuid`)
        .set('Authorization', authHeader);

      expect(response.status).toBe(400);
      expect(response.body).toEqual(errorDto.validationError([{ path: ['sessionId'], message: 'Invalid UUID' }]));
    });
  });

  describe('GET /admin/users/:id/pin-code', () => {
    it('returns the user authentication factor state for a valid UUID', async () => {
      const userId = factory.uuid();
      const pinState = { pinCode: true, twoFactorEnabled: false, passkeys: 0 };
      harness.adminService.getPinCodeState.mockResolvedValue(pinState);

      const response = await harness.client().get(`/admin/users/${userId}/pin-code`);

      expect(response.status).toBe(200);
      expect(response.body).toEqual(pinState);
      expect(harness.adminService.getPinCodeState).toHaveBeenCalledWith(undefined, userId);
    });

    it('enforces adminRoute with AdminUserRead permission', async () => {
      harness.adminService.getPinCodeState.mockResolvedValue({ pinCode: false, twoFactorEnabled: false, passkeys: 0 });

      await harness.client().get(`/admin/users/${factory.uuid()}/pin-code`);

      expect(harness.authenticate()).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ adminRoute: true, permission: Permission.AdminUserRead }),
        }),
      );
    });

    it('rejects non-UUID user id without calling getPinCodeState', async () => {
      const response = await harness.client().get('/admin/users/not-a-uuid/pin-code');

      expect(response.status).toBe(400);
      expect(harness.adminService.getPinCodeState).not.toHaveBeenCalled();
    });
  });
});
