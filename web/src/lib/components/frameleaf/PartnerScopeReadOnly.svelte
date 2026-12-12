<script lang="ts">
  /**
   * FL-784: what a partner shares with you, read only, after the approved prototype's `ScopeReadOnly`
   * (SharingScope.jsx). The owner alone changes it, so there is nothing here to change: the chip, one
   * line each for folders, albums, people and the start date, and Done. A folder is named by its last
   * part only; where it sits on the owner's server is theirs to know.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import PartnerScopeChip from '$lib/components/frameleaf/PartnerScopeChip.svelte';
  import { formatCount } from '$lib/frameleaf/number-format';
  import { folderName, sinceLabel, summaryOfScope } from '$lib/frameleaf/partner-scope';
  import { PartnerScopeMode, type PartnerScopeDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAccountEditOutline,
    mdiAccountMultipleOutline,
    mdiCalendarStartOutline,
    mdiFolderMultipleOutline,
    mdiImageAlbum,
    mdiLockOutline,
  } from '@mdi/js';
  import { locale, t } from 'svelte-i18n';

  let {
    open = $bindable(false),
    owner,
    scope,
    received,
    onClosed,
  }: {
    open?: boolean;
    /** The partner's name. */
    owner: string;
    /** What they share; left out by an older server, which shares everything. */
    scope?: PartnerScopeDto;
    /** How many items in your own library are copies from them; left out by an older server. */
    received?: number;
    onClosed?: () => void;
  } = $props();

  const everything = $derived((scope?.mode ?? PartnerScopeMode.Everything) === PartnerScopeMode.Everything);
  const listFormat = $derived(new Intl.ListFormat($locale ?? 'en', { style: 'short', type: 'unit' }));
  const names = (values: string[]) => (values.length > 0 ? listFormat.format(values) : $t('partner_scope_none'));
  const rows = $derived([
    {
      icon: mdiFolderMultipleOutline,
      title: $t('partner_scope_folders'),
      value: names((scope?.folders ?? []).map((path) => folderName(path))),
    },
    {
      icon: mdiImageAlbum,
      title: $t('partner_scope_albums'),
      value: names((scope?.albums ?? []).map((album) => album.name || $t('frameleaf_backup_keeps_untitled'))),
    },
    {
      icon: mdiAccountMultipleOutline,
      title: $t('partner_scope_people'),
      value: names((scope?.people ?? []).map((person) => person.name).filter(Boolean)),
    },
    {
      icon: mdiCalendarStartOutline,
      title: $t('partner_scope_since'),
      value: scope?.sinceDate
        ? $t('partner_scope_theirs_since', { values: { date: sinceLabel(scope.sinceDate, $locale ?? undefined) } })
        : $t('partner_scope_since_any'),
    },
  ]);
</script>

<Dialog
  bind:open
  size="medium"
  title={$t('partner_scope_theirs_title', { values: { name: owner } })}
  closeLabel={$t('close')}
  {onClosed}
>
  <div class="sheet">
    <div class="head">
      <PartnerScopeChip summary={summaryOfScope(scope, $t, $locale ?? undefined)} {everything} />
      {#if received === undefined}
        <p>{$t('partner_scope_theirs_arrives', { values: { name: owner } })}</p>
      {:else}
        <p>
          <strong>{formatCount(received, $locale ?? undefined)}</strong>
          {$t('partner_scope_theirs_arrives_count', { values: { name: owner, count: received } })}
        </p>
      {/if}
    </div>
    {#if everything}
      <p class="copy">{$t('partner_scope_theirs_everything', { values: { name: owner } })}</p>
    {:else}
      <dl class="rows">
        {#each rows as row (row.title)}
          <div>
            <dt><Icon icon={row.icon} size="18" aria-hidden={true} />{row.title}</dt>
            <dd>{row.value}</dd>
          </div>
        {/each}
      </dl>
    {/if}
    <ul class="notes">
      <li>
        <Icon icon={mdiAccountEditOutline} size="18" aria-hidden={true} />
        <span>
          <strong>{$t('partner_scope_theirs_chooses_title', { values: { name: owner } })}</strong>
          {$t('partner_scope_theirs_chooses_body', { values: { name: owner } })}
        </span>
      </li>
      <li>
        <Icon icon={mdiLockOutline} size="18" aria-hidden={true} />
        <span>
          <strong>{$t('partner_scope_theirs_locked_title', { values: { name: owner } })}</strong>
          {$t('partner_scope_theirs_locked_body')}
        </span>
      </li>
    </ul>
  </div>
  {#snippet actions()}
    <Button initialFocus onclick={() => (open = false)}>{$t('done')}</Button>
  {/snippet}
</Dialog>

<style>
  /* Sizes and gaps are the prototype's (sharing-scope.css), on the app's tokens. */
  .sheet {
    display: grid;
    gap: var(--fl-space-6);
    padding: var(--fl-space-1) 0 var(--fl-space-2);
  }
  .head {
    display: grid;
    justify-items: start;
    gap: var(--fl-space-3);
  }
  .head p,
  .copy {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.6;
  }
  .rows {
    display: grid;
    margin: 0;
    border-top: 1px solid var(--fl-border);
  }
  .rows > div {
    display: grid;
    grid-template-columns: 200px minmax(0, 1fr);
    gap: var(--fl-space-4);
    padding: var(--fl-space-4) 0;
    font-size: var(--fl-font-callout);
    border-bottom: 1px solid var(--fl-border);
  }
  dt {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    color: var(--fl-muted);
  }
  dd {
    margin: 0;
    line-height: 1.5;
    overflow-wrap: anywhere;
  }
  .notes {
    display: grid;
    gap: var(--fl-space-3);
    margin: 0;
    padding: var(--fl-space-4) var(--fl-space-5);
    list-style: none;
    background: var(--fl-canvas);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .notes li {
    display: grid;
    grid-template-columns: 18px minmax(0, 1fr);
    gap: var(--fl-space-3);
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.55;
  }
  .notes li > :global(svg) {
    margin-top: var(--fl-space-half);
  }
  .notes strong {
    color: var(--fl-text);
    font-weight: 600;
  }
  @media (max-width: 700px) {
    .rows > div {
      grid-template-columns: 1fr;
      gap: var(--fl-space-2);
    }
  }
</style>
