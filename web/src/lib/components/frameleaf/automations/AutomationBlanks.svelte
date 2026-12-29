<script lang="ts">
  /**
   * What a template needs before it can become an automation (FL-1970): one field per blank, using the
   * app's own pickers (the person picker, the tag and album search the editor uses, the person's named
   * places) and a plain field for text. Every blank is required, so Continue stays off until each has
   * an answer. Cancel, the close button and Escape all close it without making anything.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import Picker from '$lib/components/frameleaf/Picker.svelte';
  import PersonPicker from '$lib/components/frameleaf/people/PersonPicker.svelte';
  import type { ComboBoxOption } from '$lib/components/shared-components/Combobox.svelte';
  import { blankInputKind, blanksAnswered, templateBlankLabel, type BlankInputKind } from '$lib/frameleaf/automations';
  import {
    createdReferenceName,
    createReferenceOption,
    createWorkflowReference,
    searchWorkflowReferences,
    type WorkflowReferenceKind,
  } from '$lib/frameleaf/workflow-references';
  import { getUserPlaces, type PluginTemplateBlankDto, type PluginTemplateResponseDto } from '@frameleaf/sdk';
  import { onDestroy, onMount, tick } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  let {
    template,
    title,
    onContinue,
    onCancel,
  }: {
    template: PluginTemplateResponseDto;
    /** The template's title as the gallery showed it. */
    title: string;
    /** Every blank answered: ids as a list, text as typed. */
    onContinue: (answers: Record<string, unknown>) => void;
    onCancel: () => void;
  } = $props();

  const id = $props.id();
  const blanks = $derived(template.blanks ?? []);
  let open = $state(true);
  let answers = $state<Record<string, unknown>>({});
  /** What the dialog ends with once it has closed: the answers, or nothing for Cancel. */
  let outcome: Record<string, unknown> | undefined;
  const ready = $derived(blanksAnswered(template, answers));

  let error = $state('');
  let places = $state<ComboBoxOption[] | undefined>();
  let matches = $state<Record<string, ComboBoxOption[]>>({});
  /** The option chosen for each picker blank, kept so a later search that leaves it out still shows it. */
  let picked = $state<Record<string, ComboBoxOption>>({});
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const aborts = new Map<string, AbortController>();
  let fields = $state<HTMLElement>();

  const REFERENCE_KINDS: Partial<Record<BlankInputKind, WorkflowReferenceKind>> = {
    tag: 'TagId',
    album: 'AlbumId',
    user: 'UserId',
    space: 'SpaceId',
    preset: 'PresetId',
    board: 'BoardId',
  };

  const labelOf = (blank: PluginTemplateBlankDto) => templateBlankLabel(template, blank, $t);
  const chosen = (blank: PluginTemplateBlankDto) => {
    const value = answers[blank.key];
    return Array.isArray(value) ? (value[0] as string | undefined) : undefined;
  };
  const typed = (blank: PluginTemplateBlankDto) => {
    const value = answers[blank.key];
    return typeof value === 'string' ? value : '';
  };
  /** The chosen option: the one remembered from the choice, so a later search never empties the field. */
  const optionFor = (blank: PluginTemplateBlankDto, options: ComboBoxOption[]) =>
    picked[blank.key]?.value === chosen(blank)
      ? picked[blank.key]
      : options.find((option) => option.value === chosen(blank));
  /** The search's options, with the chosen one added when the search left it out. */
  const withPicked = (blank: PluginTemplateBlankDto, options: ComboBoxOption[]) => {
    const kept = picked[blank.key];
    return kept && kept.value === chosen(blank) && options.every((option) => option.value !== kept.value)
      ? [kept, ...options]
      : options;
  };
  const pick = (blank: PluginTemplateBlankDto, option: ComboBoxOption | undefined) => {
    const newName = option && createdReferenceName(option);
    if (newName !== undefined) {
      void create(blank, newName);
      return;
    }
    if (option) {
      picked = { ...picked, [blank.key]: option };
    }
    answer(blank, option ? [option.value] : undefined);
  };

  /** FL-2316: "Create tag" makes the tag that was typed and chooses it, so someone with no tags can still answer. */
  const create = async (blank: PluginTemplateBlankDto, tagName: string) => {
    error = '';
    try {
      const created = await createWorkflowReference('TagId', tagName);
      pick(blank, { id: created.id, label: created.label, value: created.id });
    } catch {
      error = $t('frameleaf_workflows.create_tag_failed');
    }
  };

  /** Tags and albums are searched as the person types, a page at a time, as in the editor (FL-647). */
  const search = (blank: PluginTemplateBlankDto, kind: WorkflowReferenceKind, query: string) => {
    clearTimeout(timers.get(blank.key));
    aborts.get(blank.key)?.abort();
    const abort = new AbortController();
    aborts.set(blank.key, abort);
    timers.set(
      blank.key,
      setTimeout(
        () => {
          void (async () => {
            try {
              const found = await searchWorkflowReferences(kind, query, abort.signal);
              if (!abort.signal.aborted) {
                const make = createReferenceOption(kind, query, found, (tagName) =>
                  $t('frameleaf_workflows.create_tag', { values: { name: tagName } }),
                );
                matches[blank.key] = [
                  ...found.map((item) => ({ id: item.id, label: item.label, value: item.id })),
                  ...(make ? [make] : []),
                ];
              }
            } catch {
              if (!abort.signal.aborted) {
                error = $t('automation_template_blanks_load_failed');
              }
            }
          })();
        },
        query ? 250 : 0,
      ),
    );
  };

  const loadPlaces = async () => {
    try {
      const found = await getUserPlaces();
      places = found.map((place) => ({ id: place.id, label: place.name, value: place.id }));
    } catch {
      places = [];
      error = $t('automation_template_blanks_load_failed');
    }
  };

  const answer = (blank: PluginTemplateBlankDto, value: unknown) => {
    answers = { ...answers, [blank.key]: value };
  };

  onMount(async () => {
    if (blanks.some((blank) => blankInputKind(blank.kind) === 'place')) {
      void loadPlaces();
    }
    // the first blank's field takes the cursor as the dialog opens; a picker opens its list with it
    await tick();
    fields?.querySelector<HTMLElement>('input')?.focus();
  });

  onDestroy(() => {
    for (const timer of timers.values()) {
      clearTimeout(timer);
    }
    for (const abort of aborts.values()) {
      abort.abort();
    }
  });

  const finish = () => {
    if (ready) {
      outcome = $state.snapshot(answers);
      open = false;
    }
  };
  const cancel = () => {
    outcome = undefined;
    open = false;
  };
  const closed = () => (outcome ? onContinue(outcome) : onCancel());
