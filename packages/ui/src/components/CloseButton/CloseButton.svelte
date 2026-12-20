<script lang="ts">
  import { mdiClose } from '@mdi/js';
  import { t } from '../../services/translation.svelte.js';
  import type { CloseButtonProps } from '../../types.js';
  import IconButton from '../IconButton/IconButton.svelte';

  const {
    size = 'medium',
    variant = 'ghost',
    color = 'secondary',
    translations,
    ...restProps
  }: CloseButtonProps = $props();
</script>

<IconButton
  {...restProps}
  icon={mdiClose}
  shape="round"
  {variant}
  {size}
  {color}
  aria-label={t('close', translations)}
/>
