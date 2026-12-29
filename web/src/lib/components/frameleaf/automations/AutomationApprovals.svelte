<script lang="ts">
  /**
   * "Waiting for your answer" (FL-2017, prototype Automations.jsx `ApprovalGroup`): the photos stopped at
   * an Ask me first block, one group per automation, each photo with Yes and No and both answers for the
   * whole group. A group shows its first eight photos until "Show all". An answered photo leaves the list
   * (the page drops it through `onAnswered`); an emptied group, and then the section, goes with it.
   */
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import { givesUpIn, type ApprovalGroup } from '$lib/frameleaf/automations';
  import { Route } from '$lib/route';
  import { getAssetMediaUrl } from '$lib/utils';
  import { answerWorkflowApproval, AssetMediaSize, WorkflowApprovalAnswer } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import { mdiAccountQuestionOutline } from '@mdi/js';
  import { t } from '$lib/frameleaf/american';
  import { locale } from 'svelte-i18n';
  import { SvelteSet } from 'svelte/reactivity';

  const SHOWN = 8;

  let { groups, onAnswered }: { groups: ApprovalGroup[]; onAnswered: (ids: string[]) => void } = $props();

  const expanded = new SvelteSet<string>();
  /** Requests whose answer is on its way, so a second press cannot send another. */
  const sending = new SvelteSet<string>();
  let error = $state('');
  const total = $derived(groups.reduce((sum, group) => sum + group.requests.length, 0));

  const answer = async (ids: string[], value: WorkflowApprovalAnswer) => {
    ids = ids.filter((id) => !sending.has(id));
    if (ids.length === 0) {
      return;
    }
    error = '';
    for (const id of ids) {
      sending.add(id);
    }
    // ponytail: one request per photo, all at once; the ceiling is "Yes to all" on a few hundred photos
    const results = await Promise.allSettled(
      ids.map((id) => answerWorkflowApproval({ id, workflowApprovalAnswerDto: { answer: value } })),
    );
    for (const id of ids) {
      sending.delete(id);
    }
    // 400: answered already (elsewhere, or it gave up), so it leaves the list as an answered one does
    const done = ids.filter((_, i) => {
      const result = results[i];
      return result.status === 'fulfilled' || (result.reason as { status?: number } | null)?.status === 400;
    });
    if (done.length > 0) {
      onAnswered(done);
      toastManager.primary($t('automation_approvals_answered'));
    }
    if (done.length < ids.length) {
      error = $t('automation_approvals_failed');
    }
  };
</script>

<section class="approvals" aria-labelledby="automations-approvals">
  <div>
    <h2 id="automations-approvals">
      {$headingName($t('automation_approvals_title'))}
      <span class="count">{total.toLocaleString($locale ?? undefined)}</span>
    </h2>
    <p class="au-muted">{$t('automation_approvals_help')}</p>
  </div>
  {#if error}<p role="alert" class="au-problem">{error}</p>{/if}
  {#each groups as group (group.id)}
    {@const name = group.name || $t('automation_new')}
    {@const count = group.requests.length}
    {@const shown = expanded.has(group.id) ? group.requests : group.requests.slice(0, SHOWN)}
    {@const every = group.requests.map((request) => request.id)}
    <article class="group" aria-label={name}>
      <header>
        <span class="icon" aria-hidden="true"><Icon icon={mdiAccountQuestionOutline} size="20" /></span>
        <div class="name">
          <strong>{name}</strong>
          <span class="au-muted">
            {$t('automation_approvals_photos', { values: { count } })} · {givesUpIn(group.answerBy, $t)}
          </span>
        </div>
        <div class="all">
          <Button variant="primary" onclick={() => void answer(every, WorkflowApprovalAnswer.Yes)}>
            {$t('automation_approvals_yes_all')}
          </Button>
          <Button onclick={() => void answer(every, WorkflowApprovalAnswer.No)}
            >{$t('automation_approvals_no_all')}</Button
          >
        </div>
      </header>
      <ul class="photos">
        {#each shown as request, i (request.id)}
          {@const number = i + 1}
          <li>
            <a
              href={Route.viewAsset({ id: request.assetId })}
              aria-label={$t('automation_approvals_photo', { values: { number, count } })}
            >
              <img
                src={getAssetMediaUrl({ id: request.assetId, size: AssetMediaSize.Thumbnail })}
                alt=""
                loading="lazy"
              />
            </a>
            <div class="answer">
              <Button
                label={$t('automation_approvals_yes_photo', { values: { number } })}
                disabled={sending.has(request.id)}
                onclick={() => void answer([request.id], WorkflowApprovalAnswer.Yes)}
              >
                {$t('yes')}
              </Button>
              <Button
                label={$t('automation_approvals_no_photo', { values: { number } })}
                disabled={sending.has(request.id)}
                onclick={() => void answer([request.id], WorkflowApprovalAnswer.No)}
              >
                {$t('no')}
              </Button>
            </div>
          </li>
        {/each}
      </ul>
      {#if shown.length < count}
        <div>
          <Button onclick={() => expanded.add(group.id)}>
            {$t('automation_approvals_show_all', { values: { count } })}
          </Button>
        </div>
      {/if}
    </article>
  {/each}
</section>

<style>
  /* prototype automations.css `.au-approval…` (FL-1976 mock), on the app's tokens */
  .approvals {
    display: grid;
    gap: var(--fl-space-4);
  }
  h2 {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    margin: 0 0 var(--fl-space-1);
    font-size: var(--fl-font-headline);
  }
  .approvals p {
    margin: 0;
  }
  .count {
    padding: var(--fl-space-half) var(--fl-space-2);
    border-radius: var(--fl-radius-pill);
    background: var(--fl-raised);
    color: var(--fl-muted);
    font-size: var(--fl-font-micro);
    font-weight: 600;
  }
  .group {
    display: grid;
    gap: var(--fl-space-4);
    padding: var(--fl-space-5);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
  }
  header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-3);
  }
  .icon {
    display: grid;
    flex: none;
    place-items: center;
    width: 36px;
    height: 36px;
    border-radius: var(--fl-radius-control);
    background: var(--fl-accent-soft);
    color: var(--fl-accent);
  }
  .name {
    display: grid;
    flex: 1;
    gap: var(--fl-space-1);
    min-width: 180px;
  }
  .name strong {
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .all {
    display: flex;
    gap: var(--fl-space-2);
  }
  /* every answer is a full 44px target, drawn that size with a mouse too */
  .group :global(.fl-control) {
    min-height: var(--fl-control-target);
    padding-inline: var(--fl-space-4);
  }
  .photos {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(132px, 1fr));
    gap: var(--fl-space-4);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .photos li {
    display: grid;
    gap: var(--fl-space-2);
    min-width: 0;
  }
  .photos a {
    display: block;
    border-radius: var(--fl-radius-sm);
  }
  .photos a:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .photos img {
    display: block;
    width: 100%;
    aspect-ratio: 1;
    object-fit: cover;
    background: var(--fl-raised);
    border-radius: var(--fl-radius-sm);
  }
  .answer {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: var(--fl-space-2);
  }
  .answer :global(.fl-control) {
    padding-inline: 0;
  }
  @media (max-width: 640px) {
    .group {
      padding: var(--fl-space-4);
    }
    .all {
      flex-basis: 100%;
    }
    .all :global(.fl-control) {
      flex: 1;
    }
    .photos {
      gap: var(--fl-space-3);
    }
  }
</style>
