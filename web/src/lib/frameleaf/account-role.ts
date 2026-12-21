import type { UserAdminResponseDto } from '@frameleaf/sdk';
import type { MessageFormatter } from 'svelte-i18n';
import { formatDate } from '$lib/frameleaf/date-format';

export type AccountRoleUser = Pick<UserAdminResponseDto, 'isAdmin' | 'accountKind' | 'guardianIds' | 'accessEndsAt'>;

/**
 * The account type line an administrator sees beside a person: Child (with their guardians), Guest
 * (with the date access ends), Administrator or Member. The Users list and a group's member list both
 * use it, so a child or guest is never shown as a plain member.
 */
export const describeAccountRole = (
  translate: MessageFormatter,
  user: AccountRoleUser,
  users: ReadonlyArray<Pick<UserAdminResponseDto, 'id' | 'name'>>,
  locale?: string,
): string => {
  if (user.accountKind === 'child') {
    const guardianNames = (user.guardianIds ?? [])
      .map((guardianId) => users.find((entry) => entry.id === guardianId)?.name)
      .filter(Boolean);
    return guardianNames.length > 0
      ? translate('frameleaf_users_detail_child', { values: { guardian: guardianNames.join(', ') } })
      : translate('frameleaf_userpage_kind_child');
  }
  if (user.accountKind === 'guest') {
    return user.accessEndsAt
      ? translate('frameleaf_users_detail_guest_until', {
          values: {
            date: formatDate(new Date(user.accessEndsAt), { day: 'numeric', month: 'short', year: 'numeric' }, locale),
          },
        })
      : translate('frameleaf_userpage_kind_guest');
  }
  return user.isAdmin ? translate('frameleaf_users_role_admin') : translate('frameleaf_userpage_role_member');
};
