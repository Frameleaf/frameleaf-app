<script lang="ts">
  import {
    aiBadgeInfoOf,
    formatCredentialDateOnly,
    formatCredentialTimestamp,
    resolveCredentialUiState,
    type ContentCredentialUiState,
  } from '$lib/frameleaf/content-credentials';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import {
    getAssetContentCredentials,
    type AssetContentCredentialIngredientDto,
    type AssetContentCredentialsDetailDto,
    type AssetResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAlertOutline,
    mdiCamera,
    mdiChevronDown,
    mdiChevronUp,
    mdiCreationOutline,
    mdiShieldAlertOutline,
    mdiShieldCheckOutline,
    mdiShieldOffOutline,
    mdiShieldSyncOutline,
    mdiTuneVariant,
  } from '@mdi/js';
  import { t } from 'svelte-i18n';

  interface Props {
    asset: AssetResponseDto;
  }

  let { asset }: Props = $props();

  const summary = $derived(asset.contentCredentials ?? null);
  const visible = $derived(!!summary && (!authManager.isSharedLink || asset.hasMetadata));

  let detail = $state<AssetContentCredentialsDetailDto | null>(null);
  let loading = $state(false);
  let historyOpen = $state(false);
  let requestId = 0;

  $effect(() => {
    const assetId = asset.id;
    const hasCredentials = visible;
    historyOpen = false;
    detail = null;

    if (!hasCredentials) {
      loading = false;
      return;
    }

    const current = ++requestId;
    loading = true;

    void getAssetContentCredentials({ id: assetId, ...authManager.params })
      .then((response) => {
        if (current === requestId) {
          detail = response;
        }
      })
      .catch(() => {
        // Summary fields still render even if full manifest detail fails to load.
      })
      .finally(() => {
        if (current === requestId) {
          loading = false;
        }
      });
  });

  const uiState: ContentCredentialUiState = $derived(resolveCredentialUiState(detail, summary, loading));

  const stateMeta = $derived.by(() => {
    switch (uiState) {
      case 'valid': {
        return {
          tone: 'good',
          icon: mdiShieldCheckOutline,
          title: $t('frameleaf_content_credentials_valid_title'),
          sentence: $t('frameleaf_content_credentials_valid_description'),
        };
      }
      case 'unknown': {
        return {
          tone: 'warn',
          icon: mdiShieldAlertOutline,
          title: $t('frameleaf_content_credentials_unknown_title'),
          sentence: $t('frameleaf_content_credentials_unknown_description'),
        };
      }
      case 'tampered': {
        return {
          tone: 'bad',
          icon: mdiShieldOffOutline,
          title: $t('frameleaf_content_credentials_tampered_title'),
          sentence: $t('frameleaf_content_credentials_tampered_description'),
        };
      }
      case 'unsigned': {
        return {
          tone: 'warn',
          icon: mdiShieldAlertOutline,
          title: $t('frameleaf_content_credentials_unsigned_title'),
          sentence: $t('frameleaf_content_credentials_unsigned_description'),
        };
      }
      default: {
        return {
          tone: 'off',
          icon: mdiShieldSyncOutline,
          title: $t('frameleaf_content_credentials_checking_title'),
          sentence: $t('frameleaf_content_credentials_checking_description'),
        };
      }
    }
  });

  const aiInfo = $derived(aiBadgeInfoOf({ credentials: summary }));
  const signer = $derived(detail?.signer ?? summary?.signer ?? null);
  const signedAtIso = $derived(detail?.signedAt ?? summary?.signedAt ?? null);
  const signedOn = $derived(formatCredentialTimestamp(signedAtIso, $locale));
  const madeWith = $derived(detail?.claimGenerator ?? summary?.claimGenerator ?? null);

  const aiHeading = $derived(
    aiInfo
      ? $t(
          aiInfo.kind === 'generated'
            ? 'frameleaf_content_credentials_ai_generated'
            : 'frameleaf_content_credentials_ai_edited',
        )
      : '',
  );

  const aiSummaryLine = $derived.by(() => {
    if (!aiInfo) {
      return '';
    }
    const base =
      detail?.aiDescription ??
      $t(
        aiInfo.kind === 'generated'
          ? 'frameleaf_content_credentials_ai_generated_summary'
          : 'frameleaf_content_credentials_ai_edited_summary',
      );
    const ended = /[.!?]$/.test(base) ? base : `${base}.`;
    return uiState !== 'valid' ? `${ended} ${$t('frameleaf_content_credentials_ai_unconfirmed_note')}` : ended;
  });

  const historySteps = $derived.by(() => {
    const base = [...(detail?.history ?? [])];
    if (uiState === 'tampered') {
      base.push({
        kind: 'tampered',
        label: $t('frameleaf_content_credentials_tampered_step'),
        when: null,
        detail: null,
      });
    }
    return base;
  });

  const ingredients = $derived<AssetContentCredentialIngredientDto[]>(detail?.ingredients ?? []);

  const iconForStep = (kind: string) => {
    switch (kind) {
      case 'capture': {
        return mdiCamera;
      }
      case 'ai': {
        return mdiCreationOutline;
      }
      case 'tampered': {
        return mdiAlertOutline;
      }
      default: {
        return mdiTuneVariant;
      }
    }
  };
