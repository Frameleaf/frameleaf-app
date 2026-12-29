<script lang="ts">
  /**
   * The preview beside the Simple editor (FL-1969, prototype Automations.jsx `.au-preview`): how many photos
   * match today, a few of them, the automation as one sentence, and whether to also run it on the photos
   * already in the library. The server only counts and checks; a preview never runs an action. A failed
   * preview says so and never stops a save.
   */
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import { automationShareUserIds, automationSummary, changesLibraryPhotos } from '$lib/frameleaf/automations';
  import { resolveWorkflowReferences } from '$lib/frameleaf/workflow-references';
  import { draftToCreateDto, type WorkflowDraft } from '$lib/frameleaf/workflows';
  import { Route } from '$lib/route';
  import { getAssetMediaUrl } from '$lib/utils';
  import {
    AssetMediaSize,
    previewWorkflow,
    WorkflowPreviewStepResult,
    type PluginMethodResponseDto,
    type WorkflowPreviewResponseDto,
  } from '@frameleaf/sdk';
  import { t } from '$lib/frameleaf/american';
  import { locale } from 'svelte-i18n';

  let {
    draft,
    methods,
    workflowId,
    paused = false,
    backfillHidden = false,
    oneTime = false,
    backfill = $bindable(false),
    match = $bindable(null),
    // written here for the editor to read; never read in this component
    // eslint-disable-next-line no-useless-assignment
    suggestion = $bindable(),
    // eslint-disable-next-line no-useless-assignment
    checking = $bindable(),
  }: {
    draft: WorkflowDraft;
    methods: PluginMethodResponseDto[];
    /** The stored automation, so the preview checks it against what it already did. */
    workflowId?: string;
    /** Nothing to send, for a draft with problems or one with no photos to count; the sentence still shows. */
    paused?: boolean;
    /** FL-1970: the automation cannot run on the library (it has a problem), so the choice is not offered. */
    backfillHidden?: boolean;
    /** FL-1970: the automation is off, so a run on the library is once, and it stays off afterwards. */
    oneTime?: boolean;
    /** Whether to also run the saved automation on the photos already in the library. */
    backfill?: boolean;
    /** How many photos match, and whether that is only a lower bound; null unless it is for this very draft. */
    match?: { count: number; partial: boolean } | null;
    /**
     * FL-1970: for typed words, the closeness the server suggests from the library, and how far nonsense gets,
     * with the words it was asked for; no `suggested` when nothing looks like them.
     */
    suggestion?: { query: string; suggested?: number; loosest?: number } | null;
    /** FL-1970: a preview request is waiting or on its way; false once it answered, failed or is paused. */
    checking?: boolean;
  } = $props();

  const DEBOUNCE_MS = 400;
  let result = $state<WorkflowPreviewResponseDto | null>(null);
  let loading = $state(false);
  $effect(() => {
    checking = loading;
  });
  let failed = $state(false);
  let attempt = $state(0);
  let generation = 0;
  const uid = $props.id();

  $effect(() => {
    void attempt; // Try again asks again
    // a new draft has no count until its own preview arrives
    match = null;
    if (paused) {
      result = null;
      loading = false;
      failed = false;
      return;
    }
    // read the whole draft here, so any edit restarts the wait
    const dto = { ...draftToCreateDto($state.snapshot(draft)), ...(workflowId && { workflowId }) };
    const mine = generation;
    loading = true;
    failed = false;
    const load = async () => {
      try {
        const response = await previewWorkflow({ workflowPreviewDto: dto });
        if (mine === generation) {
          result = response;
          match = { count: response.count, partial: response.partial };
          const query = dto.source?.semantic?.query;
          if (query) {
            suggestion = { query, suggested: response.suggestedMaxDistance, loosest: response.loosestMaxDistance };
          }
        }
      } catch {
        if (mine === generation) {
          result = null;
          failed = true;
        }
      } finally {
        if (mine === generation) {
          loading = false;
        }
      }
    };
    const timer = setTimeout(() => void load(), DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      generation++;
    };
  });

  /** Who the automation shares with, by id, for the summary. */
  let userNames = $state<Record<string, string>>({});
  // joined, so an edit that leaves the people alone looks nobody up again
  const shareIds = $derived(automationShareUserIds(draft, methods).join(','));
  $effect(() => {
    if (shareIds) {
      void resolveWorkflowReferences('UserId', shareIds.split(',')).then((people) => {
        userNames = Object.fromEntries(people.map(({ id, label }) => [id, label]));
      });
    }
  });
  const summary = $derived(automationSummary(draft, methods, $t, $locale ?? undefined, userNames));
  const changes = $derived(changesLibraryPhotos(draft, methods));
  /** A step the preview could not check may change the count when it runs (FL-729). */
  const unchecked = $derived(result?.steps.some((step) => step.result === WorkflowPreviewStepResult.Unchecked));
