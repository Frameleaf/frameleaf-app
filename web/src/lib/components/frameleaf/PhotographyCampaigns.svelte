<script lang="ts">
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import { formatDateTime } from '$lib/frameleaf/date-format';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import PhotographyMailNeeded from '$lib/components/frameleaf/PhotographyMailNeeded.svelte';
  import { onDestroy, onMount } from 'svelte';
  import { t } from '$lib/frameleaf/american';
  import { Icon } from '@frameleaf/ui';
  import { mdiEmailOutline, mdiPlus } from '@mdi/js';
  import {
    PhotographyCampaignAudienceSource,
    PhotographyCampaignTemplate,
    photographyCampaigns,
    photographyCampaignDeliveries,
    type PhotographyCampaignDeliveriesDto,
    photographySaveCampaign,
    photographyPreviewCampaign,
    photographyTestCampaign,
    photographyScheduleCampaign,
    photographyCancelCampaign,
    type PhotographyCampaignDto,
    type PhotographyCampaignSaveDto,
    type PhotographyCampaignPreviewDto,
    type PhotographyCampaignListDto,
  } from '@frameleaf/sdk';
  import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
  import { locale } from '$lib/stores/preferences.store';

  let { shoots }: { shoots: { id: string; name: string }[] } = $props();
  let data = $state<PhotographyCampaignListDto>();
  let draft = $state<PhotographyCampaignSaveDto>();
  let id = $state('');
  let editorOpen = $state(false);
  let resultsOpen = $state(false);
  let revision = $state('');
  let preview = $state<PhotographyCampaignPreviewDto>();
  let when = $state('');
  let busy = $state(false);
  let error = $state(false);
  let tested = $state(false);
  let confirm = $state(false);
  let results = $state<PhotographyCampaignDeliveriesDto>();
  let disposed = false;
  let generation = 0;
  onDestroy(() => {
    disposed = true;
    generation++;
  });
  async function run(action: () => Promise<void>) {
    const current = generation;
    busy = true;
    error = false;
    try {
      await action();
    } catch {
      if (!disposed && current === generation) {
        error = true;
      }
    } finally {
      if (!disposed && current === generation) {
        busy = false;
      }
    }
  }
  async function reload() {
    const current = generation;
    const result = await photographyCampaigns();
    if (!disposed && current === generation) {
      data = result;
    }
  }
  onMount(() => {
    void run(reload);
    return onLibraryAccessChange(() => {
      generation++;
      data = undefined;
      draft = undefined;
      preview = undefined;
      results = undefined;
    });
  });
  function edit(row?: PhotographyCampaignDto) {
    editorOpen = true;
    id = row?.id ?? crypto.randomUUID();
    draft = row
      ? {
          name: row.name,
          templateKey: row.templateKey,
          subject: row.subject,
          body: row.body,
          audience: { ...row.audience },
        }
      : {
          name: '',
          templateKey: PhotographyCampaignTemplate.PrintSale,
          subject: '',
          body: '',
          audience: { source: PhotographyCampaignAudienceSource.Clients },
        };
    preview = undefined;
    confirm = false;
    tested = false;
    when = '';
    if (!row) {
      chooseTemplate();
    }
  }
  function chooseTemplate() {
    if (!draft) {
      return;
    }
    const key = {
      'print-sale': 'print_sale',
      'review-request': 'review_request',
      'mini-session': 'mini_session',
    } as const;
    const template = key[draft.templateKey];
    draft.subject = $t(`campaign_${template}`);
    draft.body = $t(`campaign_${template}_body`);
  }
  async function save(showPreview: boolean) {
    if (!draft) {
      return;
    }
    const current = generation;
    const saved = await photographySaveCampaign({ id, photographyCampaignSaveDto: draft });
    if (disposed || current !== generation) {
      return;
    }
    revision = saved.revision;
    await reload();
    if (showPreview) {
      const rendered = await photographyPreviewCampaign({ id });
      if (!disposed && current === generation) {
        preview = rendered;
      }
    } else {
      editorOpen = false;
    }
  }
  async function loadResults(campaignId: string) {
    const current = generation;
    const result = await photographyCampaignDeliveries({ id: campaignId });
    if (!disposed && current === generation) {
      results = result;
      resultsOpen = true;
    }
  }
  async function send() {
    const current = generation;
    await photographyScheduleCampaign({
      id,
      photographyCampaignScheduleDto: {
        expectedRevision: revision,
        ...(when && { scheduledFor: new Date(when).toISOString() }),
      },
    });
    if (disposed || current !== generation) {
      return;
    }
    editorOpen = false;
    confirm = false;
    await reload();
  }
