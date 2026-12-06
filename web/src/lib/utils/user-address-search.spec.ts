import type { UserResponseDto } from '@frameleaf/sdk';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { findUserByAddress, withAddressMatch } from '$lib/utils/user-address-search';

describe('findUserByAddress', () => {
  it('asks the server only once a whole address is typed', async () => {
    const user = { id: 'u1', email: 'ana@example.com' } as UserResponseDto;
    sdkMock.searchUsers.mockResolvedValue([user]);

    await expect(findUserByAddress('ana@exam')).resolves.toBeUndefined();
    expect(sdkMock.searchUsers).not.toHaveBeenCalled();

    await expect(findUserByAddress(' Ana@Example.com ')).resolves.toBe(user);
    expect(sdkMock.searchUsers).toHaveBeenCalledWith({ email: 'ana@example.com' });
  });

  it('fills in an address for someone already in the list', () => {
    const found = { id: 'u1', name: 'Ana', email: 'ana@example.com' } as UserResponseDto;
    const other = { id: 'u2', name: 'Ben', email: '' } as UserResponseDto;

    expect(withAddressMatch([{ ...found, email: '' }, other], found)).toEqual([found, other]);
  });

  it('adds someone the list does not hold once their exact address is typed (FL-865)', () => {
    const found = { id: 'u1', name: 'Ana', email: 'ana@example.com' } as UserResponseDto;
    const other = { id: 'u2', name: 'Ben', email: '' } as UserResponseDto;

    expect(withAddressMatch([other], found)).toEqual([other, found]);
  });
});
