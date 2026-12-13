<script lang="ts">
  /**
   * Frameleaf Assistant changes on web (FL-986), after the approved prototype `AssistantPanel.jsx`
   * `Actions` (FL-799, `/?screen=assistant&view=actions`): the question as a bubble, then the proposal
   * ("Here's what I'll do. Nothing changes until you confirm."), the done card with Undo, the Undo toast,
   * and Assistant history with Undo per change for 30 days.
   *
   * The assistant's answer says when a question asks for a change (`response.request`). This component
   * proposes it through the action journal (`POST /assistant/actions`), which changes nothing, and
   * applies it only on Confirm. A move to Locked asks for the PIN first, in the in-place unlock dialog,
   * and a session without the PIN is never given a Locked thumbnail: the server leaves them out.
   */
  import { goto } from '$app/navigation';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import LockedUnlockDialog from '$lib/components/frameleaf/LockedUnlockDialog.svelte';
  import {
    actionText,
    ASSISTANT_UNDO_DAYS,
    changeLines,
    historyState,
    isHistoryRow,
    isKnownAction,
    leftOutCount,
    PROPOSAL_STRIP,
    unchangedKey,
    undoSkippedCount,
    type ActionPhrase,
  } from '$lib/frameleaf/assistant-actions';
  import { formatDateTime } from '$lib/frameleaf/date-format';
  import { Route } from '$lib/route';
  import { getAssetMediaUrl } from '$lib/utils';
  import { getServerErrorMessage } from '$lib/utils/handle-error';
  import {
    applyAssistantAction,
    AssetMediaSize,
    getAssistantActions,
    getMediaOperation,
    isHttpError,
    MediaOperationStatus,
    proposeAssistantAction,
    undoAssistantAction,
    type AssistantActionResponseDto,
    type AssistantActionTool,
    type AssistantAskResponseDto,
  } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import {
    mdiAlertCircleOutline,
    mdiCheckCircle,
    mdiCreationOutline,
    mdiFilmstrip,
    mdiImageAlbum,
    mdiShieldCheckOutline,
    mdiUndoVariant,
  } from '@mdi/js';
  import { onDestroy, untrack } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import { t } from 'svelte-i18n';

  let {
    response,
    shownIds = [],
    historyOpen = false,
  }: {
    /** The assistant's latest answer; a change is proposed when it carries a request. */
    response?: AssistantAskResponseDto;
    /** The items that were on screen when the question was asked, for a request about "these". */
    shownIds?: string[];
    historyOpen?: boolean;
  } = $props();

  type Phase = 'proposing' | 'proposal' | 'applying' | 'working' | 'done' | 'cancelled' | 'undone' | 'empty' | 'failed';
  type Turn = {
    question: string;
    phase: Phase;
    action?: AssistantActionResponseDto;
    message?: string;
    /** the job could not be read, or was still running when polling stopped: the person can check again */
    stalled?: boolean;
  };

  const id = $props.id();
  const PAGE = 50;
  const POLL_MS = 1500;
  const MAX_POLLS = 200;
  const ACTIVE = new Set<string>([
    MediaOperationStatus.Queued,
    MediaOperationStatus.Preparing,
    MediaOperationStatus.Rendering,
    MediaOperationStatus.Validating,
    MediaOperationStatus.Cancelling,
    MediaOperationStatus.Paused,
  ]);

  let turn = $state<Turn>();
  let history = $state<AssistantActionResponseDto[]>();
  let historyMore = $state(false);
  let historyFailed = $state(false);
  let undoing = $state<string>();
  /** actions whose Undo jobs are not known to have finished: shown as working, wherever they appear */
  const unsettled = new SvelteSet<string>();
  let loadingMore = $state(false);
  let unlockOpen = $state(false);
  let afterUnlock: (() => void) | undefined;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let handled: AssistantAskResponseDto | undefined;

  let destroyed = false;
  onDestroy(() => {
    destroyed = true;
    for (const timer of timers) {
      clearTimeout(timer);
    }
  });

  const words = (action: AssistantActionResponseDto, phrase: ActionPhrase) => {
    const { key, values } = actionText(action, phrase);
    return $t(key, { values });
  };

  const withPin = (run: () => void) => {
    afterUnlock = run;
    unlockOpen = true;
  };

  const propose = async (answer: AssistantAskResponseDto) => {
    const request = answer.request!;
    const assetIds = request.about === null ? shownIds : answer.results.assets.items.map((asset) => asset.id);
    if (assetIds.length === 0) {
      turn = { question: answer.query, phase: 'empty' };
      return;
    }
    turn = { question: answer.query, phase: 'proposing' };
    try {
      const action = await proposeAssistantAction({
        assistantActionProposeDto: {
          question: answer.query,
          tool: request.tool as AssistantActionTool,
          arguments: request.arguments,
          assetIds,
        },
      });
      if (handled !== answer) {
        return;
      }
      turn = isKnownAction(action)
        ? { question: answer.query, phase: 'proposal', action }
        : { question: answer.query, phase: 'failed' };
    } catch (error) {
      if (handled === answer) {
        // the server says why in words: no album or partner of that name, nothing left to change
        turn = { question: answer.query, phase: 'failed', message: getServerErrorMessage(error) };
      }
    }
  };

  $effect(() => {
    const answer = response;
    if (!answer || answer === handled) {
      return;
    }
    handled = answer;
    untrack(() => {
      if (answer.request) {
        void propose(answer);
      } else {
        // a new search: the last change is in Assistant history
        turn = undefined;
      }
    });
  });

  const sleep = () =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        resolve();
      }, POLL_MS);
      timers.add(timer);
    });

  type JobsOutcome = { status: 'succeeded' | 'failed' | 'unknown'; message?: string };

  /**
   * Wait for background jobs. `unknown` when one could not be read or is still running after ~5 minutes
   * (a job paused for quiet hours): the change was accepted but is not known to be finished.
   */
  const waitForJobs = async (jobIds: string[]): Promise<JobsOutcome> => {
    for (const jobId of jobIds) {
      for (let polls = 0; ; polls++) {
        await sleep();
        if (destroyed) {
          return { status: 'unknown' };
        }
        let job;
        try {
          job = await getMediaOperation({ id: jobId });
        } catch {
          return { status: 'unknown' };
        }
        if (job.status === MediaOperationStatus.Completed) {
          break;
        }
        if (!ACTIVE.has(job.status)) {
          return { status: 'failed', message: job.error ?? undefined };
        }
        if (polls >= MAX_POLLS) {
          return { status: 'unknown' };
        }
      }
    }
    return { status: 'succeeded' };
  };

  /** The toast after a change, with Undo; offered only once the change can be undone. */
  const changedToast = (action: AssistantActionResponseDto) =>
    toastManager.primary({
      description: words(action, 'past'),
      button: (close) => ({
        label: $t('undo'),
        onclick: () => {
          close();
          void undo(action);
        },
      }),
    });

  /** A bulk change waits for its job: the card says "Working on it" until it has finished. */
  const settle = async (action: AssistantActionResponseDto) => {
    const outcome = await waitForJobs([action.mediaOperationId!]);
    if (destroyed) {
      return;
    }
    const shown = turn?.action?.id === action.id && turn.phase === 'working' ? turn : undefined;
    if (outcome.status === 'succeeded') {
      if (shown) {
        turn = { ...shown, phase: 'done' };
      }
      changedToast(action);
    } else if (outcome.status === 'failed' && shown) {
      turn = { ...shown, phase: 'failed', message: outcome.message };
    } else if (outcome.status === 'unknown' && shown) {
      // the card keeps saying "Working on it", claims nothing more, and offers to check again
      turn = { ...shown, stalled: true };
    }
  };

  const checkAgain = (action: AssistantActionResponseDto) => {
    if (turn?.action?.id === action.id && turn.stalled) {
      turn = { ...turn, stalled: false };
      void settle(action);
    }
  };

  /** A 401 on a Locked change means the PIN; asked once, so an expired session is not asked again and again. */
  const needsPin = (error: unknown, action: AssistantActionResponseDto, retried: boolean) =>
    !retried && action.kind === 'move_to_locked' && isHttpError(error) && error.status === 401;

  /** Apply the proposal `actionId`, and only while it is still the one on the card. */
  const confirm = async (actionId: string, retried = false) => {
    const current = turn;
    if (current?.action?.id !== actionId || current.phase !== 'proposal') {
      return;
    }
    if (current.action.needsUnlock) {
      withPin(() => {
        const shown = turn;
        if (shown?.action?.id === actionId && shown.phase === 'proposal') {
          turn = { ...shown, action: { ...shown.action, needsUnlock: false } };
          void confirm(actionId, true);
        }
      });
      return;
    }
    turn = { ...current, phase: 'applying' };
    // a newer question may have replaced the card meanwhile; that card is left as it is
    const onCard = () => turn?.action?.id === actionId;
    try {
      const action = await applyAssistantAction({
        id: actionId,
        assistantActionApplyDto: { confirm: true },
      });
      // a movie takes minutes and can be stopped by Undo at any time; other jobs are waited for
      const waits = !!action.mediaOperationId && action.kind !== 'make_movie';
      if (onCard()) {
        turn = { question: current.question, phase: waits ? 'working' : 'done', action };
      }
      if (history) {
        history = [action, ...history.filter((row) => row.id !== action.id)];
      }
      if (waits) {
        void settle(action);
      } else {
        changedToast(action);
      }
    } catch (error) {
      if (!onCard()) {
        toastManager.danger(getServerErrorMessage(error) || $t('frameleaf_assistant_action_failed'));
        return;
      }
      if (needsPin(error, current.action, retried)) {
        turn = current;
        withPin(() => void confirm(actionId, true));
        return;
      }
      turn = { ...current, phase: 'failed', message: getServerErrorMessage(error) };
    }
  };

  const undo = async (action: AssistantActionResponseDto, retried = false) => {
    if (undoing) {
      return;
    }
    undoing = action.id;
    // marked before the request: a history reload meanwhile already reads it as undone
    unsettled.add(action.id);
    try {
      const undone = await undoAssistantAction({ id: action.id });
      // putting items back can be a background job too; "Undone" only once it has finished
      const jobIds = undone.undo?.mediaOperationIds ?? [];
      const outcome: JobsOutcome = jobIds.length > 0 ? await waitForJobs(jobIds) : { status: 'succeeded' };
      if (destroyed) {
        return;
      }
      if (outcome.status !== 'unknown') {
        unsettled.delete(action.id);
      }
      if (outcome.status === 'failed') {
        toastManager.danger(outcome.message || $t('frameleaf_assistant_action_undo_failed'));
        return;
      }
      if (outcome.status === 'unknown') {
        toastManager.primary($t('frameleaf_assistant_action_working'));
        return;
      }
      history = history?.map((row) => (row.id === undone.id ? undone : row));
      const shown = turn;
      if (shown?.action?.id === action.id) {
        turn = { ...shown, phase: 'undone', action: undone };
      }
      const skipped = undoSkippedCount(undone);
      const restored = undone.undo?.restored ?? 0;
      toastManager.primary(
        skipped > 0
          ? $t('frameleaf_assistant_action_undone_partial', { values: { restored, total: restored + skipped } })
          : $t('frameleaf_assistant_action_undone'),
      );
    } catch (error) {
      // the request itself failed: nothing was undone
      unsettled.delete(action.id);
      if (needsPin(error, action, retried)) {
        // taking items out of Locked needs the PIN, as Unlock always does
        undoing = undefined;
        withPin(() => void undo(action, true));
        return;
      }
      toastManager.danger(getServerErrorMessage(error) || $t('frameleaf_assistant_action_undo_failed'));
    } finally {
      undoing = undefined;
    }
  };

  /** Each load is numbered; a page that a newer load (reopening history) overtook is dropped, not appended. */
  let historyLoad = 0;
  const loadHistory = async (before?: string) => {
    if (before && loadingMore) {
      return;
    }
    const load = ++historyLoad;
    historyFailed = false;
    if (before) {
      loadingMore = true;
    }
    try {
      const page = await getAssistantActions({ take: PAGE, before });
      if (load === historyLoad) {
        history = [...(before ? (history ?? []) : []), ...page.actions];
        historyMore = page.hasMore;
      }
    } catch {
      if (load === historyLoad) {
        historyFailed = true;
      }
    } finally {
      if (before) {
        loadingMore = false;
      }
    }
  };

  $effect(() => {
    if (historyOpen) {
      untrack(() => void loadHistory());
    }
  });

  const rows = $derived((history ?? []).filter((action) => isHistoryRow(action)));
  const strip = $derived(turn?.action?.sampleAssetIds.slice(0, PROPOSAL_STRIP) ?? []);
  const more = $derived(Math.max(0, (turn?.action?.total ?? 0) - strip.length));
  const leftOut = $derived(turn?.action ? leftOutCount(turn.action) : 0);
  const openTarget = $derived.by(() => {
    const action = turn?.action;
    if (!action) {
      return;
    }
    if ((action.kind === 'create_album' || action.kind === 'add_to_album') && action.albumId) {
      return {
        icon: mdiImageAlbum,
        label: $t('frameleaf_assistant_action_open_album'),
        href: Route.viewAlbum({ id: action.albumId }),
      };
    }
    if (action.kind === 'make_movie') {
      return {
        icon: mdiFilmstrip,
        label: $t('frameleaf_assistant_action_open_studio'),
        href: Route.studio({ projectId: action.studioProjectId }),
      };
    }
  });
