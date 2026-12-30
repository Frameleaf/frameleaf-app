import {
  createUserAdmin,
  deleteUserAdmin,
  restoreUserAdmin,
  updateUserAdmin,
  UserStatus,
  type UserAdminCreateDto,
  type UserAdminDeleteDto,
  type UserAdminResponseDto,
  type UserAdminUpdateDto,
} from '@frameleaf/sdk';
import { modalManager, toastManager, type ActionItem } from '@frameleaf/ui';
import {
  mdiDeleteRestore,
  mdiInformationOutline,
  mdiLockReset,
  mdiLockSmart,
  mdiPencilOutline,
  mdiPlusBoxOutline,
  mdiTrashCanOutline,
} from '@mdi/js';
import { DateTime } from 'luxon';
import type { MessageFormatter } from 'svelte-i18n';
import { goto } from '$app/navigation';
import AccountDeleteDialog from '$lib/components/frameleaf/AccountDeleteDialog.svelte';
import AccountPasswordResetDialog from '$lib/components/frameleaf/AccountPasswordResetDialog.svelte';
import AccountPinDialog from '$lib/components/frameleaf/AccountPinDialog.svelte';
import AccountRestoreDialog from '$lib/components/frameleaf/AccountRestoreDialog.svelte';
import { accountLifecycle } from '$lib/frameleaf/accounts';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
import { Route } from '$lib/route';
import type { HeaderButtonActionItem } from '$lib/types';
import { getServerErrorMessage, handleError } from '$lib/utils/handle-error';
import { getFormatter } from '$lib/utils/i18n';

const EMAIL_UNAVAILABLE_MESSAGE = 'Email is not available';
const USERNAME_UNAVAILABLE_MESSAGE = 'Username is not available';
const PASSWORD_CHARSET = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ,.-{}+!#$%/()=?';
const DEFAULT_PASSWORD_LENGTH = 16;

interface CreateUserAdminCallbacks {
  onEmailTaken?: () => void;
  onUsernameTaken?: () => void;
  onFailed?: (reason?: string) => void;
}

const computeScheduledRemovalDate = (deletedAt: string): Date =>
  DateTime.fromISO(deletedAt).plus({ days: serverConfigManager.value.userDeleteDelay }).toJSDate();

const generateTemporaryPassword = (length = DEFAULT_PASSWORD_LENGTH): string => {
  const charsetLength = PASSWORD_CHARSET.length;
  const maxUnbiased = Math.floor(2 ** 32 / charsetLength) * charsetLength;
  const sample = new Uint32Array(1);
  let output = '';

  for (let index = 0; index < length; index += 1) {
    let value: number;
    do {
      value = crypto.getRandomValues(sample)[0];
    } while (value >= maxUnbiased);
    output += PASSWORD_CHARSET[value % charsetLength];
  }

  return output;
};

export const getUserAdminsActions = ($t: MessageFormatter) => {
  const Create: ActionItem = {
    title: $t('create_user'),
    icon: mdiPlusBoxOutline,
    onAction: () => goto(Route.newUser()),
    shortcuts: { shift: true, key: 'n' },
  };

  return { Create };
};

export const getUserAdminActions = ($t: MessageFormatter, user: UserAdminResponseDto) => {
  const isDifferentUser = () => authManager.user.id !== user.id;

  const Detail: ActionItem = {
    icon: mdiInformationOutline,
    title: $t('details'),
    onAction: () => goto(Route.viewUser(user)),
  };

  const Update: ActionItem = {
    icon: mdiPencilOutline,
    title: $t('edit'),
    $if: () => accountLifecycle(user) === 'active',
    onAction: () => goto(Route.editUser(user)),
  };

  const Delete: ActionItem = {
    icon: mdiTrashCanOutline,
    title: $t('delete'),
    color: 'danger',
    $if: () => isDifferentUser() && !user.deletedAt,
    onAction: () => modalManager.show(AccountDeleteDialog, { user }),
    shortcuts: { key: 'Backspace' },
    shortcutOptions: { ignoreInputFields: true },
  };

  const Restore: HeaderButtonActionItem = {
    icon: mdiDeleteRestore,
    title: $t('restore'),
    color: 'primary',
    data: {
      title: user.deletedAt
        ? $t('admin.user_restore_scheduled_removal', { values: { date: computeScheduledRemovalDate(user.deletedAt) } })
        : undefined,
    },
    $if: () => Boolean(user.deletedAt) && user.status === UserStatus.Deleted,
    onAction: () => modalManager.show(AccountRestoreDialog, { user }),
  };

  const ResetPassword: ActionItem = {
    icon: mdiLockReset,
    title: $t('reset_password'),
    $if: isDifferentUser,
    onAction: () => modalManager.show(AccountPasswordResetDialog, { user }),
  };

  const ResetPinCode: ActionItem = {
    icon: mdiLockSmart,
    title: $t('reset_pin_code'),
    onAction: () => modalManager.show(AccountPinDialog, { user, mode: 'clear' }),
  };

  return { Detail, Update, Delete, Restore, ResetPassword, ResetPinCode };
};

