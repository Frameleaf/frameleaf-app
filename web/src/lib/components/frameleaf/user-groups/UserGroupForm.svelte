<script lang="ts">
  /**
   * A group's name and colour (FL-805, prototype `GroupForm` in settings-v2/cloud/Groups.jsx): for a new
   * group ("Make group") and for Rename ("Save"). A name another group already has is refused under the
   * field before anything is sent.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import {
    DEFAULT_GROUP_COLOUR,
    GROUP_COLOURS,
    groupColourName,
    type GroupColour,
  } from '$lib/components/frameleaf/user-groups/user-groups';
  import { Icon } from '@frameleaf/ui';
  import { mdiCheck } from '@mdi/js';
  import { untrack } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  let {
    open = $bindable(false),
    title,
    action,
    start,
    taken = [],
    onSave,
  }: {
    open?: boolean;
    title: string;
    /** The primary button: "Make group" or "Save". */
    action: string;
    start?: { name: string; color?: string | null };
    /** Names other groups already have. */
    taken?: string[];
    /** Resolves when saved; a throw keeps the sheet open with "That didn't save". */
    onSave: (value: { name: string; color: GroupColour }) => Promise<void>;
  } = $props();

  let name = $state(untrack(() => start?.name ?? ''));
  let colour = $state<GroupColour>(untrack(() => (start ? groupColourName(start.color) : DEFAULT_GROUP_COLOUR)));
  let busy = $state(false);
  let failed = $state(false);
  const fieldId = $props.id();

  const next = $derived(name.trim());
  const clash = $derived(taken.some((other) => other.trim().toLowerCase() === next.toLowerCase()));
  const unchanged = $derived(!!start && next === start.name && colour === groupColourName(start.color));

  const save = async () => {
    if (!next || clash || busy) {
      return;
    }
    busy = true;
    failed = false;
    try {
      await onSave({ name: next, color: colour });
      open = false;
    } catch {
      failed = true;
    } finally {
      busy = false;
    }
  };
</script>

<Dialog {title} closeLabel={$t('close')} bind:open>
  {#snippet actions()}
    <Button onclick={() => (open = false)}>{$t('cancel')}</Button>
    <Button type="submit" form="{fieldId}-form" variant="primary" disabled={busy || !next || clash || unchanged}>
      {action}
    </Button>
  {/snippet}
  <form
    id="{fieldId}-form"
    class="group-form"
    onsubmit={(event) => {
      event.preventDefault();
      void save();
    }}
  >
    {#if failed}
      <p class="error" role="alert">{$t('user_group_save_error')}</p>
    {/if}
    <label class="field">
      <span>{$t('user_group_name')}</span>
      <input
        data-initial-focus
        type="text"
        maxlength="100"
        autocomplete="off"
        placeholder={$t('user_group_name_placeholder')}
        bind:value={name}
        aria-invalid={clash ? 'true' : undefined}
        aria-describedby={clash ? `${fieldId}-taken` : undefined}
      />
      {#if clash}
        <small id="{fieldId}-taken" class="field-error">
          {$t('user_group_name_taken', { values: { name: next } })}
        </small>
      {/if}
    </label>
    <fieldset class="field">
      <legend>{$t('user_group_colour')}</legend>
      <small>{$t('user_group_colour_help')}</small>
      <div class="swatches">
        {#each GROUP_COLOURS as [id, value] (id)}
          <button
            type="button"
            class="swatch"
            style:background={value}
            aria-pressed={colour === id}
            aria-label={$t(`user_group_colour_${id}`)}
            title={$t(`user_group_colour_${id}`)}
            onclick={() => (colour = id)}
          >
            {#if colour === id}<Icon icon={mdiCheck} size="16" aria-hidden />{/if}
          </button>
        {/each}
      </div>
    </fieldset>
  </form>
</Dialog>

<style>
  .group-form {
    display: grid;
    gap: var(--fl-space-6);
  }
  .field {
    display: grid;
    gap: var(--fl-space-2);
    margin: 0;
    padding: 0;
    border: 0;
    min-width: 0;
  }
  .field > span,
  legend {
    padding: 0;
    color: var(--fl-text);
    font-size: var(--fl-font-small);
    font-weight: 600;
  }
  legend {
    margin-bottom: var(--fl-space-2);
  }
  input {
    width: 100%;
    min-height: var(--fl-control-height);
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-raised);
    color: var(--fl-text);
    font: inherit;
  }
  input[aria-invalid='true'] {
    border-color: var(--fl-danger);
  }
  small {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  .field-error {
    color: var(--fl-danger);
  }
  .error {
    margin: 0;
    padding: var(--fl-space-3) var(--fl-space-4);
    border-radius: var(--fl-radius-control);
    background: color-mix(in srgb, var(--fl-danger) 14%, transparent);
    color: var(--fl-text);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  .swatches {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-3);
    margin-top: var(--fl-space-2);
  }
  .swatch {
    display: grid;
    place-items: center;
    width: 32px;
    height: 32px;
    padding: 0;
    border: 2px solid transparent;
    border-radius: 50%;
    color: white;
    cursor: pointer;
  }
  .swatch[aria-pressed='true'] {
    box-shadow:
      0 0 0 2px var(--fl-panel),
      0 0 0 4px var(--fl-text);
  }
  .swatch:focus-visible {
    outline: 2px solid var(--fl-accent);
    outline-offset: 3px;
  }
</style>
