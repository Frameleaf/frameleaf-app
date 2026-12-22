<script lang="ts">
  /**
   * One workflow step parameter (FL-82), ported from `Parameter` in the design template:
   * objects as fieldsets in the plugin's order, lists of choices, tag and album
   * references, switches, choices and text or number fields. Every edit goes through
   * `updateWorkflowParameter`, so fields the schema does not describe stay as they are, and a value
   * outside the schema's choices is shown as the current value instead of being dropped.
   *
   * Credential parameters are write-only: a stored value is never shown, only replaced or removed.
   */
  import Self from '$lib/components/frameleaf/WorkflowParameter.svelte';
  import '$lib/frameleaf/workflow-parameter.css';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Picker from '$lib/components/frameleaf/Picker.svelte';
  import type { ComboBoxOption } from '$lib/components/shared-components/Combobox.svelte';
  import {
    createdReferenceName,
    createReferenceOption,
    createWorkflowReference,
    isWorkflowReferenceKind,
    resolveWorkflowReferences,
    searchWorkflowReferences,
  } from '$lib/frameleaf/workflow-references';
  import {
    isArraySchema,
    isCredentialKey,
    isObjectSchema,
    orderedProperties,
    updateWorkflowParameter,
    type WorkflowParameterSchema,
  } from '$lib/frameleaf/workflows';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { onDestroy, untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { t, type Translations } from 'svelte-i18n';

  let {
    schema,
    value,
    label,
    name = '',
    path = [],
    required = false,
    disabled = false,
    storedSecrets = [],
    onChange,
  }: {
    schema: WorkflowParameterSchema;
    value: unknown;
    label: string;
    /** The parameter's key; decides whether it is a credential. */
    name?: string;
    /** The key path from the step's parameters, to match stored credentials. */
    path?: string[];
    required?: boolean;
    disabled?: boolean;
    storedSecrets?: string[];
    onChange: (next: unknown) => void;
  } = $props();

  const id = $props.id();
  const entries = $derived(Array.isArray(value) ? (value as unknown[]) : []);
  // FL-647: tag and album choices are searched for as the person types, not loaded all at once
  const referenceKind = $derived(isWorkflowReferenceKind(schema.uiHint?.type) ? schema.uiHint.type : undefined);
  const referenceNames = new SvelteMap<string, string>();
  const attempted = new Set<string>();
  // lookups still out; overlapping lookups each count, so the last one to finish clears it
  let pending = $state(0);
  const resolving = $derived(pending > 0);
  let destroyed = false;
  // bumped by a session lock or an account change: lookups that were out then neither fill nor count,
  // and (being reactive) the chosen names are looked up again
  let epoch = $state(0);
  let matches = $state<ComboBoxOption[]>([]);
  let picked = $state<ComboBoxOption | undefined>();
  /** FL-2316: a tag made from the picker could not be created. */
  let createFailed = $state(false);
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  let searchAbort: AbortController | undefined;
  const isCredential = $derived(isCredentialKey(name));
  const hasStoredSecret = $derived(isCredential && value === undefined && storedSecrets.includes(path.join('.')));
  const numeric = $derived(schema.type === 'number' || schema.type === 'integer');
  const referenceLabel = (itemId: string) =>
    referenceNames.get(itemId) ??
    (resolving ? itemId : $t('frameleaf_workflows.unavailable_selection', { values: { id: itemId } }));

  // a saved workflow's choices are shown by name: read only the ones chosen
  $effect(() => {
    const kind = referenceKind;
    // each choice is read at most once: one that cannot be read stays an unavailable selection
    const ids = entries.map(String).filter((itemId) => !referenceNames.has(itemId) && !attempted.has(itemId));
    if (!kind || ids.length === 0) {
      return;
    }
    for (const itemId of ids) {
      attempted.add(itemId);
    }
    untrack(() => pending++);
    const started = epoch;
    // a result always lands (the ids are not asked again), unless the component is gone or locked since
    void resolveWorkflowReferences(kind, ids)
      .then((found) => {
        if (!destroyed && started === epoch) {
          for (const item of found) {
            referenceNames.set(item.id, item.label);
          }
        }
      })
      .finally(() => {
        if (!destroyed && started === epoch) {
          pending--;
        }
      });
  });

  const searchReferences = (query: string) => {
    const kind = referenceKind;
    if (!kind) {
      return;
    }
    clearTimeout(searchTimer);
    searchAbort?.abort();
    const abort = new AbortController();
    searchAbort = abort;
    searchTimer = setTimeout(
      () => {
        searchWorkflowReferences(kind, query, abort.signal)
          .then((found) => {
            if (abort.signal.aborted) {
              return;
            }
            for (const item of found) {
              referenceNames.set(item.id, item.label);
            }
            // FL-2316: a tag that does not exist yet can be made from here
            const create = createReferenceOption(kind, query, found, (tagName) =>
              $t('frameleaf_workflows.create_tag', { values: { name: tagName } }),
            );
            matches = [
              ...found.map((item) => ({ id: item.id, label: item.label, value: item.id })),
              ...(create ? [create] : []),
            ];
          })
          .catch(() => {
            // identifiers can still be entered directly
          });
      },
      query ? 250 : 0,
    );
  };

  const addReference = (option: ComboBoxOption | undefined) => {
    picked = undefined;
    const newName = option && createdReferenceName(option);
    if (newName !== undefined) {
      void createReference(newName);
      return;
    }
    if (option && !entries.includes(option.value)) {
      onChange([...entries, option.value]);
    }
  };

  /** FL-2316: makes the tag that was typed and adds it, as choosing an existing one does. */
  const createReference = async (tagName: string) => {
    const started = epoch;
    createFailed = false;
    try {
      const created = await createWorkflowReference('TagId', tagName);
      if (destroyed || started !== epoch) {
        return;
      }
      referenceNames.set(created.id, created.label);
      matches = [];
      if (!entries.includes(created.id)) {
        onChange([...entries, created.id]);
      }
    } catch {
      if (!destroyed && started === epoch) {
        createFailed = true;
      }
    }
  };

  // A session lock forgets every tag and album name this picker read while unlocked, and an account
  // change everything the previous account read; the chosen ones are read again for the session now.
  let owner = authManager.authenticated ? authManager.user.id : '';
  const forgetOnLock = () => {
    epoch++;
    clearTimeout(searchTimer);
    searchAbort?.abort();
    matches = [];
    pending = 0;
    attempted.clear();
    referenceNames.clear();
  };
  const forgetOnAccountChange = (userId: string) => {
    if (userId !== owner) {
      owner = userId;
      forgetOnLock();
    }
  };
  const stopListening = eventManager.on({
    SessionLocked: forgetOnLock,
    SessionLockedRemote: forgetOnLock,
    AuthUserLoaded: (user) => forgetOnAccountChange(user.id),
    AuthLogout: () => forgetOnAccountChange(''),
  });

  onDestroy(() => {
    stopListening();
    destroyed = true;
    clearTimeout(searchTimer);
    searchAbort?.abort();
  });
  const lines = (text: string) =>
    text
      .split('\n')
      .map((item) => item.trim())
      .filter(Boolean);
</script>

{#if isObjectSchema(schema)}
  <fieldset class="wd-object" {disabled}>
    <legend>{label}{required ? ' *' : ''}</legend>
    {#if schema.description}<p>{schema.description}</p>{/if}
    {#each orderedProperties(schema) as [key, child] (key)}
      <Self
        schema={child}
        name={key}
        path={[...path, key]}
        label={child.title ?? key}
        required={schema.required?.includes(key)}
        value={(value as Record<string, unknown> | undefined)?.[key]}
        {disabled}
        {storedSecrets}
        onChange={(next) => onChange(updateWorkflowParameter(value ?? {}, [key], next))}
      />
    {/each}
  </fieldset>
{:else if isArraySchema(schema) && referenceKind}
  <fieldset class="wd-object" {disabled}>
    <legend>{label}{required ? ' *' : ''}</legend>
    <div class="wd-reference-values">
      {#each entries as entry, index (`${index}:${String(entry)}`)}
        <span>
          {referenceLabel(String(entry))}
          <Button
            {disabled}
            label={$t('frameleaf_workflows.remove_named', { values: { name: referenceLabel(String(entry)) } })}
            onclick={() => onChange(entries.filter((_, i) => i !== index))}
          >
            {$t('frameleaf_workflows.remove')}
          </Button>
        </span>
      {/each}
    </div>
    <!-- FL-1973: a single choice (one preset, one place) is changed by removing it first -->
    {#if !schema.maxItems || entries.length < schema.maxItems}
      <div class="wd-field">
        <Picker
          label={$t(
            {
              TagId: 'frameleaf_workflows.find_tag',
              AlbumId: 'frameleaf_workflows.find_album',
              UserId: 'frameleaf_workflows.find_person',
              SpaceId: 'frameleaf_workflows.find_space',
              PlaceId: 'frameleaf_workflows.find_place',
              PresetId: 'frameleaf_workflows.find_preset',
              BoardId: 'frameleaf_workflows.find_board',
            }[referenceKind] as Translations,
          )}
          placeholder={$t('frameleaf_workflows.choose_to_add')}
          options={matches.filter((item) => !entries.includes(item.value))}
          bind:selectedOption={picked}
          {disabled}
          onSearch={searchReferences}
          onSelect={addReference}
        />
        {#if createFailed}<small role="alert">{$t('frameleaf_workflows.create_tag_failed')}</small>{/if}
      </div>
    {/if}
    <details>
      <summary>{$t('frameleaf_workflows.advanced_identifiers')}</summary>
      <textarea
        aria-label={label}
        {disabled}
        rows={3}
        value={entries.join('\n')}
        onchange={(event) => onChange(lines(event.currentTarget.value))}></textarea>
      <small>{$t('frameleaf_workflows.identifiers_help')}</small>
    </details>
  </fieldset>
{:else if isArraySchema(schema)}
  <fieldset class="wd-object" {disabled}>
    <legend>{label}{required ? ' *' : ''}</legend>
    {#if schema.description}<p>{schema.description}</p>{/if}
    {#if schema.enum}
      <div class="wd-enum-list">
        {#each [...new Set([...schema.enum, ...entries])] as option (String(option))}
          <label>
            <input
              type="checkbox"
              checked={entries.includes(option)}
              onchange={(event) =>
                onChange(
                  event.currentTarget.checked ? [...entries, option] : entries.filter((entry) => entry !== option),
                )}
            />
            {schema.enum.includes(option)
              ? String(option)
              : $t('frameleaf_workflows.unavailable_option', { values: { option: String(option) } })}
          </label>
        {/each}
      </div>
    {:else}
      <label class="wd-field">
        {schema.uiHint?.type === 'TagId'
          ? $t('frameleaf_workflows.tag_identifiers')
          : schema.uiHint?.type === 'AlbumId'
            ? $t('frameleaf_workflows.album_identifiers')
            : $t('frameleaf_workflows.values_one_per_line')}
        <textarea rows={3} value={entries.join('\n')} onchange={(event) => onChange(lines(event.currentTarget.value))}
        ></textarea>
      </label>
    {/if}
    {#if schema.uiHint?.type}
      <small>
        {$t('frameleaf_workflows.use_identifiers', {
          values: { kind: schema.uiHint.type === 'TagId' ? 'tags' : 'albums' },
        })}
      </small>
    {/if}
  </fieldset>
{:else if schema.type === 'boolean'}
  <label class="wd-check">
    <input
      type="checkbox"
      checked={value === true}
      {disabled}
      onchange={(event) => onChange(event.currentTarget.checked)}
    />
    <span>
      {label}
      {#if schema.description}<small>{schema.description}</small>{/if}
    </span>
  </label>
{:else if schema.enum}
  <label class="wd-field">
    {label}{required ? ' *' : ''}
    <select {disabled} value={value ?? ''} onchange={(event) => onChange(event.currentTarget.value || undefined)}>
      {#if !required}<option value="">{$t('frameleaf_workflows.not_set')}</option>{/if}
      {#if value !== undefined && !schema.enum.includes(value)}
        <option {value}>{$t('frameleaf_workflows.current_value', { values: { value: String(value) } })}</option>
      {/if}
      {#each schema.enum as option, index (String(option))}
        <option value={option}>{schema.enumTitles?.[index] ?? String(option)}</option>
      {/each}
    </select>
    {#if schema.description}<small>{schema.description}</small>{/if}
  </label>
{:else}
  <label class="wd-field" for={id}>
    {label}{required ? ' *' : ''}
  </label>
  <input
    {id}
    {disabled}
    type={numeric ? 'number' : isCredential ? 'password' : 'text'}
    value={value ?? ''}
    min={schema.minimum}
    max={schema.maximum}
    step={schema.precision ?? (schema.type === 'integer' ? 1 : 'any')}
    autocomplete="off"
    placeholder={hasStoredSecret ? '••••••••' : undefined}
    oninput={(event) => {
      const text = event.currentTarget.value;
      onChange(text === '' ? undefined : numeric ? Number(text) : text);
    }}
  />
  {#if hasStoredSecret}
    <small>{$t('frameleaf_workflows.stored_secret')}</small>
    <Button {disabled} onclick={() => onChange('')}>{$t('frameleaf_workflows.remove_stored_secret')}</Button>
  {/if}
  {#if schema.description}<small>{schema.description}</small>{/if}
{/if}
