import { getLegacyContact, type LegacyContactResponseDto } from '@frameleaf/sdk';

/**
 * FL-851: your own legacy contact, shared by the banner drawn over every page and by its settings page,
 * so cancelling a request in one is seen at once in the other.
 * ponytail: read when the app opens and when the settings page does; a request made while a tab stays open
 * shows on the next load (the owner is also told by a notice and by email). Refresh on the notice if that
 * proves too slow.
 */
export const legacyContact = $state<{ mine: LegacyContactResponseDto | null }>({ mine: null });

export const loadLegacyContact = async () => {
  legacyContact.mine = await getLegacyContact();
  return legacyContact.mine;
};
