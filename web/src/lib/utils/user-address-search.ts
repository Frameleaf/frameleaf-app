import { searchUsers, type UserResponseDto } from '@frameleaf/sdk';

const fullAddress = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Whether the text is a whole email address, the only kind the server looks up. */
export const isFullAddress = (typed: string) => fullAddress.test(typed.trim().toLowerCase());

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
 * Gives the matching entry of a picker's list its address, so the typed address matches it. FL-865: someone
 * the list does not hold (the server lists only people you already share with, or nobody) is added, since
 * their exact address was typed; the picker's own exclusions (yourself, current members) still apply after.
 */
export const withAddressMatch = (candidates: UserResponseDto[], found: UserResponseDto) =>
  candidates.some((user) => user.id === found.id)
    ? candidates.map((user) => (user.id === found.id ? found : user))
    : [...candidates, found];
