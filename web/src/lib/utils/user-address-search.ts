import { searchUsers, type UserResponseDto } from '@frameleaf/sdk';

const fullAddress = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * FL-1871: the people list carries names only, so an invite picker asks the server for the one account
 * with an address typed in full. Nothing is asked until the text looks like a whole address.
 */
export const findUserByAddress = async (typed: string): Promise<UserResponseDto | undefined> => {
  const email = typed.trim().toLowerCase();
  if (!fullAddress.test(email)) {
    return undefined;
  }
  try {
    const [user] = await searchUsers({ email });
    return user;
  } catch {
    return undefined;
  }
};

/**
 * Gives the matching entry of a picker's list its address, so the typed address matches it. Only people
 * already in the list can appear: the picker's own exclusions (yourself, current members) still hold.
 */
export const withAddressMatch = (candidates: UserResponseDto[], found: UserResponseDto) =>
  candidates.map((user) => (user.id === found.id ? found : user));
