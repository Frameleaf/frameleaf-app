<script lang="ts">
  import RestoreFlowDetectInstall from './RestoreFlowDetectInstall.svelte';
  import RestoreFlowSelectBackup from './RestoreFlowSelectBackup.svelte';

  interface RestoreFlowProps {
    end: () => void;
    expectedVersion: string;
  }

  let { end, expectedVersion }: RestoreFlowProps = $props();

  let activeStep = $state<'detect' | 'select'>('detect');
</script>

{#if activeStep === 'detect'}
  <RestoreFlowDetectInstall next={() => (activeStep = 'select')} {end} />
{:else}
  <RestoreFlowSelectBackup previous={() => (activeStep = 'detect')} {end} {expectedVersion} />
{/if}
