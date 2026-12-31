<script lang="ts">
  /**
   * FL-985: Import a family tree (.ged / GEDCOM 5.5.1) with a two-step review flow.
   * Built with Frameleaf 2.0 flat hairline sections, squircle photographic avatars,
   * and emerald accent primary actions.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import PersonAvatar from '$lib/components/frameleaf/PersonAvatar.svelte';
  import {
    applyGedcomImport,
    GedcomUploadError,
    previewGedcomImport,
    type GedcomImportApplyResult,
    type GedcomImportDecision,
    type GedcomImportIndividual,
    type GedcomImportPreview,
  } from '$lib/frameleaf/gedcom';
  import { lifespan } from '$lib/frameleaf/people';
  import { ICON_SIZE } from '$lib/frameleaf/tokens';
  import { getPeoplePicker, type PeoplePickerItemDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAccountPlusOutline,
    mdiAlertCircleOutline,
    mdiAlertOutline,
    mdiArrowRight,
    mdiCheck,
    mdiFamilyTree,
    mdiFileOutline,
  } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  interface Props {
    /** Optional initial preview (useful for tests and direct review state). */
    initialPreview?: GedcomImportPreview;
    /** Optional initial people list for the match dropdown. */
    initialPeople?: PeoplePickerItemDto[];
    onImported: (result: GedcomImportApplyResult, fileName: string) => void;
    onClosed: () => void;
  }

  let { initialPreview, initialPeople, onImported, onClosed }: Props = $props();

  let open = $state(true);
  let fileInput = $state<HTMLInputElement>();
  let dragging = $state(false);
  let uploading = $state(false);
  let applying = $state(false);

  let errorFileName = $state<string>();
  let errorDetail = $state<string>();
  let applyError = $state<string>();

  let preview = $state<GedcomImportPreview | undefined>(initialPreview);
  let libraryPeople = $state<PeoplePickerItemDto[]>(initialPeople ?? []);

  // Maps gedcomId -> selected library personId, or 'new' (create tree person), or 'skip'
  let matchChoices = $state<Record<string, string>>({});
  let skippedNewIds = $state<Set<string>>(new Set());

  const initDecisions = (data: GedcomImportPreview) => {
    const nextMatches: Record<string, string> = {};
    for (const indi of data.individuals) {
      if (indi.suggestedPersonId) {
        nextMatches[indi.gedcomId] = indi.suggestedPersonId;
      }
    }
    matchChoices = nextMatches;
    skippedNewIds = new Set();
    applyError = undefined;
  };

  if (initialPreview) {
    initDecisions(initialPreview);
  }

  onMount(async () => {
    if (initialPeople) {
      return;
    }
    try {
      const response = await getPeoplePicker({ size: 500, withHidden: false });
      libraryPeople = (response.people ?? []).filter((person) => person.name.trim().length > 0);
    } catch {
      libraryPeople = [];
    }
  });

  const libraryById = $derived(new Map(libraryPeople.map((person) => [person.id, person])));

  const proposedMatches = $derived((preview?.individuals ?? []).filter((indi) => indi.suggestedPersonId !== null));
  const unmatchedPeople = $derived((preview?.individuals ?? []).filter((indi) => indi.suggestedPersonId === null));

  const matchedCount = $derived(
    proposedMatches.filter((indi) => {
      const choice = matchChoices[indi.gedcomId];
      return choice && choice !== 'new' && choice !== 'skip';
    }).length,
  );
  const includedNewCount = $derived(unmatchedPeople.filter((indi) => !skippedNewIds.has(indi.gedcomId)).length);
  const totalConfirmed = $derived(
    matchedCount + proposedMatches.filter((indi) => matchChoices[indi.gedcomId] === 'new').length + includedNewCount,
  );

  const yearsOf = (indi: GedcomImportIndividual): string => {
    const span = lifespan(indi.birthDate ?? null, indi.deathDate ?? null);
    if (span?.born) {
      return span.years;
    }
    if (span) {
      return $t('frameleaf_family_tree_died', { values: { year: span.years } });
    }
    const born = /^\d{4}/.exec(indi.birthDate ?? '')?.[0];
    return born ? $t('frameleaf_family_tree_born', { values: { year: born } }) : '';
  };

  const handleFile = async (file: File | undefined) => {
    if (!file || uploading) {
      return;
    }
    uploading = true;
    errorFileName = undefined;
    errorDetail = undefined;
    try {
      const data = await previewGedcomImport(file);
      preview = data;
      initDecisions(data);
    } catch (error) {
      errorFileName = file.name;
      errorDetail = error instanceof GedcomUploadError ? error.message : undefined;
    } finally {
      uploading = false;
      if (fileInput) {
        fileInput.value = '';
      }
    }
  };

  const onFileChange = (event: Event) => {
    const input = event.currentTarget as HTMLInputElement;
    void handleFile(input.files?.[0]);
  };

  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    dragging = false;
    void handleFile(event.dataTransfer?.files?.[0]);
  };

  const toggleNewPerson = (gedcomId: string) => {
    const next = new Set(skippedNewIds);
    if (next.has(gedcomId)) {
      next.delete(gedcomId);
    } else {
      next.add(gedcomId);
    }
    skippedNewIds = next;
  };

  const selectAllNew = () => {
    skippedNewIds = new Set();
  };

  const selectNoneNew = () => {
    skippedNewIds = new Set(unmatchedPeople.map((indi) => indi.gedcomId));
  };

  const submitImport = async () => {
    if (!preview || applying || totalConfirmed === 0) {
      return;
    }
    applying = true;
    applyError = undefined;
    try {
      const decisions: GedcomImportDecision[] = [];
      for (const indi of proposedMatches) {
        const choice = matchChoices[indi.gedcomId];
        if (!choice || choice === 'skip') {
          decisions.push({ gedcomId: indi.gedcomId, action: 'skip' });
        } else if (choice === 'new') {
          decisions.push({ gedcomId: indi.gedcomId, action: 'create' });
        } else {
          decisions.push({ gedcomId: indi.gedcomId, action: 'match', personId: choice });
        }
      }
      for (const indi of unmatchedPeople) {
        decisions.push({
          gedcomId: indi.gedcomId,
          action: skippedNewIds.has(indi.gedcomId) ? 'skip' : 'create',
        });
      }
      const result = await applyGedcomImport(preview.importId, decisions);
      const fileName = preview.fileName;
      open = false;
      onImported(result, fileName);
    } catch (error) {
      applyError = error instanceof Error ? error.message : $t('frameleaf_gedcom_apply_failed');
    } finally {
      applying = false;
    }
  };