/** Create a user account with optional field-level conflict handlers for email or username collisions. */
export const handleCreateUserAdmin = async (
  dto: UserAdminCreateDto,
  options?: CreateUserAdminCallbacks,
): Promise<UserAdminResponseDto | undefined> => {
  const $t = await getFormatter();

  try {
    const created = await createUserAdmin({ userAdminCreateDto: dto });
    eventManager.emit('UserAdminCreate', created);
    toastManager.primary($t('frameleaf_userpage_added', { values: { name: created.name } }));
    return created;
  } catch (error) {
    const reason = getServerErrorMessage(error);

    if (reason === EMAIL_UNAVAILABLE_MESSAGE) {
      if (options?.onEmailTaken) {
        options.onEmailTaken();
      } else {
        handleError(error, $t('frameleaf_userpage_email_taken'));
      }
      return undefined;
    }

    if (reason === USERNAME_UNAVAILABLE_MESSAGE) {
      if (options?.onUsernameTaken) {
        options.onUsernameTaken();
      } else {
        handleError(error, $t('frameleaf_userpage_username_taken', { values: { name: dto.username ?? '' } }));
      }
      return undefined;
    }

    if (options?.onFailed) {
      options.onFailed(reason);
      return undefined;
    }

    handleError(error, $t('errors.unable_to_create_user'));
  }
};

export const handleUpdateUserAdmin = async (user: UserAdminResponseDto, dto: UserAdminUpdateDto): Promise<boolean> => {
  const $t = await getFormatter();

  try {
    const updated = await updateUserAdmin({ id: user.id, userAdminUpdateDto: dto });
    eventManager.emit('UserAdminUpdate', updated);
    toastManager.primary();
    return true;
  } catch (error) {
    handleError(error, $t('errors.unable_to_update_user'));
    return false;
  }
};

export const handleDeleteUserAdmin = async (
  user: UserAdminResponseDto,
  dto: UserAdminDeleteDto,
): Promise<boolean | undefined> => {
  const $t = await getFormatter();

  try {
    const deleted = await deleteUserAdmin({ id: user.id, userAdminDeleteDto: dto });
    eventManager.emit('UserAdminDelete', deleted);
    toastManager.primary($t('frameleaf_users_removed_toast', { values: { name: user.name } }));
    return true;
  } catch (error) {
    handleError(error, $t('errors.unable_to_delete_user'));
  }
};

export const handleRestoreUserAdmin = async (user: UserAdminResponseDto): Promise<boolean> => {
  const $t = await getFormatter();

  try {
    const restored = await restoreUserAdmin({ id: user.id });
    eventManager.emit('UserAdminRestore', restored);
    toastManager.primary();
    return true;
  } catch (error) {
    handleError(error, $t('errors.unable_to_restore_user'));
    return false;
  }
};

/**
 * Generate a one-time temporary password, apply it with forced password rotation,
 * and return the plaintext value to the caller for single-view display.
 */
export const handleResetPasswordUserAdmin = async (user: UserAdminResponseDto): Promise<string | undefined> => {
  const $t = await getFormatter();

  try {
    const password = generateTemporaryPassword();
    const updated = await updateUserAdmin({
      id: user.id,
      userAdminUpdateDto: { password, shouldChangePassword: true },
    });
    eventManager.emit('UserAdminUpdate', updated);
    toastManager.primary();
    return password;
  } catch (error) {
    handleError(error, $t('errors.unable_to_reset_password'));
  }
};
