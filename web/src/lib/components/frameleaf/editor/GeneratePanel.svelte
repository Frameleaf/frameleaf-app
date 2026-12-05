<script lang="ts">
  /**
   * FL-945: the editor's Generate panel (prototype `GenerateTool.jsx`, approved 2026-12-03 in FL-787): Describe,
   * Extend, Redact, Light & sky and Move in. Redact (FL-828) paints into the recipe; the other four make a
   * generative edit on this server's card or, after the Cloud estimate is confirmed, on Frameleaf Cloud (FL-906).
   * Order top to bottom: tools, what the tool does, its controls, where it runs, the button (or the result).
   * Spacing per the FL-1816 sheet: 44 px to press, 8 label to field, 12 between buttons, 24 between fields.
   */
  import CloudJobDialog from '$lib/components/frameleaf/cloud/CloudJobDialog.svelte';
  import GeneratePhotoPicker from '$lib/components/frameleaf/editor/GeneratePhotoPicker.svelte';
  import type { GenerateSession } from '$lib/components/frameleaf/editor/generate-session.svelte';
  import {
    DESCRIBE_EXAMPLES,
    DESCRIBE_MAX_CHARS,
    EXTEND_ASPECTS,
    GENERATION_CAP_MP,
    GEN_MODES,
    LIGHT_PRESETS,
    MAX_TRIES,
    actionKey,
    extendSides,
    extendedSize,
    generatedShare,
    type GenMode,
  } from '$lib/frameleaf/generative';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { getCloudManager } from '$lib/managers/get-cloud-manager.svelte';
  import { getAssetMediaUrl } from '$lib/utils';
  import { locale } from '$lib/stores/preferences.store';
  import { handleError } from '$lib/utils/handle-error';
  import { AssetMediaSize, type AssetGenerativeEditResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAlertCircleOutline,
    mdiArrowExpandAll,
    mdiBlurRadial,
    mdiCheck,
    mdiCloudAlertOutline,
    mdiCloudOutline,
    mdiCompare,
    mdiContentSaveOutline,
    mdiCreation,
    mdiImageMove,
    mdiRefresh,
    mdiServerOutline,
    mdiTextBoxEditOutline,
    mdiWeatherSunsetUp,
  } from '@mdi/js';
  import type { Snippet } from 'svelte';
  import { t, type Translations } from 'svelte-i18n';

  let {
    session,
    fileName,
    currentRevisionId,
    redact,
    onSaved,
  }: {
    session: GenerateSession;
    fileName: string;
    currentRevisionId: string | null;
    /** The Redact controls (FL-828), shown for the Redact tool. */
    redact: Snippet;
    /** The try kept as the working version. */
    onSaved: (edit: AssetGenerativeEditResponseDto) => void;
  } = $props();

  const ICONS: Record<GenMode, string> = {
    describe: mdiTextBoxEditOutline,
    extend: mdiArrowExpandAll,
    redact: mdiBlurRadial,
    light: mdiWeatherSunsetUp,
    move: mdiImageMove,
  };
  const LINE_ICONS = {
    good: mdiServerOutline,
    cloud: mdiCloudOutline,
    warn: mdiCloudAlertOutline,
    neutral: mdiServerOutline,
  };

  const working = $derived(session.phase === 'working');
  const result = $derived(session.phase === 'result');
  let picking = $state(false);
  let tabs = $state<HTMLElement>();

  const tabKey = (event: KeyboardEvent) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (!step || working) {
      return;
    }
    event.preventDefault();
    const index = GEN_MODES.indexOf(session.mode);
    const next = GEN_MODES[(index + step + GEN_MODES.length) % GEN_MODES.length];
    void switchMode(next);
    tabs?.querySelector<HTMLElement>(`[data-mode="${CSS.escape(next)}"]`)?.focus();
  };

  const run = async () => {
    try {
      await session.start(currentRevisionId);
    } catch (error) {
      handleError(error, $t('frameleaf_generate_error'));
    }
  };
  const switchMode = async (mode: GenMode) => {
    try {
      await session.setMode(mode);
    } catch (error) {
      handleError(error, $t('frameleaf_generate_error'));
    }
  };
  const guarded = (task: () => Promise<unknown>) => async () => {
    try {
      await task();
    } catch (error) {
      handleError(error, $t('frameleaf_generate_error'));
    }
  };
  const save = guarded(async () => {
    const edit = await session.save();
    if (edit) {
      onSaved(edit);
    }
  });

  /** Where Enter cuts out from the keyboard: moved with the arrow keys, shown while it is in use. */
  let aim = $state({ x: 0.5, y: 0.5 });
  let aiming = $state(false);
  const aimKey = (event: KeyboardEvent) => {
    const step = event.shiftKey ? 0.2 : 0.05;
    const dx = { ArrowRight: step, ArrowLeft: -step }[event.key] ?? 0;
    const dy = { ArrowDown: step, ArrowUp: -step }[event.key] ?? 0;
    if (!dx && !dy) {
      return;
    }
    event.preventDefault();
    aiming = true;
    aim = { x: Math.min(1, Math.max(0, aim.x + dx)), y: Math.min(1, Math.max(0, aim.y + dy)) };
  };
  const tapSubject = async (event: MouseEvent | KeyboardEvent) => {
    let { x, y } = aim;
    if (event instanceof MouseEvent && event.detail > 0) {
      const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
      x = Math.min(1, Math.max(0, (event.clientX - box.left) / box.width));
      y = Math.min(1, Math.max(0, (event.clientY - box.top) / box.height));
    }
    try {
      await session.pickSubject(x, y);
    } catch (error) {
      handleError(error, $t('frameleaf_generate_move_tap_error'));
    }
  };

  const size = $derived(
    session.target ? extendedSize(session.asset.width, session.asset.height, session.target) : null,
  );
  const megapixels = $derived(size ? (size.width * size.height) / 1e6 : 0);
  const tooWide = $derived(!!session.box && session.box.grows !== 'none' && !extendSides(session.box));
  const failedText = $derived(
    session.mode === 'describe' ? 'frameleaf_generate_failed_describe' : 'frameleaf_generate_failed_text',
  );
