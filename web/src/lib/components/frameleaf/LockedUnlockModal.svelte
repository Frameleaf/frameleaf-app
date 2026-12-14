<script lang="ts">
  /** The PIN dialog for code that has no component of its own to hold it: `modalManager.show` resolves to whether the session was unlocked. */
  import LockedUnlockDialog from '$lib/components/frameleaf/LockedUnlockDialog.svelte';

  let { onClose }: { onClose: (unlocked?: boolean) => void } = $props();

  let open = $state(true);
  let unlocked = false;

  $effect(() => {
    if (!open) {
      onClose(unlocked);
    }
  });
</script>

<LockedUnlockDialog bind:open onUnlocked={() => (unlocked = true)} />
