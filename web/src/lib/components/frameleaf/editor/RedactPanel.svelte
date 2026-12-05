<script lang="ts">
  /**
   * FL-828: the Redact brush, the first of the Generate tools (prototype `GenerateTool.jsx`,
   * approved 2026-12-03 in FL-787). Paint over what to hide; the server blurs, pixelates or covers it
   * when it renders the version. It isn't AI and never leaves the server. Spacing follows the
   * approved spacing sheet (FL-1816): 44 px to press, 12 between buttons, 24 between fields.
   */
  import EditorSlider from '$lib/components/frameleaf/editor/EditorSlider.svelte';
  import { REDACT_RADIUS_RANGE, REDACT_STYLES, type EditorRedaction, type RedactStyle } from '$lib/frameleaf/redact';
  import { Icon } from '@frameleaf/ui';
  import { mdiEraser, mdiServerOutline, mdiUndo } from '@mdi/js';
  import { t } from 'svelte-i18n';

  let {
    redactions,
    style = $bindable(),
    strength = $bindable(),
    radius = $bindable(),
    full = false,
    embedded = false,
    onUndo,
    onClear,
  }: {
    redactions: EditorRedaction[];
    style: RedactStyle;
    strength: number;
    radius: number;
    /** The version holds as much painting as it can. */
    full?: boolean;
    /** FL-945: shown inside the Generate panel, which has the heading. */
    embedded?: boolean;
    onUndo: () => void;
    onClear: () => void;
  } = $props();

  const painted = $derived(redactions.some((item) => item.strokes.length > 0));
  // a radio group: one tab stop, arrow keys move the choice
  const styleKey = (event: KeyboardEvent) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (!step) {
      return;
    }
    event.preventDefault();
    const index = REDACT_STYLES.indexOf(style);
    style = REDACT_STYLES[(index + step + REDACT_STYLES.length) % REDACT_STYLES.length];
    (event.currentTarget as HTMLElement).querySelector<HTMLElement>(`[data-style="${CSS.escape(style)}"]`)?.focus();
  };
  const styleLabel = (value: RedactStyle) =>
    value === 'blur'
      ? $t('frameleaf_editor_redact_style_blur')
      : value === 'pixelate'
        ? $t('frameleaf_editor_redact_style_pixelate')
        : $t('frameleaf_editor_redact_style_solid');
</script>

<div class={['rd', !embedded && 'ed-panel-body']}>
  {#if !embedded}
    <div class="ed-panel-head">
      <h2>{$t('frameleaf_editor_tool_generate')}</h2>
    </div>
  {/if}
  <p class="rd-help">{$t('frameleaf_editor_redact_help')}</p>

  <div class="rd-field">
    <span class="rd-label" id="rd-style">{$t('frameleaf_editor_redact_cover_with')}</span>
    <div class="rd-segmented" role="radiogroup" tabindex="-1" aria-labelledby="rd-style" onkeydown={styleKey}>
      {#each REDACT_STYLES as value (value)}
        <button
          type="button"
          role="radio"
          data-style={value}
          tabindex={style === value ? 0 : -1}
          aria-checked={style === value}
          onclick={() => (style = value)}
        >
          {styleLabel(value)}
        </button>
      {/each}
    </div>
  </div>

  {#if style !== 'solid'}
    <EditorSlider
      id="redact-strength"
      label={$t('frameleaf_editor_redact_strength')}
      value={strength}
      min={1}
      max={100}
      defaultValue={50}
      onChange={(value) => (strength = value)}
    />
  {/if}
  <EditorSlider
    id="redact-brush"
    label={$t('frameleaf_editor_redact_brush_size')}
    value={Math.round(radius * 1000) / 10}
    min={REDACT_RADIUS_RANGE[0] * 100}
    max={REDACT_RADIUS_RANGE[1] * 100}
    step={0.5}
    defaultValue={3}
    format={(value) => `${value}%`}
    onChange={(value) => (radius = value / 100)}
  />

  <div class="rd-actions">
    <button type="button" class="ed-button" disabled={!painted} onclick={onUndo}>
      <Icon icon={mdiUndo} size="18" />
      {$t('frameleaf_editor_redact_undo')}
    </button>
    <button type="button" class="ed-button" disabled={!painted} onclick={onClear}>
      <Icon icon={mdiEraser} size="18" />
      {$t('frameleaf_editor_redact_clear')}
    </button>
  </div>
  {#if full}
    <p class="rd-note warn" role="status">{$t('frameleaf_editor_redact_full')}</p>
  {/if}

  <div class="rd-runs">
    <Icon icon={mdiServerOutline} size="18" />
    <div>
      <strong>{$t('frameleaf_editor_redact_runs_title')}</strong>
      <span>{$t('frameleaf_editor_redact_runs_text')}</span>
    </div>
  </div>
  <p class="rd-note">{$t('frameleaf_editor_redact_share_note')}</p>
</div>

<style>
  .rd {
    display: grid;
    gap: var(--fl-space-6);
  }
  .rd .ed-panel-head {
    margin-bottom: calc(var(--fl-space-4) - var(--fl-space-6));
  }
  .rd p {
    margin: 0;
  }
  .rd-help,
  .rd-note {
    color: var(--fl-viewer-muted, var(--fl-muted));
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  .rd-note.warn {
    color: var(--fl-warning);
  }
  .rd-field {
    display: grid;
    gap: var(--fl-space-2);
  }
  .rd-label {
    font-size: var(--fl-font-small);
    font-weight: 600;
  }
  .rd-segmented {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: var(--fl-space-half);
    padding: var(--fl-space-half);
    border: 1px solid var(--fl-viewer-border, var(--fl-border));
    border-radius: var(--fl-radius-control);
  }
  .rd-segmented button {
    min-height: 44px;
    border: 0;
    border-radius: calc(var(--fl-radius-control) - 2px);
    background: transparent;
    color: var(--fl-viewer-muted, var(--fl-muted));
    font: inherit;
    font-size: var(--fl-font-small);
    cursor: pointer;
  }
  .rd-segmented button[aria-checked='true'] {
    background: var(--fl-viewer-raised, var(--fl-raised));
    color: var(--fl-viewer-text, var(--fl-text));
    font-weight: 600;
  }
  .rd-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-3);
  }
  .rd-actions .ed-button {
    min-height: 44px;
  }
  .rd-runs {
    display: grid;
    grid-template-columns: 18px minmax(0, 1fr);
    gap: var(--fl-space-2);
    padding-top: var(--fl-space-6);
    border-top: 1px solid var(--fl-viewer-border, var(--fl-border));
    font-size: var(--fl-font-small);
    line-height: 1.45;
  }
  .rd-runs > :global(svg) {
    margin-top: 1px; /* fl-tokens-allow: hairline under the 2px step */
    color: var(--fl-accent);
  }
  .rd-runs div {
    display: grid;
    gap: var(--fl-space-1);
  }
  .rd-runs span {
    color: var(--fl-viewer-muted, var(--fl-muted));
  }
</style>
