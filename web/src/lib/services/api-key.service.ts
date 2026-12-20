import {
  createApiKey,
  deleteApiKey,
  rotateApiKey,
  updateApiKey,
  type ApiKeyCreateDto,
  type ApiKeyResponseDto,
  type ApiKeyUpdateDto,
} from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import type { MessageFormatter } from 'svelte-i18n';
import { confirmFrameleaf } from '$lib/frameleaf/confirm';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { handleError } from '$lib/utils/handle-error';
import { getFormatter } from '$lib/utils/i18n';

const validateApiKeyInput = (
  $t: MessageFormatter,
  name: string | undefined,
  permissions: string[] | undefined,
  requirePermissions: boolean,
): boolean => {
  if (!name) {
    toastManager.warning($t('api_key_empty'));
    return false;
  }

  const missingPermissions = requirePermissions
    ? !permissions?.length
    : permissions !== undefined && permissions.length === 0;
  if (missingPermissions) {
    toastManager.warning($t('permission_empty'));
    return false;
  }

  return true;
};

/** Create a new API key and emit only its metadata without retaining the secret value. */
export const handleCreateApiKey = async (dto: ApiKeyCreateDto) => {
  const $t = await getFormatter();
  if (!validateApiKeyInput($t, dto.name, dto.permissions, true)) {
    return;
  }

  try {
    const created = await createApiKey({ apiKeyCreateDto: dto });
    eventManager.emit('ApiKeyCreate', created.apiKey);
    return created;
  } catch (error) {
    handleError(error, $t('errors.unable_to_create_api_key'));
  }
};

export const handleUpdateApiKey = async (apiKey: { id: string }, dto: ApiKeyUpdateDto) => {
  const $t = await getFormatter();
  if (!validateApiKeyInput($t, dto.name, dto.permissions, false)) {
    return;
  }

  try {
    const updated = await updateApiKey({ id: apiKey.id, apiKeyUpdateDto: dto });
    eventManager.emit('ApiKeyUpdate', updated);
    toastManager.primary($t('saved_api_key'));
    return true;
  } catch (error) {
    handleError(error, $t('errors.unable_to_save_api_key'));
  }
};

/** Rotate an API key after confirmation, returning the one-time replacement secret. */
export const handleRotateApiKey = async (apiKey: ApiKeyResponseDto) => {
  const $t = await getFormatter();

  const approved = await confirmFrameleaf({
    title: $t('frameleaf_access_key_rotate_title', { values: { name: apiKey.name } }),
    prompt: $t('frameleaf_access_key_rotate_prompt', { values: { name: apiKey.name } }),
    confirmText: $t('frameleaf_access_key_replace'),
  });
  if (!approved) {
    return;
  }

  try {
    const rotated = await rotateApiKey({ id: apiKey.id });
    eventManager.emit('ApiKeyUpdate', rotated.apiKey);
    return rotated;
  } catch (error) {
    handleError(error, $t('errors.something_went_wrong'));
  }
};

export const handleDeleteApiKey = async (apiKey: ApiKeyResponseDto) => {
  const $t = await getFormatter();

  const approved = await confirmFrameleaf({
    title: $t('frameleaf_access_key_delete_title', { values: { name: apiKey.name } }),
    prompt: $t('frameleaf_access_key_delete_prompt', { values: { name: apiKey.name } }),
    confirmText: $t('frameleaf_access_key_delete'),
    danger: true,
  });
  if (!approved) {
    return;
  }

  try {
    await deleteApiKey({ id: apiKey.id });
    eventManager.emit('ApiKeyDelete', apiKey);
    toastManager.primary($t('removed_api_key', { values: { name: apiKey.name } }));
  } catch (error) {
    handleError(error, $t('errors.unable_to_remove_api_key'));
  }
};

/** Display name for the browser that registered a Save to Frameleaf extension key. */
export const extensionBrowser = (apiKey: Pick<ApiKeyResponseDto, 'signedInFrom'>): 'Edge' | 'Chrome' =>
  apiKey.signedInFrom === 'edge' ? 'Edge' : 'Chrome';

/** Revoke a browser extension's access key after explicit user confirmation. */
export const handleRemoveExtensionAccess = async (apiKey: ApiKeyResponseDto): Promise<boolean> => {
  const $t = await getFormatter();

  const approved = await confirmFrameleaf({
    title: $t('frameleaf_access_key_extension_remove_title', { values: { name: apiKey.name } }),
    prompt: $t('frameleaf_access_key_extension_remove_help', { values: { browser: extensionBrowser(apiKey) } }),
    confirmText: $t('frameleaf_access_key_extension_remove'),
    danger: true,
  });
  if (!approved) {
    return false;
  }

  try {
    await deleteApiKey({ id: apiKey.id });
    eventManager.emit('ApiKeyDelete', apiKey);
    toastManager.primary($t('frameleaf_access_key_extension_removed', { values: { name: apiKey.name } }));
    return true;
  } catch (error) {
    handleError(error, $t('errors.unable_to_remove_api_key'));
    return false;
  }
};
