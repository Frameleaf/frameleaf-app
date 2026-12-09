/**
 * FL-814: what kind of account someone has. Stored and sent as a plain string (`user.accountKind`), never as a
 * response enum, so native apps that decode strictly keep working when a kind is added.
 */
export const AccountKind = {
  Standard: 'standard',
  Child: 'child',
  Guest: 'guest',
} as const;

export const ACCOUNT_KINDS = [AccountKind.Standard, AccountKind.Child, AccountKind.Guest] as const;

export type AccountKindValue = (typeof ACCOUNT_KINDS)[number];

export const isChildAccount = (user: { accountKind?: string | null }) => user.accountKind === AccountKind.Child;

/** FL-814: whether an account's access has ended (its `accessEndsAt` has passed). */
export const accessHasEnded = (user: { accessEndsAt?: Date | string | null }, now = new Date()) =>
  !!user.accessEndsAt && new Date(user.accessEndsAt).getTime() <= now.getTime();

export const ACCESS_ENDED_MESSAGE = 'Your access to this server has ended. Ask an administrator to extend it.';
export const CHILD_PUBLIC_LINK_MESSAGE = 'Child accounts cannot make public links.';
export const CHILD_PARTNER_MESSAGE = 'Child accounts can share their library only with their guardians.';
export const CHILD_GUARDIAN_PARTNER_MESSAGE = 'Sharing with a guardian stays on for a child account.';
export const CHILD_CLOUD_MESSAGE = 'Child accounts cannot sign in with Frameleaf Cloud.';
