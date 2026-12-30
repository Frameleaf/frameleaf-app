import { deleteUserAdmin, updateUserAdmin } from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { eventManager } from '$lib/managers/event-manager.svelte';
import {
  getUserAdminActions,
  handleDeleteUserAdmin,
  handleResetPasswordUserAdmin,
} from '$lib/services/user-admin.service';
import { userAdminFactory } from '@test-data/factories/user-factory';

vi.mock('@frameleaf/sdk', async (original) => ({
  ...(await original<typeof import('@frameleaf/sdk')>()),
  deleteUserAdmin: vi.fn(),
  updateUserAdmin: vi.fn(),
}));
vi.mock('@frameleaf/ui', async (original) => ({
  ...(await original<typeof import('@frameleaf/ui')>()),
  toastManager: { primary: vi.fn() },
}));
vi.mock('$lib/managers/server-config-manager.svelte', () => ({
  serverConfigManager: { value: { userDeleteDelay: 7 } },
}));
vi.mock('$lib/utils/i18n', async (original) => ({
  ...(await original<typeof import('$lib/utils/i18n')>()),
  getFormatter: async () => (key: string) => key,
}));

describe('getUserAdminActions', () => {
  it('names a removal date only for an account that is being removed (FL-2122)', () => {
    const $t = vi.fn((key: string) => key);
    getUserAdminActions($t as never, userAdminFactory.build({ deletedAt: null }));
    expect($t).not.toHaveBeenCalledWith('admin.user_restore_scheduled_removal', expect.anything());

    getUserAdminActions($t as never, userAdminFactory.build({ deletedAt: '2026-12-01T00:00:00.000Z' }));
    const [, options] = $t.mock.calls.find(([key]) => key === 'admin.user_restore_scheduled_removal') as never as [
      string,
      { values: { date: Date } },
    ];
    expect(options.values.date.getTime()).not.toBeNaN();
  });
});

it('says who was removed (FL-2513)', async () => {
  const user = userAdminFactory.build({ name: 'Ana' });
  vi.mocked(deleteUserAdmin).mockResolvedValue(user);
  await handleDeleteUserAdmin(user, {} as never);
  expect(toastManager.primary).toHaveBeenCalledWith('frameleaf_users_removed_toast');
});

describe('admin password reset', () => {
  it('uses unbiased rejection sampling and sends the generated password only to the reset endpoint', async () => {
    const user = userAdminFactory.build();
    const charsetLength = 77;
    const maxValidSample = Math.floor(2 ** 32 / charsetLength) * charsetLength - 1;
    const sequence = [0xff_ff_ff_ff, 0, maxValidSample];
    let calls = 0;
    vi.spyOn(crypto, 'getRandomValues').mockImplementation(<T extends ArrayBufferView | null>(buffer: T): T => {
      const sample = buffer as Uint32Array;
      if (calls === 0) {
        sample[0] = sequence[0];
      } else {
        sample[0] = calls % 2 === 1 ? sequence[1] : sequence[2];
      }
      calls += 1;
      return buffer;
    });
    vi.mocked(updateUserAdmin).mockResolvedValue(user);
    const emit = vi.spyOn(eventManager, 'emit');
    const password = await handleResetPasswordUserAdmin(user);
    expect(password).toBe('0?'.repeat(8));
    // 1 rejected out-of-range sample (0xffffffff) + 16 accepted samples
    expect(calls).toBe(17);
    expect(crypto.getRandomValues).toHaveBeenCalledTimes(17);
    expect(updateUserAdmin).toHaveBeenCalledExactlyOnceWith({
      id: user.id,
      userAdminUpdateDto: { password, shouldChangePassword: true },
    });
    expect(emit).toHaveBeenCalledExactlyOnceWith('UserAdminUpdate', user);
    expect(toastManager.primary).toHaveBeenCalledOnce();
  });
});