</script>

<section class="preview" aria-label={$t('automation_preview')}>
  <h2>{$headingName($t('automation_preview'))}</h2>

  {#if !paused}
    {#if failed}
      <InlineError compact message={$t('automation_preview_failed')} onRetry={() => attempt++} />
    {:else if result}
      <div class="stats" aria-live="polite" aria-busy={loading}>
        <p class="count">
          {$t(result.partial ? 'automation_preview_at_least' : 'automation_preview_count', {
            values: { count: result.count },
          })}
        </p>
        {#if unchecked}<p class="note">{$t('automation_preview_unchecked')}</p>{/if}
      </div>
      {#if result.exampleAssetIds.length > 0}
        <ul class="thumbs">
          {#each result.exampleAssetIds.slice(0, 12) as id (id)}
            <li>
              <a href={Route.viewAsset({ id })} tabindex="-1" aria-hidden="true">
                <img src={getAssetMediaUrl({ id, size: AssetMediaSize.Thumbnail })} alt="" loading="lazy" />
              </a>
            </li>
          {/each}
        </ul>
      {/if}
    {:else if loading}
      <p class="note" role="status">{$t('automation_preview_checking')}</p>
    {/if}
  {/if}

  <p class="summary">{summary}</p>

  {#if !paused && !backfillHidden}
    <div class="backfill">
      <label>
        <input type="checkbox" bind:checked={backfill} aria-describedby="{uid}-note" />
        {$t('automation_backfill')}
      </label>
      <p id="{uid}-note" class="note">
        {#if backfill && changes && match}
          {$t(match.partial ? 'automation_backfill_change_at_least' : 'automation_backfill_change', {
            values: { count: match.count },
          })}
        {:else if oneTime}
          {$t('automation_backfill_once_off')}
        {:else}
          {$t('automation_backfill_hint')}
        {/if}
      </p>
    </div>
  {/if}
</section>

<style>
  /* prototype automations.css `.au-preview` */
  .preview {
    display: grid;
    gap: var(--fl-space-3);
    padding: var(--fl-space-5);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
  }
  h2 {
    margin: 0;
    font-size: var(--fl-font-headline);
  }
  p {
    margin: 0;
  }
  .stats {
    display: grid;
    gap: var(--fl-space-2);
  }
  .count {
    font-size: var(--fl-font-headline);
    font-weight: 650;
  }
  .note {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .thumbs {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: var(--fl-space-1);
    margin: 0;
    padding: 0;
    list-style: none;
    border-radius: var(--fl-radius-sm);
    overflow: hidden;
  }
  .thumbs img {
    display: block;
    width: 100%;
    aspect-ratio: 1;
    object-fit: cover;
    background: var(--fl-raised);
  }
  .summary {
    padding: var(--fl-space-3);
    border-radius: var(--fl-radius-sm);
    background: var(--fl-canvas);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  .backfill {
    display: grid;
    gap: var(--fl-space-2);
  }
  label {
    display: flex;
    align-items: flex-start;
    gap: var(--fl-space-2);
    font-size: var(--fl-font-small);
  }
  input {
    flex: none;
    margin-top: var(--fl-space-1);
    accent-color: var(--fl-accent);
  }
</style>
