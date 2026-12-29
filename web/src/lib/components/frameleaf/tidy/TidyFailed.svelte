<script lang="ts">
  /** Tidy's "Couldn't load" block (approved mock `Failed`): what failed, that the photos are fine, and Try again. */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import { Icon } from '@frameleaf/ui';
  import { mdiAlertCircleOutline } from '@mdi/js';
  import { t } from '$lib/frameleaf/american';

  let { title, onRetry }: { title: string; onRetry: () => void } = $props();
</script>

<div class="failed" role="alert">
  <Icon icon={mdiAlertCircleOutline} size="20" aria-hidden />
  <div>
    <strong>{title}</strong>
    <p>{$t('tidy_failed_body')}</p>
  </div>
  <Button onclick={onRetry}>{$t('tidy_try_again')}</Button>
</div>

<style>
  .failed {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-3);
    padding: var(--fl-space-4);
    border: 1px solid color-mix(in srgb, var(--fl-danger) 45%, var(--fl-border));
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
  }
  .failed > :global(svg) {
    flex: none;
    color: var(--fl-danger);
  }
  div {
    flex: 1 1 240px;
    min-width: 0;
    display: grid;
    gap: var(--fl-space-1);
  }
  p {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }
</style>