</script>

{#if visible}
  <section class="crd-section" aria-labelledby="crd-title" data-testid="detail-panel-content-credentials">
    <div class="fl-info-heading-row">
      <h3 id="crd-title" class="fl-info-heading">{$t('frameleaf_content_credentials_title')}</h3>
    </div>

    <div
      class="crd-state"
      class:is-good={stateMeta.tone === 'good'}
      class:is-warn={stateMeta.tone === 'warn'}
      class:is-bad={stateMeta.tone === 'bad'}
      class:is-off={stateMeta.tone === 'off'}
      role={uiState === 'checking' ? 'status' : undefined}
      data-testid="content-credentials-state"
      data-state={uiState}
    >
      <span class="crd-state-icon" aria-hidden="true">
        <Icon icon={stateMeta.icon} size="20" />
      </span>
      <div class="crd-state-body">
        <strong>{stateMeta.title}</strong>
        <p>{stateMeta.sentence}</p>
      </div>
    </div>

    {#if uiState !== 'checking'}
      {#if aiInfo}
        <p class="crd-ai-line" class:is-unsure={uiState !== 'valid'} data-testid="content-credentials-ai">
          <span class="crd-ai-icon" aria-hidden="true">
            <Icon icon={mdiCreationOutline} size="16" />
          </span>
          <span>
            <strong>{aiHeading}</strong>
            {aiSummaryLine}
          </span>
        </p>
      {/if}

      <dl class="crd-facts">
        {#if signer}
          <div>
            <dt>{$t('frameleaf_content_credentials_signed_by')}</dt>
            <dd>{signer}</dd>
          </div>
        {/if}
        {#if signedOn}
          <div>
            <dt>{$t('frameleaf_content_credentials_signed_on')}</dt>
            <dd>{signedOn}</dd>
          </div>
        {/if}
        {#if madeWith}
          <div>
            <dt>{$t('frameleaf_content_credentials_made_with')}</dt>
            <dd>{madeWith}</dd>
          </div>
        {/if}
        {#if !signer && !signedOn && !madeWith}
          <div>
            <dt>{$t('frameleaf_content_credentials_signed_by')}</dt>
            <dd>{$t('frameleaf_content_credentials_unknown_value')}</dd>
          </div>
        {/if}
      </dl>

      {#if historySteps.length > 0 || ingredients.length > 0}
        <button
          type="button"
          class="crd-history-toggle"
          aria-expanded={historyOpen}
          onclick={() => (historyOpen = !historyOpen)}
          data-testid="content-credentials-history-toggle"
        >
          <Icon icon={historyOpen ? mdiChevronUp : mdiChevronDown} size="18" aria-hidden />
          {historyOpen
            ? $t('frameleaf_content_credentials_history_hide')
            : $t('frameleaf_content_credentials_history_show', {
                values: { count: Math.max(historySteps.length, ingredients.length) },
              })}
        </button>

        {#if historyOpen}
          {#if historySteps.length > 0}
            <ol class="crd-history" data-testid="content-credentials-history">
              {#each historySteps as step, index (`${step.kind}-${step.label}-${index}`)}
                {@const formattedDate = formatCredentialDateOnly(step.when, $locale)}
                <li>
                  <span class="crd-history-icon" aria-hidden="true">
                    <Icon icon={iconForStep(step.kind)} size="16" />
                  </span>
                  <span class="crd-history-label">
                    {step.label}
                    {#if step.detail}
                      <span class="crd-history-detail">{step.detail}</span>
                    {/if}
                  </span>
                  <small>{formattedDate ?? $t('frameleaf_content_credentials_unknown_date')}</small>
                </li>
              {/each}
            </ol>
          {/if}

          {#if ingredients.length > 0}
            <div class="crd-ingredients" data-testid="content-credentials-ingredients">
              <h4>{$t('frameleaf_content_credentials_ingredients_heading')}</h4>
              {#snippet ingredientBranch(items: AssetContentCredentialIngredientDto[])}
                <ul>
                  {#each items as item, index (`${item.title ?? item.claimGenerator ?? 'ingredient'}-${index}`)}
                    <li>
                      <div class="crd-ingredient-row">
                        <span class="crd-ingredient-title">
                          {item.title ??
                            item.claimGenerator ??
                            item.signer ??
                            $t('frameleaf_content_credentials_unknown_value')}
                        </span>
                        {#if item.claimGenerator && item.claimGenerator !== item.title}
                          <small>{item.claimGenerator}</small>
                        {:else if item.signer && item.signer !== item.title}
                          <small>{item.signer}</small>
                        {/if}
                      </div>
                      {#if item.ingredients.length > 0}
                        <div class="crd-ingredient-children">
                          {@render ingredientBranch(item.ingredients)}
                        </div>
                      {/if}
                    </li>
                  {/each}
                </ul>
              {/snippet}
              {@render ingredientBranch(ingredients)}
            </div>
          {/if}
        {/if}
      {/if}

      {#if uiState !== 'unsigned'}
        <p class="crd-download-note" data-testid="content-credentials-download-note">
          {$t('frameleaf_content_credentials_download_note')}
        </p>
      {/if}
    {/if}
  </section>
{/if}

<style>
  .crd-section {
    display: grid;
    gap: var(--fl-space-4);
  }

  .crd-state {
    display: grid;
    grid-template-columns: 20px minmax(0, 1fr);
    gap: var(--fl-space-3);
    padding: var(--fl-space-4);
    border-radius: var(--fl-radius-card);
    background: var(--fl-viewer-raised);
    color: var(--fl-viewer-text);
  }

  .crd-state-body strong {
    display: block;
    font-size: var(--fl-font-small);
    font-weight: 600;
    line-height: 1.4;
  }

  .crd-state-body p {
    margin: var(--fl-space-1) 0 0;
    color: var(--fl-viewer-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }

  .crd-state.is-good .crd-state-icon {
    color: var(--fl-accent);
  }

  .crd-state.is-warn {
    background: color-mix(in srgb, var(--fl-warning) 16%, transparent);
  }

  .crd-state.is-warn .crd-state-icon {
    color: var(--fl-warning);
  }

  .crd-state.is-bad {
    background: color-mix(in srgb, var(--fl-danger) 16%, transparent);
  }

  .crd-state.is-bad .crd-state-icon {
    color: var(--fl-danger);
  }

  .crd-state.is-off .crd-state-icon {
    color: var(--fl-viewer-muted);
  }

  .crd-ai-line {
    display: grid;
    grid-template-columns: 16px minmax(0, 1fr);
    gap: var(--fl-space-3);
    margin: 0;
    color: var(--fl-viewer-text);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }

  .crd-ai-icon {
    margin-top: var(--fl-space-half);
    color: var(--fl-accent);
  }

  .crd-ai-line strong {
    display: block;
    font-weight: 600;
  }

  .crd-ai-line.is-unsure .crd-ai-icon {
    color: var(--fl-viewer-muted);
  }

  .crd-facts {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: var(--fl-space-3);
    margin: 0;
    padding: 0;
    border: 0;
    color: var(--fl-viewer-text);
  }

  .crd-facts div {
    display: grid;
    grid-template-columns: 96px minmax(0, 1fr);
    gap: var(--fl-space-3);
    font-size: var(--fl-font-small);
    line-height: 1.45;
  }

  .crd-facts dt {
    color: var(--fl-viewer-muted);
  }

  .crd-facts dd {
    margin: 0;
    overflow-wrap: anywhere;
  }

  .crd-history-toggle {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    justify-self: start;
    min-height: 36px;
    padding: 0 var(--fl-space-3) 0 var(--fl-space-2);
    border: 0;
    border-radius: var(--fl-radius-control);
    background: transparent;
    color: var(--fl-accent);
    font: inherit;
    font-size: var(--fl-font-small);
    font-weight: 600;
    cursor: pointer;
  }

  .crd-history-toggle:hover {
    background: color-mix(in srgb, var(--fl-accent) 14%, transparent);
  }

  .crd-history {
    display: grid;
    gap: var(--fl-space-3);
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .crd-history li {
    display: grid;
    grid-template-columns: 16px minmax(0, 1fr) auto;
    gap: var(--fl-space-3);
    align-items: start;
    color: var(--fl-viewer-text);
    font-size: var(--fl-font-small);
    line-height: 1.45;
  }

  .crd-history-icon {
    margin-top: var(--fl-space-half);
    color: var(--fl-viewer-muted);
  }

  .crd-history-label {
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .crd-history-detail {
    display: block;
    color: var(--fl-viewer-muted);
    font-size: var(--fl-font-micro);
  }

  .crd-history small {
    color: var(--fl-viewer-muted);
    font-size: var(--fl-font-micro);
    white-space: nowrap;
  }

  .crd-ingredients {
    display: grid;
    gap: var(--fl-space-2);
    padding-top: var(--fl-space-1);
  }

  .crd-ingredients h4 {
    margin: 0;
    color: var(--fl-viewer-muted);
    font-size: var(--fl-font-micro);
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
  }

  .crd-ingredients ul {
    display: grid;
    gap: var(--fl-space-2);
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .crd-ingredients li {
    display: grid;
    gap: var(--fl-space-1);
    color: var(--fl-viewer-text);
    font-size: var(--fl-font-small);
  }

  .crd-ingredient-row {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--fl-space-1) var(--fl-space-3);
  }

  .crd-ingredient-children {
    padding-inline-start: var(--fl-space-4);
    border-inline-start: 1px solid var(--fl-viewer-border);
  }

  .crd-ingredients small {
    color: var(--fl-viewer-muted);
    font-size: var(--fl-font-micro);
  }

  .crd-download-note {
    margin: 0;
    color: var(--fl-viewer-muted);
    font-size: var(--fl-font-micro);
    line-height: 1.5;
  }
</style>
