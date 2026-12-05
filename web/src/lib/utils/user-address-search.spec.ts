import type { UserResponseDto } from '@frameleaf/sdk';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { findUserByAddress } from '$lib/utils/user-address-search';

describe('findUserByAddress', () => {
  it('asks the server only once a whole address is typed', async () => {
    const user = { id: 'u1', email: 'ana@example.com' } as UserResponseDto;
    sdkMock.searchUsers.mockResolvedValue([user]);

    await expect(findUserByAddress('ana@exam')).resolves.toBeUndefined();
    expect(sdkMock.searchUsers).not.toHaveBeenCalled();

    await expect(findUserByAddress(' Ana@Example.com ')).resolves.toBe(user);
    expect(sdkMock.searchUsers).toHaveBeenCalledWith({ email: 'ana@example.com' });
  });
});
