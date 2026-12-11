<script lang="ts">
  import { Icon } from '@frameleaf/ui';
  import { mdiAlertCircleOutline, mdiAlertOutline, mdiCheckCircleOutline, mdiInformationOutline } from '@mdi/js';
  import type { Snippet } from 'svelte';

  /** A notice inside a Prints & books card (mock `Notice`): danger is announced at once, the rest politely. */
  let {
    tone = 'info',
    icon,
    title,
    children,
    action,
  }: {
    tone?: 'info' | 'warning' | 'danger' | 'success';
    icon?: string;
    title: string;
    children?: Snippet;
    action?: Snippet;
  } = $props();
  const fallback = $derived(
    {
      info: mdiInformationOutline,
      warning: mdiAlertOutline,
      danger: mdiAlertCircleOutline,
      success: mdiCheckCircleOutline,
    }[tone],
  );
</script>

<div
  class="pb-notice"
  class:is-info={tone === 'info'}
  class:is-warning={tone === 'warning'}
  class:is-danger={tone === 'danger'}
  role={tone === 'danger' ? 'alert' : 'status'}
>
  <Icon icon={icon ?? fallback} size="20" aria-hidden={true} />
  <div>
    <strong>{title}</strong>
    {#if children}<p>{@render children()}</p>{/if}
  </div>
  {@render action?.()}
</div>