</script>

<div class="ed-panel-body gn">
  <div class="ed-panel-head">
    <h2>{$t('frameleaf_editor_tool_generate')}</h2>
  </div>

  <div
    class="gn-modes"
    role="tablist"
    tabindex="-1"
    aria-label={$t('frameleaf_generate_tools')}
    bind:this={tabs}
    onkeydown={tabKey}
  >
    {#each GEN_MODES as mode (mode)}
      <button
        type="button"
        role="tab"
        data-mode={mode}
        class="gn-mode"
        aria-selected={session.mode === mode}
        aria-controls="gn-tool"
        tabindex={session.mode === mode ? 0 : -1}
        disabled={working && session.mode !== mode}
        onclick={() => switchMode(mode)}
      >
        <Icon icon={ICONS[mode]} size="20" />
        <span>{$t(`frameleaf_generate_mode_${mode}`)}</span>
      </button>
    {/each}
  </div>

  <div class="gn-tool" id="gn-tool" role="tabpanel" aria-label={$t(`frameleaf_generate_mode_${session.mode}`)}>
    {#if session.mode === 'redact'}
      {@render redact()}
    {:else}
      <p class="gn-help">{$t(`frameleaf_generate_help_${session.mode}`)}</p>

      <fieldset class="gn-body" disabled={working}>
        <legend class="sr-only">{$t(`frameleaf_generate_mode_${session.mode}`)}</legend>
        {#if session.mode === 'describe'}
          <div class="gn-field">
            <label class="gn-label" for="gn-words">{$t('frameleaf_generate_describe_label')}</label>
            <textarea
              id="gn-words"
              class="gn-text"
              rows="3"
              maxlength={DESCRIBE_MAX_CHARS}
              placeholder={$t('frameleaf_generate_describe_placeholder')}
              bind:value={session.words}
              onkeydown={(event) => {
                if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  void run();
                }
              }}></textarea>
          </div>
          {#if session.tries.length === 0}
            <div class="gn-chips" role="group" aria-label={$t('frameleaf_generate_examples')}>
              {#each DESCRIBE_EXAMPLES as example (example)}
                <button type="button" class="ed-chip" onclick={() => (session.words = $t(example))}>
                  {$t(example)}
                </button>
              {/each}
            </div>
          {/if}
        {:else if session.mode === 'extend'}
          <div class="gn-field">
            <span class="gn-label" id="gn-shape">{$t('frameleaf_generate_extend_shape')}</span>
            <div class="gn-chips" role="radiogroup" aria-labelledby="gn-shape">
              {#each EXTEND_ASPECTS as item (item.id)}
                <button
                  type="button"
                  role="radio"
                  class="ed-chip"
                  aria-checked={session.aspect === item.id}
                  onclick={() => {
                    session.aspect = item.id;
                    session.offset = 0;
                  }}
                >
                  {item.id === 'custom' ? $t('frameleaf_generate_extend_custom') : item.id}
                </button>
              {/each}
            </div>
          </div>
          {#if session.aspect === 'custom'}
            <div class="gn-field">
              <label class="gn-label" for="gn-custom">{$t('frameleaf_generate_extend_custom_label')}</label>
              <input
                id="gn-custom"
                class="gn-input"
                bind:value={session.custom}
                aria-invalid={!session.customAspect}
                aria-describedby={session.customAspect ? undefined : 'gn-custom-hint'}
              />
              {#if !session.customAspect}
                <p class="gn-small warn" id="gn-custom-hint">{$t('frameleaf_generate_extend_custom_hint')}</p>
              {/if}
            </div>
          {/if}
          {#if session.box?.grows === 'none'}
            <p class="gn-small">{$t('frameleaf_generate_extend_same')}</p>
          {:else if session.box && size}
            <p class="gn-small">
              {$t(session.box.grows === 'sides' ? 'frameleaf_generate_extend_sides' : 'frameleaf_generate_extend_ends')}
            </p>
            {#if tooWide}
              <p class="gn-small warn">{$t('frameleaf_generate_extend_too_wide')}</p>
            {/if}
            <dl class="gn-facts">
              <dt>{$t('frameleaf_generate_extend_new_size')}</dt>
              <dd>{size.width.toLocaleString($locale)} × {size.height.toLocaleString($locale)}</dd>
              <dt>{$t('frameleaf_generate_extend_filled')}</dt>
              <dd>
                {$t('frameleaf_generate_extend_filled_value', { values: { percent: generatedShare(session.box) } })}
              </dd>
            </dl>
            {#if megapixels > GENERATION_CAP_MP}
              <p class="gn-small">
                {$t('frameleaf_generate_extend_cap', { values: { megapixels: GENERATION_CAP_MP } })}
              </p>
            {/if}
          {/if}
        {:else if session.mode === 'light'}
          {#each ['light', 'sky'] as kind (kind)}
            <div class="gn-field">
              <span class="gn-label" id={`gn-${kind}`}
                >{$t(`frameleaf_generate_light_group_${kind}` as Translations)}</span
              >
              <div class="gn-chips" role="radiogroup" aria-labelledby={`gn-${kind}`}>
                {#each LIGHT_PRESETS.filter((item) => item.kind === kind) as item (item.id)}
                  <button
                    type="button"
                    role="radio"
                    class="ed-chip"
                    aria-checked={session.light === item.id}
                    onclick={() => {
                      session.light = session.light === item.id ? null : item.id;
                      session.lightWords = '';
                    }}
                  >
                    {$t(`frameleaf_generate_light_${item.id}`)}
                  </button>
                {/each}
              </div>
            </div>
          {/each}
          <div class="gn-field">
            <label class="gn-label" for="gn-light-words">{$t('frameleaf_generate_light_words')}</label>
            <input
              id="gn-light-words"
              class="gn-input"
              maxlength={DESCRIBE_MAX_CHARS}
              placeholder={$t('frameleaf_generate_light_placeholder')}
              bind:value={session.lightWords}
              oninput={() => {
                if (session.lightWords) {
                  session.light = null;
                }
              }}
            />
          </div>
        {:else if session.mode === 'move'}
          <ol class="gn-steps">
            <li class={session.source ? 'done' : ''}>
              <span class="gn-label">{$t('frameleaf_generate_move_step_pick')}</span>
              <button type="button" class="ed-button" onclick={() => (picking = true)}>
                {session.source ? $t('frameleaf_generate_move_change') : $t('frameleaf_generate_move_choose')}
              </button>
            </li>
            <li class={session.subject ? 'done' : ''}>
              <span class="gn-label" id="gn-tap">{$t('frameleaf_generate_move_step_tap')}</span>
              {#if session.source}
                <button
                  type="button"
                  class="gn-source"
                  aria-labelledby="gn-tap"
                  aria-describedby="gn-tap-hint"
                  aria-busy={session.cutting}
                  onclick={tapSubject}
                  onkeydown={aimKey}
                  onblur={() => (aiming = false)}
                >
                  <img
                    src={getAssetMediaUrl({
                      id: session.source.id,
                      size: AssetMediaSize.Preview,
                      cacheKey: session.source.thumbhash,
                      edited: false,
                    })}
                    alt={session.source.originalFileName}
                  />
                  {#if session.subject}
                    <span
                      class="gn-tap-mark"
                      style:left={`${session.subject.x * 100}%`}
                      style:top={`${session.subject.y * 100}%`}
                      aria-hidden="true"
                    ></span>
                  {/if}
                  {#if aiming}
                    <span
                      class="gn-tap-mark gn-aim"
                      style:left={`${aim.x * 100}%`}
                      style:top={`${aim.y * 100}%`}
                      aria-hidden="true"
                    ></span>
                  {/if}
                </button>
                <p class="gn-small" id="gn-tap-hint" role="status">
                  {session.cutting
                    ? $t('frameleaf_generate_move_cutting')
                    : session.subject
                      ? $t('frameleaf_generate_move_cut')
                      : $t('frameleaf_generate_move_tap_hint')}
                </p>
              {:else}
                <p class="gn-small">{$t('frameleaf_generate_move_pick_first')}</p>
              {/if}
            </li>
            <li>
              <span class="gn-label">{$t('frameleaf_generate_move_step_place')}</span>
              <p class="gn-small">{$t('frameleaf_generate_move_place_hint')}</p>
            </li>
          </ol>
          {#if picking}
            <GeneratePhotoPicker
              bind:open={picking}
              exclude={session.asset.id}
              onPick={(asset) => session.setSource(asset)}
            />
          {/if}
        {/if}
      </fieldset>

      <div
        class={['gn-runs', session.line.tone === 'warn' && 'is-warn']}
        role={session.line.tone === 'warn' ? 'alert' : undefined}
      >
        <Icon icon={LINE_ICONS[session.line.tone]} size="18" />
        <div>
          <strong>{$t(session.line.title)}</strong>
          <span>{$t(session.line.text)}</span>
          {#if session.line.action === 'credit'}
            <button
              type="button"
              class="gn-link"
              onclick={() => getCloudManager.open('processing', { onDone: () => void session.load() })}
            >
              {$t('frameleaf_add_ai_credit')}
            </button>
          {:else if session.line.action === 'settings'}
            <a class="gn-link" href={commandCenterUrl('cloud', 'cloud-processing')}>
              {$t(
                session.line.title === 'frameleaf_generate_cant_here'
                  ? 'frameleaf_generate_set_up_cloud'
                  : 'frameleaf_generate_open_cloud_settings',
              )}
            </a>
          {/if}
        </div>
      </div>

      {#if session.phase === 'ready'}
        <div class="gn-actions">
          <button type="button" class="ed-button primary" disabled={!session.ready} onclick={run}>
            <Icon icon={mdiCreation} size="18" />
            {$t(actionKey(session.mode, session.line.runsOn === 'cloud'))}
          </button>
        </div>
      {/if}

      {#if working}
        <div class="gn-working" role="status">
          <span class="ed-status busy">
            {$t(
              session.cloudUnknown
                ? 'frameleaf_generate_cloud_unknown'
                : session.ranOn === 'cloud'
                  ? 'frameleaf_generate_working_cloud'
                  : 'frameleaf_generate_working_local',
            )}
          </span>
          {#if session.cloudUnknown}
            <span class="gn-small">{$t('frameleaf_generate_cloud_unknown_text')}</span>
          {/if}
          <button type="button" class="ed-button" onclick={guarded(() => session.stop())}>
            {$t('frameleaf_generate_stop')}
          </button>
        </div>
      {/if}

      {#if session.phase === 'failed'}
        <div class="gn-runs is-warn" role="alert">
          <Icon icon={mdiAlertCircleOutline} size="18" />
          <div>
            <strong>{$t('frameleaf_generate_failed')}</strong>
            <span>
              {$t(failedText)}
              {#if session.ranOn}
                {$t(session.ranOn === 'cloud' ? 'frameleaf_generate_failed_cloud' : 'frameleaf_generate_failed_local')}
              {/if}
            </span>
            <div class="gn-actions">
              <button type="button" class="ed-button primary" onclick={run} disabled={!session.ready}>
                <Icon icon={mdiRefresh} size="18" />
                {$t('frameleaf_generate_try_again')}
              </button>
            </div>
          </div>
        </div>
      {/if}

      {#if session.cleanupFailed}
        <div class="gn-runs is-warn" role="alert">
          <Icon icon={mdiAlertCircleOutline} size="18" />
          <div>
            <strong>{$t('frameleaf_generate_cleanup_failed')}</strong>
            <span>{$t('frameleaf_generate_cleanup_failed_text')}</span>
            <button type="button" class="gn-link" onclick={guarded(() => session.retryCleanup())}>
              {$t('frameleaf_generate_cleanup_retry')}
            </button>
          </div>
        </div>
      {/if}

      {#if result}
        <div class="gn-result">
          {#if session.lastFailed}
            <div class="gn-runs is-warn" role="alert">
              <Icon icon={mdiAlertCircleOutline} size="18" />
              <div>
                <strong>{$t('frameleaf_generate_failed')}</strong>
                <span>
                  {$t('frameleaf_generate_failed_later_text')}
                  {#if session.ranOn}
                    {$t(
                      session.ranOn === 'cloud' ? 'frameleaf_generate_failed_cloud' : 'frameleaf_generate_failed_local',
                    )}
                  {/if}
                </span>
              </div>
            </div>
          {/if}
          {#if session.tries.length > 1}
            <div class="gn-chips" role="radiogroup" aria-label={$t('frameleaf_generate_tries')}>
              {#each session.tries as edit, index (edit.id)}
                <button
                  type="button"
                  role="radio"
                  class="ed-chip"
                  aria-checked={session.shown === edit.id}
                  onclick={() => (session.shown = edit.id)}
                >
                  {$t('frameleaf_generate_try', { values: { number: index + 1 } })}
                </button>
              {/each}
            </div>
          {/if}
          {#if session.mode !== 'extend'}
            <div class="gn-actions">
              <button
                type="button"
                class="ed-chip"
                aria-pressed={session.compare}
                onclick={() => (session.compare = !session.compare)}
              >
                <Icon icon={mdiCompare} size="16" />
                {$t('frameleaf_generate_compare')}
              </button>
            </div>
          {/if}
          <div class="gn-actions">
            <button type="button" class="ed-button primary" onclick={save}>
              <Icon icon={mdiContentSaveOutline} size="18" />
              {$t('frameleaf_generate_save')}
            </button>
            <button
              type="button"
              class="ed-button"
              onclick={run}
              disabled={session.tries.length >= MAX_TRIES || !session.ready}
            >
              <Icon icon={mdiRefresh} size="18" />
              {$t('frameleaf_generate_try_again')}
            </button>
            <button type="button" class="gn-link" onclick={guarded(() => session.discard())}>
              {$t('frameleaf_generate_discard')}
            </button>
          </div>
          {#if session.tries.length >= MAX_TRIES}
            <p class="gn-small">{$t('frameleaf_generate_tries_full', { values: { count: MAX_TRIES } })}</p>
          {/if}
          <p class="gn-small">
            <Icon icon={mdiCheck} size="14" />
            {$t('frameleaf_generate_provenance', { values: { model: session.shownEdit?.model ?? 'Qwen-Image-2.1' } })}
          </p>
        </div>
      {/if}
    {/if}
  </div>
</div>

{#if session.confirming}
  <CloudJobDialog
    open
    title={$t('frameleaf_generate_cloud_title', { values: { tool: $t(`frameleaf_generate_mode_${session.mode}`) } })}
    summary={`${fileName} · ${$t(`frameleaf_generate_mode_${session.mode}`)}`}
    workName={$t('frameleaf_generate_work_name')}
    estimateWith={(sku) => session.estimate(sku)}
    onSubmitted={(job) => guarded(() => session.cloudConfirmed(job.restorationId))()}
    onDismissed={() => session.confirmDismissed()}
    dismissOnDestroy
  />
{/if}

<style>
  .gn {
    display: grid;
    gap: var(--fl-space-6, 24px);
  }
  .gn .ed-panel-head {
    margin-bottom: calc(var(--fl-space-4, 16px) - var(--fl-space-6, 24px));
  }
  .gn p {
    margin: 0;
  }
  .gn-modes {
    display: grid;
    grid-template-columns: repeat(5, minmax(0, 1fr));
    gap: var(--fl-space-2, 8px);
  }
  .gn-mode {
    display: grid;
    justify-items: center;
    gap: var(--fl-space-1, 4px);
    min-height: 56px;
    padding: var(--fl-space-2, 8px) var(--fl-space-1, 4px);
    border: 1px solid var(--fl-viewer-border, var(--fl-border));
    border-radius: var(--fl-radius-control);
    background: transparent;
    color: var(--fl-viewer-muted, var(--fl-muted));
    font: inherit;
    font-size: var(--fl-font-small);
    cursor: pointer;
  }
  .gn-mode[aria-selected='true'] {
    border-color: var(--fl-accent);
    color: var(--fl-viewer-text, var(--fl-text));
    font-weight: 600;
  }
  .gn-mode:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .gn-help,
  .gn-small {
    color: var(--fl-viewer-muted, var(--fl-muted));
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  .gn-small.warn {
    color: var(--fl-warning);
  }
  .gn-body {
    display: grid;
    gap: var(--fl-space-6, 24px);
    margin: 0;
    padding: 0;
    border: 0;
    min-width: 0;
  }
  .gn-field {
    display: grid;
    gap: var(--fl-space-2, 8px);
  }
  .gn-label {
    font-size: var(--fl-font-small);
    font-weight: 600;
  }
  .gn-text,
  .gn-input {
    width: 100%;
    min-height: 44px;
    padding: var(--fl-space-2, 8px) var(--fl-space-3, 12px);
    border: 1px solid var(--fl-viewer-border, var(--fl-border));
    border-radius: var(--fl-radius-control);
    background: var(--fl-viewer-raised, var(--fl-raised));
    color: inherit;
    font: inherit;
    resize: vertical;
  }
  .gn-chips,
  .gn-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-3, 12px);
  }
  .gn-chips :global(.ed-chip),
  .gn-actions :global(.ed-button),
  .gn-actions :global(.ed-chip) {
    min-height: 44px;
  }
  .gn-facts {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: var(--fl-space-2, 8px) var(--fl-space-4, 16px);
    margin: 0;
    font-size: var(--fl-font-small);
  }
  .gn-facts dt {
    color: var(--fl-viewer-muted, var(--fl-muted));
  }
  .gn-facts dd {
    margin: 0;
  }
  .gn-steps {
    display: grid;
    gap: var(--fl-space-6, 24px);
    margin: 0;
    padding-inline-start: var(--fl-space-5, 20px);
  }
  .gn-steps li {
    display: grid;
    gap: var(--fl-space-2, 8px);
  }
  .gn-steps li.done::marker {
    color: var(--fl-accent);
  }
  .gn-source {
    position: relative;
    display: block;
    width: 100%;
    min-height: 44px;
    padding: 0;
    border: 1px solid var(--fl-viewer-border, var(--fl-border));
    border-radius: var(--fl-radius-control);
    overflow: hidden;
    background: var(--fl-viewer-raised, var(--fl-raised));
    cursor: crosshair;
  }
  .gn-source img {
    display: block;
    width: 100%;
    height: auto;
  }
  .gn-source[aria-busy='true'] {
    opacity: 0.6;
  }
  .gn-tap-mark {
    position: absolute;
    width: 20px;
    height: 20px;
    margin: -10px 0 0 -10px;
    border: 2px solid #fff;
    border-radius: 50%;
    background: var(--fl-accent);
    box-shadow: 0 0 0 1px rgb(0 0 0 / 40%);
  }
  /* the keyboard's aim: hollow and dashed, so it never reads as the subject already cut out */
  .gn-tap-mark.gn-aim {
    background: transparent;
    border-style: dashed;
  }
  .gn-runs {
    display: grid;
    grid-template-columns: 18px minmax(0, 1fr);
    gap: var(--fl-space-2, 8px);
    padding-top: var(--fl-space-6, 24px);
    border-top: 1px solid var(--fl-viewer-border, var(--fl-border));
    font-size: var(--fl-font-small);
    line-height: 1.45;
  }
  .gn-runs > :global(svg) {
    margin-top: 1px;
    color: var(--fl-accent);
  }
  .gn-runs.is-warn > :global(svg) {
    color: var(--fl-warning);
  }
  .gn-runs div {
    display: grid;
    gap: var(--fl-space-2, 8px);
  }
  .gn-runs span {
    color: var(--fl-viewer-muted, var(--fl-muted));
  }
  .gn-link {
    justify-self: start;
    min-height: 44px;
    padding: 0;
    border: 0;
    background: none;
    color: var(--fl-accent);
    font: inherit;
    font-weight: 600;
    text-decoration: none;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
  }
  .gn-working {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3, 12px);
  }
  .gn-tool {
    display: grid;
    gap: var(--fl-space-6, 24px);
  }
  .gn-result {
    display: grid;
    gap: var(--fl-space-6, 24px);
  }
  .gn-result .gn-small {
    display: flex;
    gap: var(--fl-space-2, 8px);
    align-items: flex-start;
  }
</style>