</script>

<input
  bind:this={fileInput}
  type="file"
  accept=".ged,.gedcom,text/plain"
  class="ged-hidden-input"
  onchange={onFileChange}
/>

<Dialog
  title={preview ? $t('frameleaf_gedcom_review_title') : $t('frameleaf_gedcom_import_title')}
  closeLabel={$t('close')}
  size={preview ? 'wide' : 'default'}
  bind:open
  stay={uploading || applying}
  {onClosed}
>
  {#if !preview}
    <div class="ged-choose">
      {#if errorFileName}
        <div class="ged-alert" role="alert">
          <Icon icon={mdiAlertCircleOutline} size={ICON_SIZE.lg} aria-hidden="true" />
          <div class="ged-alert-body">
            <strong>{$t('frameleaf_gedcom_unreadable_title', { values: { file: errorFileName } })}</strong>
            <span>{$t('frameleaf_gedcom_unreadable_body')}</span>
            {#if errorDetail}
              <small class="ged-alert-detail">{errorDetail}</small>
            {/if}
          </div>
        </div>
      {/if}

      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        class="ged-drop"
        class:dragging
        ondragover={(event) => {
          event.preventDefault();
          dragging = true;
        }}
        ondragleave={() => (dragging = false)}
        ondrop={onDrop}
        onclick={() => fileInput?.click()}
        onkeydown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            fileInput?.click();
          }
        }}
        role="button"
        tabindex="0"
        aria-label={$t('frameleaf_gedcom_choose_heading')}
      >
        <span class="ged-drop-icon" aria-hidden="true">
          <Icon icon={mdiFamilyTree} size="28" />
        </span>
        <strong>{$t('frameleaf_gedcom_choose_heading')}</strong>
        <span>{$t('frameleaf_gedcom_choose_description')}</span>
      </div>

      <p class="ged-hint">{$t('frameleaf_gedcom_choose_hint')}</p>
    </div>
  {:else}
    <div class="ged-review">
      {#if applyError}
        <div class="ged-alert" role="alert">
          <Icon icon={mdiAlertCircleOutline} size={ICON_SIZE.lg} aria-hidden="true" />
          <div class="ged-alert-body">
            <strong>{$t('frameleaf_gedcom_apply_failed')}</strong>
            <span>{applyError}</span>
          </div>
        </div>
      {/if}

      {#if proposedMatches.length > 0}
        <section class="ged-section" aria-label={$t('frameleaf_gedcom_matched_heading')}>
          <header class="ged-section-head">
            <h3>{$t('frameleaf_gedcom_matched_heading')}</h3>
            <p>{$t('frameleaf_gedcom_matched_subtitle', { values: { count: matchedCount } })}</p>
          </header>
          <ul class="ged-match-list" role="list">
            {#each proposedMatches as row (row.gedcomId)}
              {@const selected = matchChoices[row.gedcomId] ?? 'new'}
              {@const target = selected !== 'new' && selected !== 'skip' ? libraryById.get(selected) : undefined}
              {@const years = yearsOf(row)}
              {@const needsCheck = row.matchConfidence === 'low' && selected === row.suggestedPersonId}
              <li class="ged-match-row">
                <span class="ged-person-meta">
                  <strong>{row.name || $t('unnamed_person')}</strong>
                  {#if years}<small>{years}</small>{/if}
                </span>

                <span class="ged-arrow" aria-hidden="true">
                  <Icon icon={mdiArrowRight} size="18" />
                </span>

                <span class="ged-target">
                  {#if target}
                    <PersonAvatar
                      person={{ id: target.id, name: target.name, updatedAt: target.updatedAt }}
                      size={36}
                    />
                  {:else if selected === row.suggestedPersonId && row.suggestedPersonId && row.suggestedPersonHasThumbnail}
                    <PersonAvatar
                      person={{
                        id: row.suggestedPersonId,
                        name: row.suggestedPersonName ?? '',
                        updatedAt: row.suggestedPersonUpdatedAt ?? undefined,
                      }}
                      size={36}
                    />
                  {:else}
                    <span class="ged-blank fl-squircle" aria-hidden="true">
                      <Icon icon={mdiAccountPlusOutline} size="18" />
                    </span>
                  {/if}

                  <select
                    class="ged-select"
                    aria-label={$t('frameleaf_gedcom_match_for', {
                      values: { name: row.name || $t('unnamed_person') },
                    })}
                    value={selected}
                    onchange={(event) => {
                      const value = (event.currentTarget as HTMLSelectElement).value;
                      matchChoices = { ...matchChoices, [row.gedcomId]: value };
                    }}
                  >
                    {#if row.suggestedPersonId && !libraryById.has(row.suggestedPersonId)}
                      <option value={row.suggestedPersonId}>{row.suggestedPersonName || $t('unnamed_person')}</option>
                    {/if}
                    {#each libraryPeople as candidate (candidate.id)}
                      <option value={candidate.id}>{candidate.name}</option>
                    {/each}
                    <option value="new">{$t('frameleaf_gedcom_add_as_new')}</option>
                    <option value="skip">{$t('frameleaf_gedcom_skip_person')}</option>
                  </select>
                </span>

                {#if needsCheck}
                  <span class="ged-status ged-status-warn">
                    <Icon icon={mdiAlertOutline} size="16" aria-hidden="true" />
                    {$t('frameleaf_gedcom_check_match')}
                  </span>
                {:else if selected === 'skip'}
                  <span class="ged-status">
                    {$t('frameleaf_gedcom_skipped')}
                  </span>
                {:else}
                  <span class="ged-status ged-status-ok">
                    <Icon icon={mdiCheck} size="16" aria-hidden="true" />
                    {selected === 'new' ? $t('frameleaf_gedcom_new_person') : $t('frameleaf_gedcom_same_name')}
                  </span>
                {/if}
              </li>
            {/each}
          </ul>
        </section>
      {/if}

      {#if unmatchedPeople.length > 0}
        <section class="ged-section" aria-label={$t('frameleaf_gedcom_new_heading')}>
          <header class="ged-section-head ged-section-head-row">
            <div>
              <h3>{$t('frameleaf_gedcom_new_heading')}</h3>
              <p>
                {$t('frameleaf_gedcom_new_subtitle', {
                  values: { included: includedNewCount, total: unmatchedPeople.length },
                })}
              </p>
            </div>
            {#if unmatchedPeople.length > 6}
              <div class="ged-bulk-actions">
                <Button variant="quiet" onclick={selectAllNew}>{$t('select_all')}</Button>
                <Button variant="quiet" onclick={selectNoneNew}>{$t('frameleaf_gedcom_select_none')}</Button>
              </div>
            {/if}
          </header>

          <ul class="ged-new-grid" role="list">
            {#each unmatchedPeople as person (person.gedcomId)}
              {@const years = yearsOf(person)}
              <li class="ged-new-item">
                <label class="ged-new-label">
                  <input
                    type="checkbox"
                    checked={!skippedNewIds.has(person.gedcomId)}
                    onchange={() => toggleNewPerson(person.gedcomId)}
                  />
                  <span class="ged-person-meta">
                    <strong>{person.name || $t('unnamed_person')}</strong>
                    <small>
                      {#if years}{years}{/if}
                      {#if person.existingTreePersonId}
                        {#if years}
                          ·
                        {/if}{$t('frameleaf_gedcom_already_in_tree')}
                      {/if}
                    </small>
                  </span>
                </label>
              </li>
            {/each}
          </ul>
        </section>
      {/if}
    </div>
  {/if}

  {#snippet actions()}
    {#if !preview}
      <Button disabled={uploading} onclick={() => (open = false)}>{$t('cancel')}</Button>
      <Button variant="primary" disabled={uploading} onclick={() => fileInput?.click()}>
        <Icon icon={mdiFileOutline} size={ICON_SIZE.md} aria-hidden="true" />
        {#if uploading}
          {$t('frameleaf_gedcom_reading')}
        {:else if errorFileName}
          {$t('frameleaf_gedcom_choose_another')}
        {:else}
          {$t('frameleaf_gedcom_choose_file')}
        {/if}
      </Button>
    {:else}
      <span class="ged-file-summary">
        <Icon icon={mdiFileOutline} size={ICON_SIZE.sm} aria-hidden="true" />
        {$t('frameleaf_gedcom_file_summary', {
          values: {
            file: preview.fileName,
            people: preview.peopleCount,
            relationships: preview.relationshipCount,
          },
        })}
      </span>
      <Button disabled={applying} onclick={() => (open = false)}>{$t('cancel')}</Button>
      <Button variant="primary" disabled={applying || totalConfirmed === 0} onclick={submitImport}>
        {applying ? $t('frameleaf_gedcom_importing') : $t('frameleaf_gedcom_import_confirm')}
      </Button>
    {/if}
  {/snippet}
</Dialog>

<style>
  .ged-hidden-input {
    display: none;
  }

  .ged-choose {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-4);
  }

  .ged-alert {
    display: flex;
    align-items: flex-start;
    gap: var(--fl-space-3);
    padding: var(--fl-space-3) 0;
    border-top: 1px solid color-mix(in srgb, var(--fl-danger) 40%, var(--fl-border));
    border-bottom: 1px solid color-mix(in srgb, var(--fl-danger) 40%, var(--fl-border));
    color: var(--fl-danger);
  }
  .ged-alert-body {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    color: var(--fl-text);
    font-size: var(--fl-font-callout);
  }
  .ged-alert-body strong {
    font-weight: 600;
  }
  .ged-alert-body span {
    color: var(--fl-muted);
  }
  .ged-alert-detail {
    color: var(--fl-danger);
    font-size: var(--fl-font-small);
    font-variant-numeric: tabular-nums;
  }

  .ged-drop {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--fl-space-2);
    padding: var(--fl-space-8) var(--fl-space-6);
    text-align: center;
    color: var(--fl-muted);
    background: color-mix(in srgb, var(--fl-raised) 55%, transparent);
    border: 1px dashed var(--fl-border-strong);
    border-radius: var(--fl-radius-card);
    cursor: pointer;
    transition:
      border-color var(--fl-motion-fast) var(--fl-ease),
      background-color var(--fl-motion-fast) var(--fl-ease);
  }
  .ged-drop:hover,
  .ged-drop.dragging {
    border-color: var(--fl-accent);
    background: color-mix(in srgb, var(--fl-accent) 8%, transparent);
  }
  .ged-drop:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .ged-drop-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 48px;
    height: 48px;
    border-radius: var(--fl-radius-control);
    color: var(--fl-accent);
    background: color-mix(in srgb, var(--fl-accent) 14%, transparent);
  }
  .ged-drop strong {
    color: var(--fl-text);
    font-weight: 600;
  }

  .ged-hint {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }

  /* Review step: flat hairline-divided sections, NO boxes-in-boxes */
  .ged-review {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-6);
  }

  .ged-section {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-3);
  }

  .ged-section-head {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .ged-section-head-row {
    flex-direction: row;
    flex-wrap: wrap;
    align-items: flex-end;
    justify-content: space-between;
    gap: var(--fl-space-3);
  }
  .ged-section-head h3 {
    margin: 0;
    color: var(--fl-text);
    font-size: var(--fl-font-size);
    font-weight: 600;
  }
  .ged-section-head p {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }

  .ged-bulk-actions {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-1);
  }

  .ged-match-list,
  .ged-new-grid {
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .ged-match-list {
    border-top: 1px solid var(--fl-border);
  }

  .ged-match-row {
    display: grid;
    grid-template-columns: minmax(0, 1.1fr) auto minmax(0, 1.15fr) minmax(0, 0.9fr);
    align-items: center;
    gap: var(--fl-space-4);
    min-height: 58px;
    padding: var(--fl-space-2) 0;
    border-bottom: 1px solid var(--fl-border);
  }

  .ged-person-meta {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .ged-person-meta strong {
    color: var(--fl-text);
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ged-person-meta small {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }

  .ged-arrow {
    color: var(--fl-subtle);
    display: inline-flex;
  }

  .ged-target {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    min-width: 0;
  }

  .ged-blank {
    display: grid;
    place-items: center;
    width: 36px;
    height: 36px;
    flex-shrink: 0;
    color: var(--fl-muted);
    background: var(--fl-raised);
  }

  .ged-select {
    flex: 1;
    min-width: 0;
    min-height: 36px;
    padding: 6px 10px;
    color: var(--fl-text);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    font: inherit;
    font-size: var(--fl-font-callout);
  }
  .ged-select:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }

  .ged-status {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .ged-status-ok {
    color: var(--fl-accent);
  }
  .ged-status-warn {
    color: var(--fl-warning, #f59e0b);
  }

  .ged-new-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 0 var(--fl-space-5);
    border-top: 1px solid var(--fl-border);
  }

  .ged-new-item {
    border-bottom: 1px solid var(--fl-border);
  }

  .ged-new-label {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    min-height: 52px;
    padding: var(--fl-space-2) 0;
    cursor: pointer;
  }
  .ged-new-label input[type='checkbox'] {
    width: 18px;
    height: 18px;
    margin: 0;
    flex-shrink: 0;
    accent-color: var(--fl-accent);
    cursor: pointer;
  }

  .ged-file-summary {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    margin-inline-end: auto;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }

  @media (max-width: 780px) {
    .ged-match-row {
      grid-template-columns: minmax(0, 1fr);
      gap: var(--fl-space-2);
      padding: var(--fl-space-3) 0;
    }
    .ged-arrow {
      display: none;
    }
    .ged-new-grid {
      grid-template-columns: minmax(0, 1fr);
    }
    .ged-file-summary {
      width: 100%;
      margin-bottom: var(--fl-space-2);
    }
  }
</style>