</script>

{#if turn}
  <div class="la-chat">
    <p class="la-you">{turn.question}</p>
    {#if turn.phase === 'proposing'}
      <p class="la-said" role="status" aria-busy="true">{$t('frameleaf_assistant_thinking')}</p>
    {:else if turn.phase === 'empty'}
      <p class="la-said" role="status">{$t('frameleaf_assistant_action_empty')}</p>
    {:else if turn.phase === 'cancelled'}
      <p class="la-said" role="status">{$t('frameleaf_assistant_action_cancelled')}</p>
    {:else if turn.phase === 'undone'}
      <p class="la-said" role="status">{$t('frameleaf_assistant_action_undone')}</p>
    {:else if turn.phase === 'failed'}
      <p class="la-said is-warn" role="alert">
        <Icon icon={mdiAlertCircleOutline} size="18" aria-hidden="true" />
        {turn.message || $t('frameleaf_assistant_action_failed')}
      </p>
    {:else if turn.action && (turn.phase === 'done' || turn.phase === 'working')}
      {@const action = turn.action}
      <!-- working: the change, or its Undo, is still running in the background -->
      {@const busy = turn.phase === 'working' || undoing === action.id || unsettled.has(action.id)}
      <div class="la-proposal is-done" role="status" aria-busy={busy}>
        <span class="la-done-icon"><Icon icon={mdiCheckCircle} size="24" aria-hidden="true" /></span>
        <div>
          <strong>{busy ? words(action, 'title') : words(action, 'done')}</strong>
          <p>
            {busy
              ? $t('frameleaf_assistant_action_working')
              : $t('frameleaf_assistant_action_done_hint', { values: { days: ASSISTANT_UNDO_DAYS } })}
          </p>
        </div>
        <div class="la-done-buttons">
          {#if turn.phase === 'working' && turn.stalled}
            <Button onclick={() => checkAgain(action)}>{$t('refresh')}</Button>
          {/if}
          <Button disabled={turn.phase === 'working' || undoing === action.id} onclick={() => void undo(action)}>
            {$t('undo')}
          </Button>
          {#if openTarget}
            {@const target = openTarget}
            <Button variant="primary" onclick={() => void goto(target.href)}>
              <Icon icon={target.icon} size="18" aria-hidden="true" />
              {target.label}
            </Button>
          {/if}
        </div>
      </div>
    {:else if turn.action}
      {@const action = turn.action}
      <section class="la-proposal" aria-labelledby="{id}-proposal">
        <p class="la-said">{$t('frameleaf_assistant_action_said')}</p>
        <h3 id="{id}-proposal">{words(action, 'title')}</h3>
        {#if strip.length > 0}
          <div class="la-proposal-strip" aria-hidden="true">
            {#each strip as assetId (assetId)}
              <img src={getAssetMediaUrl({ id: assetId, size: AssetMediaSize.Thumbnail })} alt="" loading="lazy" />
            {/each}
            {#if more > 0}
              <span>+{more}</span>
            {/if}
          </div>
        {/if}
        <ul class="la-changes">
          {#each changeLines(action) as line (line.key)}
            <li>
              <Icon icon={line.icon} size="18" aria-hidden="true" />
              {$t(line.key, { values: line.values })}
            </li>
          {/each}
          {#if leftOut > 0}
            <li>
              <Icon icon={mdiAlertCircleOutline} size="18" aria-hidden="true" />
              {$t('frameleaf_assistant_action_left_out', { values: { count: leftOut } })}
            </li>
          {/if}
          <li class="is-quiet">
            <Icon icon={mdiShieldCheckOutline} size="18" aria-hidden="true" />
            {$t(unchangedKey(action))}
          </li>
        </ul>
        <div class="la-proposal-actions">
          <Button disabled={turn.phase === 'applying'} onclick={() => (turn = { ...turn!, phase: 'cancelled' })}>
            {$t('cancel')}
          </Button>
          <Button variant="primary" disabled={turn.phase === 'applying'} onclick={() => void confirm(action.id)}>
            {$t('confirm')}
          </Button>
        </div>
      </section>
    {/if}
  </div>
{/if}

{#if historyOpen}
  <section class="la-history" aria-labelledby="{id}-history">
    <div class="la-history-heading">
      <h3 id="{id}-history">{$t('frameleaf_assistant_history')}</h3>
      <p>{$t('frameleaf_assistant_history_hint', { values: { days: ASSISTANT_UNDO_DAYS } })}</p>
    </div>
    {#if historyFailed}
      <p class="la-said is-warn" role="alert">
        <Icon icon={mdiAlertCircleOutline} size="18" aria-hidden="true" />
        <span>{$t('frameleaf_assistant_history_failed')}</span>
        <button type="button" class="la-link" onclick={() => void loadHistory()}>
          {$t('frameleaf_search_ask_retry')}
        </button>
      </p>
    {:else if history && rows.length === 0 && !historyMore}
      <p class="la-said">{$t('frameleaf_assistant_history_empty')}</p>
    {:else if history}
      <ul class="la-history-rows">
        {#each rows as action (action.id)}
          {@const state = unsettled.has(action.id) ? 'working' : historyState(action)}
          {@const what = words(action, 'past')}
          <li class="la-history-row" class:is-off={state === 'undone'}>
            <span class="la-history-icon">
              <Icon icon={state === 'undone' ? mdiUndoVariant : mdiCreationOutline} size="20" aria-hidden="true" />
            </span>
            <div class="la-history-name">
              <strong>{what}</strong>
              <span>
                {formatDateTime(action.appliedAt!)}{#if state === 'working'}
                  &middot; {$t('frameleaf_assistant_action_working')}{:else if state === 'undone'}
                  &middot; {$t('frameleaf_assistant_history_undone')}{:else if state === 'expired'}
                  &middot; {$t('frameleaf_assistant_history_expired', { values: { days: ASSISTANT_UNDO_DAYS } })}{/if}
              </span>
            </div>
            {#if state === 'undoable'}
              <Button
                label={$t('frameleaf_assistant_action_undo_label', { values: { what } })}
                disabled={undoing === action.id}
                onclick={() => void undo(action)}
              >
                <Icon icon={mdiUndoVariant} size="18" aria-hidden="true" />
                {$t('undo')}
              </Button>
            {/if}
          </li>
        {/each}
      </ul>
      {#if historyMore}
        <div class="la-history-more">
          <Button disabled={loadingMore} onclick={() => void loadHistory(history?.at(-1)?.id)}>{$t('load_more')}</Button
          >
        </div>
      {/if}
    {/if}
  </section>
{/if}

<LockedUnlockDialog
  bind:open={unlockOpen}
  onUnlocked={() => {
    const run = afterUnlock;
    afterUnlock = undefined;
    run?.();
  }}
/>

<style>
  /* The prototype's assistant.css `.la-chat`, `.la-proposal` and `.la-history-row` (FL-799), on the app's tokens. */
  .la-chat {
    display: grid;
    gap: var(--fl-space-4);
    max-width: 720px;
  }
  .la-you {
    justify-self: end;
    max-width: 80%;
    margin: 0;
    padding: var(--fl-space-3) var(--fl-space-4);
    background: var(--fl-accent-soft);
    border-radius: var(--fl-radius-card);
  }
  .la-said {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    gap: var(--fl-space-3);
    margin: 0;
    color: var(--fl-muted);
    line-height: 1.5;
  }
  .la-said.is-warn {
    padding: var(--fl-space-3) var(--fl-space-4);
    color: var(--fl-text);
    background: color-mix(in srgb, var(--fl-warning) 16%, transparent);
    border-radius: var(--fl-radius-control);
  }
  .la-said :global(svg) {
    flex: none;
    margin-top: var(--fl-space-half);
  }
  .la-proposal {
    display: grid;
    gap: var(--fl-space-4);
    padding: var(--fl-space-6);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .la-proposal h3 {
    margin: 0;
    font: var(--fl-type-headline);
  }
  .la-proposal-strip {
    display: flex;
    gap: var(--fl-space-2);
    overflow: hidden;
  }
  .la-proposal-strip img,
  .la-proposal-strip span {
    flex: none;
    width: 64px;
    height: 64px;
    object-fit: cover;
    border-radius: var(--fl-radius-control);
  }
  .la-proposal-strip span {
    display: grid;
    place-items: center;
    color: var(--fl-muted);
    font-weight: 600;
    background: var(--fl-raised);
  }
  .la-changes {
    display: grid;
    gap: var(--fl-space-3);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .la-changes li {
    display: flex;
    align-items: flex-start;
    gap: var(--fl-space-3);
    line-height: 1.5;
  }
  .la-changes :global(svg) {
    flex: none;
    margin-top: var(--fl-space-half);
    color: var(--fl-accent);
  }
  .la-changes li.is-quiet {
    color: var(--fl-muted);
  }
  .la-proposal-actions,
  .la-done-buttons {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: var(--fl-space-3);
  }
  .la-proposal-actions {
    padding-top: var(--fl-space-2);
  }
  .la-proposal.is-done {
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
  }
  .la-done-icon {
    display: grid;
    color: var(--fl-accent);
  }
  .la-proposal.is-done p {
    margin: var(--fl-space-1) 0 0;
    color: var(--fl-muted);
  }
  .la-history {
    display: grid;
    gap: var(--fl-space-6);
    padding: var(--fl-space-6);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .la-history-heading h3,
  .la-history-heading p {
    margin: 0;
  }
  .la-history-heading h3 {
    font: var(--fl-type-headline);
  }
  .la-history-heading p {
    margin-top: var(--fl-space-2);
    color: var(--fl-muted);
    font: var(--fl-type-callout);
  }
  .la-history-rows {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .la-history-row {
    display: grid;
    grid-template-columns: 44px minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--fl-space-4);
    padding: var(--fl-space-4) 0;
    border-top: 1px solid var(--fl-border);
  }
  .la-history-icon {
    display: grid;
    place-items: center;
    width: 44px;
    height: 44px;
    color: var(--fl-accent);
    background: color-mix(in srgb, var(--fl-accent) 13%, transparent);
    border-radius: var(--fl-radius-card);
  }
  .la-history-row.is-off .la-history-icon {
    color: var(--fl-muted);
    background: var(--fl-raised);
  }
  .la-history-name strong {
    display: block;
    font-weight: 600;
  }
  .la-history-name span {
    display: block;
    margin-top: var(--fl-space-1);
    color: var(--fl-muted);
    font: var(--fl-type-callout);
  }
  .la-history-more {
    display: flex;
    justify-content: center;
  }
  .la-link {
    padding: 0;
    color: var(--fl-accent);
    font: inherit;
    font-weight: 500;
    background: transparent;
    border: 0;
    cursor: pointer;
  }
  @media (max-width: 640px) {
    .la-proposal,
    .la-history {
      padding: var(--fl-space-4);
    }
    .la-proposal.is-done {
      grid-template-columns: auto minmax(0, 1fr);
    }
    .la-done-buttons {
      grid-column: 1 / -1;
    }
    .la-history-row {
      grid-template-columns: 44px minmax(0, 1fr);
    }
    .la-history-row :global(button) {
      grid-column: 1 / -1;
      justify-self: end;
    }
  }
</style>
