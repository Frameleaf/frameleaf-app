<script lang="ts">
  import OnEvents from '$lib/components/OnEvents.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import VersionAnnouncementModal from '$lib/modals/VersionAnnouncementModal.svelte';
  import { semverToName } from '$lib/utils';
  import { ReleaseType, type ReleaseEventV1 } from '@frameleaf/sdk';
  import { modalManager } from '@frameleaf/ui';
  import { onDestroy } from 'svelte';

  const ACK_STORAGE_KEY = 'appVersion';

  interface ActiveAnnouncement {
    onClose: Promise<void>;
    close: () => Promise<void>;
  }

  let activeModal = $state<ActiveAnnouncement | undefined>(undefined);
  let sequence = 0;

  onDestroy(() => {
    sequence += 1;
  });

  const shouldAnnounce = (event: ReleaseEventV1, releaseLabel: string): boolean => {
    if (!event.isAvailable || !authManager.authenticated || !authManager.user.isAdmin) {
      return false;
    }
    if (!event.type || event.type === ReleaseType.Patch || event.type === ReleaseType.Prepatch) {
      return false;
    }
    return localStorage.getItem(ACK_STORAGE_KEY) !== releaseLabel;
  };

  const handleReleaseEvent = async (event: ReleaseEventV1) => {
    const releaseVersion = semverToName(event.releaseVersion);
    if (!shouldAnnounce(event, releaseVersion)) {
      return;
    }

    const serverVersion = semverToName(event.serverVersion);
    const ticket = ++sequence;
    const isSameSession = authManager.captureSession();

    try {
      await activeModal?.close();
      if (ticket !== sequence || !isSameSession()) {
        return;
      }

      const nextModal = modalManager.open(VersionAnnouncementModal, { serverVersion, releaseVersion });
      activeModal = nextModal;

      void nextModal.onClose
        .then(() => {
          if (ticket === sequence && isSameSession()) {
            localStorage.setItem(ACK_STORAGE_KEY, releaseVersion);
          }
        })
        .catch((error) => console.error('Error [VersionAnnouncementBox]:', error));
    } catch (error) {
      console.error('Error [VersionAnnouncementBox]:', error);
    }
  };
</script>

<OnEvents onReleaseEvent={handleReleaseEvent} />