</script>

<Dialog
  title={$t('automation_template_blanks_title', { values: { name: title } })}
  closeLabel={$t('cancel')}
  bind:open
  onRequestClose={cancel}
  onClosed={closed}
>
  <form
    id="{id}-form"
    class="blanks"
    onsubmit={(event) => {
      event.preventDefault();
      finish();
    }}
  >
    <p class="intro">{$t('automation_template_blanks_intro')}</p>
    {#if error}<p role="alert" class="problem">{error}</p>{/if}
    <div class="fields" bind:this={fields}>
      {#each blanks as blank (blank.key)}
        {@const label = labelOf(blank)}
        {@const kind = blankInputKind(blank.kind)}
        {@const reference = REFERENCE_KINDS[kind]}
        <div class="field">
          {#if kind === 'person'}
            <!-- the picker is a group named by the label; the label is shown too, as the other blanks' are -->
            <span class="label" aria-hidden="true">{label}</span>
            <PersonPicker {label} selectedId={chosen(blank)} onPick={(person) => answer(blank, [person.id])} />
          {:else if reference}
            {@const options = withPicked(blank, matches[blank.key] ?? [])}
            <Picker
              {label}
              placeholder={$t('automation_template_blanks_choose')}
              {options}
              selectedOption={optionFor(blank, options)}
              onSearch={(query) => search(blank, reference, query)}
              onSelect={(option) => pick(blank, option)}
            />
          {:else if kind === 'place'}
            <Picker
              {label}
              placeholder={$t('automation_template_blanks_choose')}
              options={places ?? []}
              selectedOption={optionFor(blank, places ?? [])}
              onSelect={(option) => answer(blank, option ? [option.value] : undefined)}
            />
            {#if places && places.length === 0 && !error}
              <p class="hint">{$t('automation_template_blanks_no_places')}</p>
            {/if}
          {:else}
            <label for="{id}-{blank.key}">{label}</label>
            <input
              id="{id}-{blank.key}"
              type="text"
              autocomplete="off"
              value={typed(blank)}
              oninput={(event) => answer(blank, event.currentTarget.value)}
            />
          {/if}
        </div>
      {/each}
    </div>
  </form>

  {#snippet actions()}
    <Button onclick={cancel}>{$t('cancel')}</Button>
    <!-- the form's own submit button, so Enter in any field continues too -->
    <Button variant="primary" type="submit" form="{id}-form" disabled={!ready}
      >{$t('automation_template_blanks_continue')}</Button
    >
  {/snippet}
</Dialog>

<style>
  .blanks {
    display: grid;
    gap: var(--fl-space-4);
    margin-top: var(--fl-space-4);
  }
  .intro,
  .hint {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .problem {
    margin: 0;
    color: var(--fl-danger);
    font-size: var(--fl-font-small);
  }
  .fields {
    display: grid;
    gap: var(--fl-space-6);
  }
  .field {
    display: grid;
    gap: var(--fl-space-2);
    min-width: 0;
  }
  .field label {
    font-weight: 600;
  }
  /* as the album, tag and place pickers label themselves */
  .field .label {
    color: var(--fl-text);
    font-size: var(--fl-font-small);
    font-weight: 500;
  }
  .field input {
    box-sizing: border-box;
    width: 100%;
    min-height: var(--fl-control-height);
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-raised);
    color: var(--fl-text);
    font: inherit;
  }
  .field input:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
</style>