</script>

<section class="campaigns" aria-busy={busy}>
  {#if !data || data.items.length > 0}
    <header class="campaigns-head">
      <h2>{$t('campaign_title')}</h2>
      <div class="actions">
        <Button variant="primary" disabled={busy} onclick={() => edit()}>
          <Icon icon={mdiPlus} size="16" aria-hidden={true} />{$t('campaign_new')}
        </Button>
      </div>
    </header>
  {/if}
  {#if error && !draft}<p role="alert">{$t('campaign_error')}</p>{/if}
  {#if data && !data.mailReady}<PhotographyMailNeeded message={$t('campaign_configure')} />{/if}
  {#if draft}
    <Dialog
      bind:open={editorOpen}
      title={preview ? $t('preview') : (data?.items.find((row) => row.id === id)?.name ?? $t('campaign_new'))}
      closeLabel={$t('close')}
      size="medium"
      onRequestClose={() => {
        if (!busy) {
          editorOpen = false;
        }
      }}
      onClosed={() => {
        draft = undefined;
        preview = undefined;
      }}
    >
      {#if error}<p role="alert">{$t('campaign_error')}</p>{/if}
      {#if data && !data.mailReady}<PhotographyMailNeeded message={$t('campaign_configure')} />{/if}
      <form
        onsubmit={(event) => {
          event.preventDefault();
          void run(() => save(true));
        }}
      >
        {#if preview}
          <p>{preview.sender} · {$t('campaign_recipients', { values: { count: preview.recipients } })}</p>
          <iframe title={$t('preview')} srcdoc={preview.html} sandbox="" referrerpolicy="no-referrer"></iframe>
          {#if tested}<p role="status">{$t('campaign_tested')}</p>{/if}
          <div class="actions">
            <Button
              disabled={busy}
              onclick={() => {
                preview = undefined;
                confirm = false;
                tested = false;
              }}>{$t('edit')}</Button
            >
            <Button
              disabled={busy || !data?.mailReady}
              onclick={() =>
                run(async () => {
                  await photographyTestCampaign({ id });
                  tested = true;
                })}>{$t('campaign_test')}</Button
            >
            <Button
              disabled={busy || !data?.mailReady || preview.recipients === 0}
              onclick={() => {
                confirm = true;
              }}>{$t('campaign_send')}</Button
            >
          </div>
          {#if confirm}
            <label>{$t('campaign_date')}<input type="datetime-local" bind:value={when} /></label>
            <p>{$t('campaign_confirm')}</p>
            <div class="actions">
              <Button variant="primary" disabled={busy} onclick={() => run(send)}
                >{when ? $t('campaign_schedule') : $t('campaign_send_now')}</Button
              >
            </div>
          {/if}
        {:else}
          <label>{$t('name')}<input required maxlength="120" bind:value={draft.name} /></label>
          <div class="fields">
            <label
              >{$t('campaign_audience')}<select bind:value={draft.audience.source}
                ><option value="clients">{$t('campaign_clients')}</option><option value="leads"
                  >{$t('campaign_leads')}</option
                ><option value="all">{$t('all')}</option><option value="shoot">{$t('campaign_shoot')}</option></select
              ></label
            >
            <label
              >{$t('template')}<select bind:value={draft.templateKey} onchange={chooseTemplate}
                ><option value="print-sale">{$t('campaign_print_sale')}</option><option value="review-request"
                  >{$t('campaign_review_request')}</option
                ><option value="mini-session">{$t('campaign_mini_session')}</option></select
              ></label
            >
          </div>
          {#if draft.audience.source === 'shoot'}<label
              >{$t('campaign_shoot')}<select required bind:value={draft.audience.workflowId}
                ><option value="" disabled>{$t('frameleaf_photography_choose_shoot')}</option
                >{#each shoots as shoot (shoot.id)}<option value={shoot.id}>{shoot.name}</option>{/each}</select
              ></label
            >{/if}
          <label>{$t('campaign_subject')}<input required maxlength="200" bind:value={draft.subject} /></label>
          <label
            >{$t('campaign_message')}<textarea required maxlength="10000" rows="7" bind:value={draft.body}
            ></textarea></label
          >
          <div class="actions">
            <Button
              disabled={busy}
              onclick={() => {
                editorOpen = false;
              }}>{$t('cancel')}</Button
            ><Button disabled={busy} onclick={() => run(() => save(false))}>{$t('save')}</Button><Button
              type="submit"
              disabled={busy}
              variant="primary">{$t('preview')}</Button
            >
          </div>
        {/if}
      </form>
    </Dialog>
  {/if}
  <!-- Stays behind the dialog, so closing it puts the focus back on the button that opened it. -->
  {#if data}
    {#if data.items.length === 0}<EmptyState
        icon={mdiEmailOutline}
        title={$t('campaign_empty_title')}
        message={$t('campaign_empty')}
        action={{ label: $t('campaign_new'), onClick: () => edit(), disabled: busy }}
      />{:else}<ul class="list">
        {#each data.items as campaign (campaign.id)}<li>
            <div>
              <strong>{campaign.name}</strong>
              {#if campaign.scheduledFor}<small
                  ><time datetime={campaign.scheduledFor}
                    >{formatDateTime(new Date(campaign.scheduledFor), undefined, $locale)}</time
                  ></small
                >{/if}
              {#if campaign.status !== 'draft'}<small>
                  {$t('campaign_results', {
                    values: {
                      sent: campaign.sentCount,
                      failed: campaign.failedCount,
                      pending: campaign.pendingCount,
                      unsubscribed: campaign.unsubscribedCount,
                    },
                  })}
                </small>
                {#if campaign.uncertainCount > 0}<small role="status">
                    {$t('campaign_uncertain', { values: { count: campaign.uncertainCount } })}
                  </small>{/if}{/if}
            </div>
            <span class="pill">{$t(`campaign_status_${campaign.status}`)}</span>
            {#if campaign.status !== 'draft'}<Button
                disabled={busy}
                onclick={() =>
                  run(async () => {
                    await loadResults(campaign.id);
                  })}>{$t('campaign_view_results')}</Button
              >{/if}
            {#if campaign.status === 'draft'}<Button disabled={busy} onclick={() => edit(campaign)}>{$t('edit')}</Button
              >{/if}
            {#if ['draft', 'scheduled'].includes(campaign.status)}<Button
                disabled={busy}
                onclick={() =>
                  run(async () => {
                    await photographyCancelCampaign({ id: campaign.id });
                    await reload();
                  })}>{$t('cancel')}</Button
              >{/if}
          </li>{/each}
      </ul>{/if}
  {/if}
  {#if results}
    <Dialog
      bind:open={resultsOpen}
      title={$t('campaign_view_results')}
      closeLabel={$t('close')}
      size="medium"
      onClosed={() => {
        results = undefined;
      }}
    >
      {#if results.items.length > 0}<ul class="list">
          {#each results.items as item (item.email)}<li>
              {item.name} · {item.email} · {$t(`campaign_delivery_${item.status}`)}
            </li>{/each}
        </ul>{:else}<p>{$t('campaign_recipients', { values: { count: 0 } })}</p>{/if}
    </Dialog>
  {/if}
</section>

<style>
  .campaigns {
    display: grid;
    gap: 1.5rem;
    padding: 1.5rem;
    max-width: 60rem;
  }
  .actions,
  .fields {
    display: flex;
    gap: 0.75rem;
    flex-wrap: wrap;
    align-items: center;
  }
  .actions {
    justify-content: flex-end;
  }
  form,
  label {
    display: grid;
    gap: 0.75rem;
  }
  form {
    gap: 1.5rem;
  }
  label {
    flex: 1;
    min-width: 12rem;
  }
  input,
  select,
  textarea {
    padding: 0.75rem;
    border: 1px solid var(--fl-border);
    border-radius: 0.5rem;
    background: var(--fl-panel);
    color: inherit;
  }
  iframe {
    width: 100%;
    min-height: 32rem;
    border: 1px solid var(--fl-border);
    border-radius: 0.75rem;
    background: white;
  }
  /* The same card and rows as Invoices. */
  .list {
    margin: 0;
    padding: 0;
    list-style: none;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
  }
  .list > li {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.75rem 1rem;
    padding: 1rem 1.25rem;
  }
  .list > li + li {
    border-top: 1px solid var(--fl-border);
  }
  .list > li > div {
    flex: 1 1 10rem;
    min-width: 0;
  }
  .list small {
    display: block;
    color: var(--fl-muted);
  }
  .pill {
    border-radius: 999px;
    padding: 0.2rem 0.6rem;
    background: var(--fl-raised);
    color: var(--fl-muted);
  }
  .campaigns-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
  }
  .campaigns-head h2 {
    margin: 0;
    font-size: 1.0625rem;
    font-weight: 600;
  }
</style>
