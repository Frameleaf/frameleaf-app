<script lang="ts">
  import { IconButton } from '@frameleaf/ui';
  import { mdiTextRecognition } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import { ocrManager } from '$lib/stores/ocr.svelte';

  const overlayActive = $derived(ocrManager.showOverlay);
  const tooltipLabel = $derived($t(overlayActive ? 'hide_text_recognition' : 'show_text_recognition'));
  const buttonClasses = $derived(overlayActive ? 'dark bg-primary text-white' : 'dark text-white');
</script>

<IconButton
  color="secondary"
  variant="ghost"
  shape="round"
  icon={mdiTextRecognition}
  class={buttonClasses}
  title={tooltipLabel}
  aria-label={$t('text_recognition')}
  onclick={() => ocrManager.toggleOcrBoundingBox()}
/>
