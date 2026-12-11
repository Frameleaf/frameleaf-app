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
  type Turn = { question: string; phase: Phase; action?: AssistantActionResponseDto; message?: string };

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
  let unlockOpen = $state(false);
  let afterUnlock: (() => void) | undefined;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let handled: AssistantAskResponseDto | undefined;

  let destroyed = false;
  onDestroy(() => {
    destroyed = true;
    clearTimeout(pollTimer);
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
    clearTimeout(pollTimer);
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
        clearTimeout(pollTimer);
        turn = undefined;
      }
    });
  });

  /** Undo waits for the background job, so the card says "Working on it" until it has finished. */
  const watch = (action: AssistantActionResponseDto) => {
    let polls = 0;
    const check = async () => {
      try {
        const job = await getMediaOperation({ id: action.mediaOperationId! });
        if (destroyed || turn?.action?.id !== action.id || turn.phase !== 'working') {
          return;
        }
        // ponytail: stop watching after ~5 minutes (a job paused for quiet hours); the change was accepted
        if (ACTIVE.has(job.status) && ++polls < MAX_POLLS) {
          pollTimer = setTimeout(() => void check(), POLL_MS);
          return;
        }
      } catch {
        // the job could not be read; the change itself was accepted, so the card moves on
      }
      if (turn?.action?.id === action.id && turn.phase === 'working') {
        turn = { ...turn, phase: 'done' };
      }
    };
    pollTimer = setTimeout(() => void check(), POLL_MS);
  };

  /** A 401 on a Locked change means the PIN; asked once, so an expired session is not asked again and again. */
  const needsPin = (error: unknown, action: AssistantActionResponseDto, retried: boolean) =>
    !retried && action.kind === 'move_to_locked' && isHttpError(error) && error.status === 401;

  const confirm = async (retried = false) => {
    const current = turn;
    if (!current?.action || current.phase !== 'proposal') {
      return;
    }
    if (current.action.needsUnlock) {
      withPin(() => {
        turn = { ...current, action: { ...current.action!, needsUnlock: false } };
        void confirm(true);
      });
      return;
    }
    turn = { ...current, phase: 'applying' };
    try {
      const action = await applyAssistantAction({
        id: current.action.id,
        assistantActionApplyDto: { confirm: true },
      });
      // a movie takes minutes and can be stopped by Undo at any time; other jobs are waited for
      const waits = !!action.mediaOperationId && action.kind !== 'make_movie';
      turn = { question: current.question, phase: waits ? 'working' : 'done', action };
      if (waits) {
        watch(action);
      }
      if (history) {
        history = [action, ...history.filter((row) => row.id !== action.id)];
      }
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
    } catch (error) {
      if (needsPin(error, current.action, retried)) {
        turn = current;
        withPin(() => void confirm(true));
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
    try {
      const undone = await undoAssistantAction({ id: action.id });
      if (turn?.action?.id === action.id) {
        clearTimeout(pollTimer);
        turn = { ...turn, phase: 'undone', action: undone };
      }
      history = history?.map((row) => (row.id === undone.id ? undone : row));
      const skipped = undoSkippedCount(undone);
      const restored = undone.undo?.restored ?? 0;
      toastManager.primary(
        skipped > 0
          ? $t('frameleaf_assistant_action_undone_partial', { values: { restored, total: restored + skipped } })
          : $t('frameleaf_assistant_action_undone'),
      );
    } catch (error) {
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

  const loadHistory = async (before?: string) => {
    historyFailed = false;
    try {
      const page = await getAssistantActions({ take: PAGE, before });
      history = [...(before ? (history ?? []) : []), ...page.actions];
      historyMore = page.hasMore;
    } catch {
      historyFailed = true;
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
      <div class="la-proposal is-done" role="status" aria-busy={turn.phase === 'working'}>
        <span class="la-done-icon"><Icon icon={mdiCheckCircle} size="24" aria-hidden="true" /></span>
        <div>
          <strong>{words(action, 'done')}</strong>
          <p>
            {turn.phase === 'working'
              ? $t('frameleaf_assistant_action_working')
              : $t('frameleaf_assistant_action_done_hint', { values: { days: ASSISTANT_UNDO_DAYS } })}
          </p>
        </div>
        <div class="la-done-buttons">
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
          <Button variant="primary" disabled={turn.phase === 'applying'} onclick={() => void confirm()}>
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
          {@const state = historyState(action)}
          {@const what = words(action, 'past')}
          <li class="la-history-row" class:is-off={state === 'undone'}>
            <span class="la-history-icon">
              <Icon icon={state === 'undone' ? mdiUndoVariant : mdiCreationOutline} size="20" aria-hidden="true" />
            </span>
            <div class="la-history-name">
              <strong>{what}</strong>
              <span>
                {formatDateTime(action.appliedAt!)}{#if state === 'undone'}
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
          <Button onclick={() => void loadHistory(history?.at(-1)?.id)}>{$t('load_more')}</Button>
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
