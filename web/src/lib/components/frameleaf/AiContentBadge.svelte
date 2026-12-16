<script lang="ts">
  import { aiBadgeInfoOf } from '$lib/frameleaf/content-credentials';
  import type { AssetContentCredentialsSummaryDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiCreationOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';

  interface Props {
    credentials?: AssetContentCredentialsSummaryDto | null;
    aiContent?: string | null;
    wide?: boolean;
  }

  let { credentials = null, aiContent = null, wide = false }: Props = $props();

  const info = $derived(aiBadgeInfoOf({ credentials, aiContent }));

  const longLabel = $derived(
    info
      ? $t(
          info.kind === 'generated'
            ? 'frameleaf_content_credentials_ai_generated'
            : 'frameleaf_content_credentials_ai_edited',
        )
      : '',
  );

  const titleLabel = $derived.by(() => {
    if (!info) {
      return '';
    }
    if (info.kind === 'generated') {
      return $t(
        info.confirmed
          ? 'frameleaf_content_credentials_ai_generated'
          : 'frameleaf_content_credentials_ai_generated_unconfirmed',
      );
    }
    return $t(
      info.confirmed
        ? 'frameleaf_content_credentials_ai_edited'
        : 'frameleaf_content_credentials_ai_edited_unconfirmed',
    );
  });

  const tooltip = $derived(
    info ? $t('frameleaf_content_credentials_ai_tooltip', { values: { label: titleLabel } }) : '',
  );
</script>

{#if info}
  <span
    class="crd-ai"
    class:is-wide={wide}
    class:is-unconfirmed={!info.confirmed}
    title={tooltip}
    data-testid={wide ? 'viewer-ai-badge' : 'tile-ai-badge'}
  >
    <Icon icon={mdiCreationOutline} size={wide ? '14' : '12'} aria-hidden />
    <span>{wide ? longLabel : $t('frameleaf_content_credentials_ai_short')}</span>
    <span class="crd-sr">{titleLabel}</span>
  </span>
{/if}

<style>
  .crd-sr {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
  }

  .crd-ai {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    height: 20px;
    padding: 0 6px;
    border-radius: var(--fl-radius-xs, 4px);
    background: rgb(0 0 0 / 58%);
    color: #fff;
    font-size: var(--fl-font-micro, 11px);
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
    pointer-events: auto;
    cursor: help;
  }

  .crd-ai.is-wide {
    flex-shrink: 0;
    height: 32px;
    gap: 6px;
    padding: 0 12px;
    border-radius: var(--fl-radius-pill, 999px);
    background: var(--fl-viewer-raised, rgb(255 255 255 / 12%));
    color: var(--fl-viewer-text, #fff);
    font-size: var(--fl-font-small, 13px);
  }
</style>
