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

/** Puts the account found by address into a picker's list, replacing its name-only entry. */
export const withAddressMatch = (candidates: UserResponseDto[], found: UserResponseDto) => [
  ...candidates.filter((user) => user.id !== found.id),
  found,
];
