import {
  getAdminConfigWithRevision,
  updateAdminConfigWithRevision,
  type AdminConfigDto,
  type AdminConfigRevisionResponseDto,
} from '@frameleaf/sdk';
import { modalManager } from '@frameleaf/ui';
import { onMount, untrack } from 'svelte';
import { forConfigSave } from '$lib/frameleaf/credentials';
import { cloneConfig, SYSTEM_CONFIG_JOURNAL_PREFIX } from '$lib/frameleaf/system-config-draft';
import {
  setSystemConfigDraft,
  SystemConfigDraftStore,
  type SystemConfigDraftStorage,
} from '$lib/frameleaf/system-config-draft.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { getCloudManager } from '$lib/managers/get-cloud-manager.svelte';
import { systemConfigManager } from '$lib/managers/system-config-manager.svelte';
import { websocketEvents } from '$lib/stores/websocket';

/**
 * The administrator's settings draft (FL-66), made from the saved settings and their revision. The
 * server refuses a save made against settings another administrator changed since (the draft is kept
 * for review). The draft follows other administrators' saves as they happen and recovers after a
 * reload from this tab's session storage (never secrets).
 *
 * Call it while the settings page initialises: the page draws its areas in two frames (FL-1806) and
 * redraws the settings host in crossing from one to the other, and the draft outlives both.
 */
export const createSystemSettingsDraft = (current: AdminConfigRevisionResponseDto, defaults: AdminConfigDto) => {
  // The reload journal is per tab and per administrator, and holds no secrets or credentials.
  const journalKey = `${SYSTEM_CONFIG_JOURNAL_PREFIX}${authManager.user.id}`;
  const journal: SystemConfigDraftStorage = {
    read: () => sessionStorage.getItem(journalKey),
    write: (value) => sessionStorage.setItem(journalKey, value),
    remove: () => sessionStorage.removeItem(journalKey),
  };

  const settingsDraft = new SystemConfigDraftStore(current, {
    defaults,
    load: () => getAdminConfigWithRevision(),
    // A draft never carries a credential value (FL-67): they are sent empty ("keep the stored
    // credential") and change only through their own dialogs.
    save: ({ config, expectedRevision }) =>
      updateAdminConfigWithRevision({
        adminConfigRevisionUpdateDto: { config: forConfigSave(config), expectedRevision },
      }),
    // Feature flags, the server config and every "saved" comparison follow the new baseline.
    onUpdated: (config) => eventManager.emit('SystemConfigUpdate', config),
    storage: journal,
  });
  setSystemConfigDraft(settingsDraft);

  // The Frameleaf Cloud set-up sheet saves on its own: what it saved becomes this page's baseline.
  let cloudSetupsSeen = getCloudManager.setups;
  $effect(() => {
    if (getCloudManager.setups !== cloudSetupsSeen) {
      cloudSetupsSeen = getCloudManager.setups;
      void settingsDraft.refresh();
    }
  });
  systemConfigManager.value = cloneConfig(settingsDraft.baseline);
  // A draft left by a reload of this tab comes back before anything writes the journal again.
  settingsDraft.recover();

  // Checks before a save, registered here so they run whichever settings area is open (a draft
  // can change any page, including through an imported file). What they need loads when a save
  // asks for it: this module is part of the settings page's first load (FL-1799).
  settingsDraft.registerGuard({
    keys: ['passwordLogin', 'oauth'],
    beforeSave: async () => {
      const { oauth, passwordLogin } = settingsDraft.draft;
      if (oauth.enabled || passwordLogin.enabled) {
        return true;
      }
      const { default: AuthDisableLoginConfirmModal } = await import('$lib/modals/AuthDisableLoginConfirmModal.svelte');
      return Boolean(await modalManager.show(AuthDisableLoginConfirmModal, {}));
    },
  });
  settingsDraft.registerGuard({
    keys: ['icloud'],
    beforeSave: async () => {
      if (settingsDraft.draft.icloud?.enabled !== false) {
        return true;
      }
      const { confirmICloudOff } = await import('$lib/frameleaf/confirm-icloud-off');
      return confirmICloudOff();
    },
  });
  settingsDraft.registerGuard({
    keys: ['machineLearning'],
    beforeSave: async () => {
      const { clampEnhancedVideoFrames } =
        await import('../../admin/system-settings/machine-learning/machine-learning-helpers');
      clampEnhancedVideoFrames(settingsDraft.draft.machineLearning);
      return true;
    },
  });

  // Keep the journal in step with the draft so a reload can recover it.
  $effect(() => {
    void settingsDraft.changes;
    void settingsDraft.revision;
    untrack(() => settingsDraft.persistJournal());
  });

  onMount(() => {
    // Another administrator (or another tab) saved settings: follow them. An unsaved draft is
    // carried onto them, or marked stale when it changes the same settings.
    return websocketEvents.on('on_config_update', () => void settingsDraft.refresh());
  });

  return settingsDraft;
};
