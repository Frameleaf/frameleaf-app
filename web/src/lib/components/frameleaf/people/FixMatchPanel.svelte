<script lang="ts">
  import { formatLuxon } from '$lib/frameleaf/date-format';
  import EmptyRow from '$lib/components/frameleaf/EmptyRow.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import ListSkeleton from '$lib/components/frameleaf/ListSkeleton.svelte';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import IconButton from '$lib/components/frameleaf/IconButton.svelte';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import FaceCrop from '$lib/components/frameleaf/people/FaceCrop.svelte';
  import PersonNameField from '$lib/components/frameleaf/people/PersonNameField.svelte';
  import PersonPicker from '$lib/components/frameleaf/people/PersonPicker.svelte';
  import { isUnnamedPerson, normalizedFaceBox } from '$lib/frameleaf/people';
  import { getAssetMediaUrl } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';
  import {
    AssetMediaSize,
    AssetVisibility,
    correctFace,
    createPerson,
    deleteFace,
    getPeoplePicker,
    getFaces,
    isHttpError,
    PeopleSort,
    searchAssets,
    SourceType,
    type AssetFaceResponseDto,
    type AssetResponseDto,
    type PersonResponseDto,
  } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import {
    mdiAccountArrowRightOutline,
    mdiAccountEditOutline,
    mdiAccountOffOutline,
    mdiAccountOutline,
    mdiAccountPlusOutline,
    mdiAccountSearchOutline,
    mdiClose,
  } from '@mdi/js';
  import { DateTime } from 'luxon';
  import { onDestroy, onMount, type Snippet } from 'svelte';
  import { t } from 'svelte-i18n';
  import { SvelteMap, SvelteSet } from 'svelte/reactivity';

  /**
   * "Fix incorrect match" (FL-37/FL-57, PD-3), ported from `FixMatchPanel` in
   * design/frameleaf/template/src/PersonDetail.jsx:43-212. Every face grouped under the person
   * is listed with "Not this person" → "This is {name}" (the six people with the most photos),
   * "Someone else…" (any person, searchable), "Someone new…" or "Not a face of anyone". It
   * replaces the legacy `UnmergeFaceSelector`, which opened over an empty selection.
   *
   * FL-57 cleanup: faces can also be selected and split off together — into an existing person
   * (the searchable `PersonPicker` over all people), into someone new, or as "not a face of
   * anyone". The prototype has no multi-select here; the check boxes and the bar that appears
   * with a selection follow its selection pattern (`SelectionBar.jsx`: a count, then the actions,
   * then clear), inside the panel's footer.
   *
   * Faces are read a page of the person's timeline photos at a time (metadata search filtered
   * to the person, Locked photos left out) and `getFaces` for each photo. Every action is
   * revision-checked (FL-38): a move is `correctFace` (`PATCH /faces/:id` at the face's
   * `revision`, from this person), someone new is `createPerson` then that move, and "not a face
   * of anyone" is `deleteFace` without `force` (a recoverable soft delete) at the revision; the
   * server records each one in the person's correction history (FL-57).
   */
  interface Props {
    person: PersonResponseDto;
    onOpenAsset?: (assetId: string) => void;
    /** Called once when the panel closes, when at least one face moved, with the people faces moved to. */
    onChanged?: (personIds: string[]) => void;
    close: () => void;
    /** FL-1813: the panel's heading when it is one tab of "Fix recognition". */
    title?: string;
    /** FL-1813: the tabs under the heading, and what sits beside Done. */
    tabs?: Snippet;
    footerLink?: Snippet;
  }

  let { person, onOpenAsset, onChanged, close, title, tabs, footerLink }: Props = $props();

  const PAGE_SIZE = 25;
  // at most this many photos' faces are read at once, as in FeaturedPhotoDialog
  const FACE_READS = 6;

  type Row = { asset: AssetResponseDto; face: AssetFaceResponseDto };
  let rows: Row[] = $state([]);
  /** How many people "Not this person" offers before "Someone else…". */
  const OTHERS_SHOWN = 6;
  /** At most this many pages of 200 are read to find them. */
  const OTHERS_PAGES = 5;
  /** Who faces can be moved to: a picker row or a full person. */
  type Chosen = { id: string; name: string; assetCount?: number };
  let others: Chosen[] = $state([]);
  let hasMore = $state(false);
  // FL-1810: true from the start, so the empty row never shows before the first read
  let loading = $state(true);
  // the last read failed; with nothing listed yet the panel offers a retry instead of the empty note
  let loadFailed = $state(false);
  let loadError = $state('');
  const resolved = new SvelteMap<string, string>();
  const selected = new SvelteSet<string>();
  let naming: string | null = $state(null);
  // the faces the searchable picker or the new-name field is choosing a person for
  let picking: Row[] | null = $state(null);
  let namingSelection = $state(false);
  /** The faces the open naming form will move: the ticked ones when it opened, or the picker's (FL-1814). */
  let namingTargets: Row[] = $state([]);
  let busy = $state(false);
  let message = $state('');
  let heading: HTMLHeadingElement | undefined = $state();
  let changed = false;
  let previous: Element | null = null;

  const name = $derived(isUnnamedPerson(person) ? $t('unnamed_person') : person.name);
  const open = $derived(rows.filter(({ face }) => !resolved.has(face.id)).length);
  const selectedRows = $derived(rows.filter(({ face }) => selected.has(face.id) && !resolved.has(face.id)));

  // Photos already listed (or skipped as Locked), so a later page never repeats one.
  const seen = new Set<string>();

  /**
   * Each photo's faces, in order, reading at most FACE_READS at a time. After a failed read no
   * worker starts another, and every read in flight settles before the failure is thrown, so a
   * retry never overlaps the reads of the attempt that failed.
   */
  const readFaces = async (photos: AssetResponseDto[]) => {
    const faces: AssetFaceResponseDto[][] = Array.from({ length: photos.length });
    let next = 0;
    let failure: { error: unknown } | undefined;
    const worker = async () => {
      for (let index = next++; index < photos.length && !failure; index = next++) {
        try {
          faces[index] = await getFaces({ id: photos[index].id });
        } catch (error) {
          failure ??= { error };
        }
      }
    };
    await Promise.all(Array.from({ length: FACE_READS }, worker));
    if (failure) {
      throw failure.error;
    }
    return faces;
  };

  /**
   * Reads the next photos of this person. Moving a face away can drop a photo out of the
   * person's results and shift every later page, so paging by number alone would skip photos.
   * Each "Show more" instead starts at a page that cannot be past the first unseen photo (the
   * number of photos seen, less one per face resolved here, which is the most that can have
   * left the results) and skips any photo it has already listed.
   */
  const loadPage = async () => {
    loading = true;
    loadFailed = false;
    try {
      let page = Math.floor(Math.max(0, seen.size - resolved.size) / PAGE_SIZE) + 1;
      const photos: AssetResponseDto[] = [];
      // Marked seen only once their faces load, so a failed read lists them again on the next try.
      const pageSeen = new Set<string>();
      let more = true;
      while (photos.length < PAGE_SIZE && more) {
        const { assets } = await searchAssets({
          metadataSearchDto: { personIds: [person.id], visibility: AssetVisibility.Timeline, size: PAGE_SIZE, page },
        });
        for (const asset of assets.items) {
          if (seen.has(asset.id) || pageSeen.has(asset.id)) {
            continue;
          }
          pageSeen.add(asset.id);
          if (asset.visibility !== AssetVisibility.Locked) {
            photos.push(asset);
          }
        }
        more = !!assets.nextPage;
        page++;
      }
      const faces = await readFaces(photos);
      for (const id of pageSeen) {
        seen.add(id);
      }
      const next = photos.flatMap((asset, index) =>
        faces[index].filter((face) => face.person?.id === person.id).map((face) => ({ asset, face })),
      );
      rows = [...rows, ...next];
      hasMore = more;
    } catch (error) {
      loadFailed = true;
      // FL-1810: the panel says so in place with Try again; handleError still logs and handles sign-in
      loadError =
        handleError(error, $t('errors.cant_get_faces'), { notify: rows.length > 0 }) ?? $t('errors.cant_get_faces');
    } finally {
      loading = false;
    }
  };

  const loadOthers = async () => {
    try {
      // FL-1803: the six named people with the most photos, whoever they are: the list comes sorted by
      // photo count and is read until it has given six, not cut from whatever the first page held.
      const found: Chosen[] = [];
      const known = new Set<string>([person.id]);
      // ponytail: stops after OTHERS_PAGES pages, so a library whose biggest groups are unnamed costs at most
      // that many reads; a server "named only" filter would make the bound unnecessary
      for (let page = 1; found.length < OTHERS_SHOWN && page <= OTHERS_PAGES; page++) {
        // FL-1814: the picker list, with stored counts, rather than full people rows
        const result = await getPeoplePicker({ withHidden: false, sort: PeopleSort.Count, page, size: 200 });
        const added = result.people.filter(({ id }) => !known.has(id));
        for (const candidate of added) {
          known.add(candidate.id);
          if (!isUnnamedPerson(candidate)) {
            found.push(candidate);
          }
        }
        // A page that adds nobody new means the list shifted under us; stop rather than loop.
        if (!result.hasNextPage || added.length === 0) {
          break;
        }
      }
      others = found.sort((a, b) => (b.assetCount ?? 0) - (a.assetCount ?? 0)).slice(0, OTHERS_SHOWN);
    } catch {
      others = [];
    }
  };

  const onKeydown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open]')) {
      return;
    }

    event.preventDefault();
    finish();
  };

  onMount(() => {
    previous = document.activeElement;
    heading?.focus();
    document.addEventListener('keydown', onKeydown);
    void loadPage();
    void loadOthers();
  });

  onDestroy(() => {
    document.removeEventListener('keydown', onKeydown);
    if (previous instanceof HTMLElement && previous.isConnected) {
      previous.focus();
    }
  });

  // the people faces were moved to, announced once when the panel closes
  const movedTo = new Set<string>();

  const finish = () => {
    if (changed) {
      onChanged?.([...movedTo]);
    }
    close();
  };

  /**
   * FL-38: every change is revision-checked, so it never overwrites a change made elsewhere
   * meanwhile. On 409 the photo's faces are read again: a face still grouped under this person
   * stays in the list with its new revision to try again, any other is marked changed elsewhere.
   */
  const handleFailure = async (row: Row, error: unknown) => {
    if (!isHttpError(error) || error.status !== 409) {
      handleError(error, $t('frameleaf_people_fix_error'));
      return;
    }
    toastManager.warning($t('frameleaf_faces_conflict'));
    try {
      const current = (await getFaces({ id: row.asset.id })).find(({ id }) => id === row.face.id);
      if (current && current.person?.id === person.id && !current.hiddenAt) {
        rows = rows.map((entry) => (entry.face.id === current.id ? { ...entry, face: current } : entry));
      } else {
        changed = true;
        resolved.set(row.face.id, $t('frameleaf_people_fix_changed_elsewhere'));
        selected.delete(row.face.id);
      }
    } catch (reloadError) {
      handleError(reloadError, $t('errors.cant_get_faces'));
    }
  };

  /** A revision-checked move of one face from this person to `targetId` (FL-38 `PATCH /faces/:id`). */
  const moveFace = async (row: Row, targetId: string) => {
    await correctFace({
      id: row.face.id,
      assetFaceCorrectionDto: { expectedRevision: row.face.revision, expectedPersonId: person.id, personId: targetId },
    });
    movedTo.add(targetId);
  };

  /**
   * Recoverable, as the old side panel: a soft delete (`force: false`) takes the face off this
   * person without destroying the detection. A permanent removal stays behind the confirmation in
   * the viewer's face menu (`PersonFaceActions`).
   */
  const removeFace = (row: Row) =>
    deleteFace({ id: row.face.id, assetFaceDeleteDto: { force: false, expectedRevision: row.face.revision } });

  const act = async (row: Row, action: () => Promise<unknown>, note: string) => {
    try {
      await action();
      changed = true;
      resolved.set(row.face.id, note);
      selected.delete(row.face.id);
      naming = null;
      message = note;
    } catch (error) {
      await handleFailure(row, error);
    }
  };

  /** Runs one action per face, one at a time; a face that fails stays selected to try again. */
  const actOnAll = async (
    targets: Row[],
    action: (row: Row) => Promise<unknown>,
    note: string,
    summary: (count: number) => string,
  ) => {
    busy = true;
    let done = 0;
    try {
      for (const row of targets) {
        // a face fixed through its own row while the picker or the naming form was open is left alone
        if (resolved.has(row.face.id)) {
          continue;
        }
        try {
          await action(row);
          changed = true;
          done++;
          resolved.set(row.face.id, note);
          selected.delete(row.face.id);
        } catch (error) {
          await handleFailure(row, error);
        }
      }
    } finally {
      busy = false;
      picking = null;
      namingSelection = false;
      namingTargets = [];
      naming = null;
      if (done > 0) {
        message = summary(done);
      }
    }
  };

  const reassign = (row: Row, target: Chosen) =>
    act(row, () => moveFace(row, target.id), $t('frameleaf_people_fix_moved', { values: { name: target.name } }));

  const moveAll = (targets: Row[], target: Chosen) =>
    actOnAll(
      targets,
      (row) => moveFace(row, target.id),
      $t('frameleaf_people_fix_moved', { values: { name: nameOf(target) } }),
      (count) => $t('frameleaf_people_fix_moved_count', { values: { count, name: nameOf(target) } }),
    );

  const createAndAssign = (row: Row, newName: string) => {
    if (!newName) {
      naming = null;
      return;
    }
    return act(
      row,
      async () => {
        const created = await createPerson({ personCreateDto: { name: newName } });
        await moveFace(row, created.id);
      },
      $t('frameleaf_people_fix_moved', { values: { name: newName } }),
    );
  };

  /** Makes someone new for exactly these faces: what the picker or the naming form opened for (FL-1814). */
  const createForSelection = async (newName: string, targets: Row[]) => {
    if (!newName || targets.length === 0) {
      namingSelection = false;
      return;
    }
    let created: PersonResponseDto;
    try {
      created = await createPerson({ personCreateDto: { name: newName } });
    } catch (error) {
      handleError(error, $t('frameleaf_people_fix_error'));
      return;
    }
    await moveAll(targets, created);
  };

  const remove = (row: Row) => act(row, () => removeFace(row), $t('frameleaf_people_fix_removed'));

  const removeAll = (targets: Row[]) =>
    actOnAll(
      targets,
      (row) => removeFace(row),
      $t('frameleaf_people_fix_removed'),
      (count) => $t('frameleaf_people_fix_removed_count', { values: { count } }),
    );

  /** "Someone new…" from the picker: with a name typed it is made at once, otherwise the name is asked for. */
  const pickNew = (name: string) => {
    const targets = picking ?? [];
    picking = null;
    if (targets.length === 1) {
      if (name) {
        void createAndAssign(targets[0], name);
      } else {
        naming = targets[0].face.id;
      }
    } else if (name) {
      void createForSelection(name, targets);
    } else {
      namingTargets = targets;
      namingSelection = true;
    }
  };

  const pickPerson = async (target: Chosen) => {
    const targets = picking ?? [];
    if (targets.length === 1) {
      await reassign(targets[0], target);
      picking = null;
      return;
    }
    await moveAll(targets, target);
  };

  const toggle = (row: Row) => {
    if (selected.has(row.face.id)) {
      selected.delete(row.face.id);
    } else {
      selected.add(row.face.id);
    }
  };

  const nameOf = (candidate: { name: string }) => (isUnnamedPerson(candidate) ? $t('unnamed_person') : candidate.name);

  const shortDate = (asset: AssetResponseDto) =>
    formatLuxon(DateTime.fromISO(asset.localDateTime, { zone: 'utc' }), DateTime.DATE_MED);
</script>

<div class="pd-fix" role="dialog" aria-labelledby="pd-fix-title" aria-modal="false">
  <header class="pd-fix-header">
    <div>
      <h2 id="pd-fix-title" bind:this={heading} tabindex="-1">{title ?? $t('fix_incorrect_match')}</h2>
      <p>{$t('frameleaf_people_fix_description', { values: { name } })}</p>
    </div>
    <IconButton label={$t('frameleaf_people_fix_close')} onclick={finish}>
      <Icon icon={mdiClose} size="18" aria-hidden="true" />
    </IconButton>
  </header>
  {@render tabs?.()}
  <ul class="pd-fix-list" class:is-empty={rows.length === 0}>
    {#each rows as row (row.face.id)}
      {@const done = resolved.get(row.face.id)}
      <li class="pd-fix-row" class:is-done={!!done} class:is-selected={selected.has(row.face.id)}>
        <label class="fl-check-target">
          <input
            type="checkbox"
            class="pd-fix-check"
            aria-label={$t('frameleaf_people_fix_select_face', { values: { name: row.asset.originalFileName } })}
            checked={selected.has(row.face.id)}
            disabled={!!done || busy}
            onchange={() => toggle(row)}
          />
        </label>
        <button
          type="button"
          class="pd-fix-thumb"
          aria-label={$t('frameleaf_people_open_person', { values: { name: row.asset.originalFileName } })}
          onclick={() => onOpenAsset?.(row.asset.id)}
        >
          <FaceCrop
            src={getAssetMediaUrl({ id: row.asset.id, size: AssetMediaSize.Preview })}
            box={normalizedFaceBox(row.face)}
            size={56}
          />
        </button>
        <div class="pd-fix-copy">
          <strong>{row.asset.originalFileName}</strong>
          <span>
            {shortDate(row.asset)} · {row.face.sourceType === SourceType.Manual
              ? $t('frameleaf_people_fix_tagged')
              : $t('frameleaf_people_fix_recognized')}
          </span>
          {#if done}
            <em>{done}</em>
          {/if}
        </div>
        {#if !done && naming !== row.face.id}
          <div class="pd-fix-menu">
            <Menu
              label={$t('frameleaf_people_fix_not_this_person_in', { values: { name: row.asset.originalFileName } })}
              align="end"
            >
              {#snippet trigger()}
                <Icon icon={mdiAccountEditOutline} size="16" aria-hidden="true" />
                <span>{$t('frameleaf_people_fix_not_this_person')}</span>
              {/snippet}
              {#each others as candidate (candidate.id)}
                <MenuItem onSelect={() => void reassign(row, candidate)}>
                  <Icon icon={mdiAccountOutline} size="16" aria-hidden="true" />
                  <span>{$t('frameleaf_people_fix_this_is', { values: { name: candidate.name } })}</span>
                </MenuItem>
              {/each}
              <MenuItem onSelect={() => (picking = [row])}>
                <Icon icon={mdiAccountSearchOutline} size="16" aria-hidden="true" />
                <span>{$t('frameleaf_people_fix_someone_else')}</span>
              </MenuItem>
              <hr />
              <MenuItem onSelect={() => (naming = row.face.id)}>
                <Icon icon={mdiAccountPlusOutline} size="16" aria-hidden="true" />
                <span>{$t('frameleaf_people_fix_someone_new')}</span>
              </MenuItem>
              <MenuItem onSelect={() => void remove(row)}>
                <span class="danger">
                  <Icon icon={mdiAccountOffOutline} size="16" aria-hidden="true" />
                  <span>{$t('frameleaf_people_fix_not_a_face')}</span>
                </span>
              </MenuItem>
            </Menu>
          </div>
        {/if}
        {#if naming === row.face.id}
          <div class="pd-fix-naming">
            <PersonNameField
              person={{ id: `new-${row.face.id}`, name: '' }}
              placeholder={$t('frameleaf_people_fix_new_name')}
              label={$t('frameleaf_people_fix_new_name_label')}
              onCommit={(newName) => void createAndAssign(row, newName)}
              onCancel={() => (naming = null)}
            />
          </div>
        {/if}
      </li>
    {/each}
  </ul>
  {#if loading}
    <div class="note"><ListSkeleton rows={3} /></div>
  {:else if rows.length === 0 && loadFailed}
    <div class="note">
      <InlineError compact message={loadError} onRetry={() => loadPage()} />
    </div>
  {:else if rows.length === 0}
    <div class="note"><EmptyRow title={$t('frameleaf_people_fix_empty')} /></div>
  {:else if hasMore}
    <div class="more">
      <Button onclick={() => void loadPage()}>{$t('frameleaf_people_show_more')}</Button>
    </div>
  {/if}
  {#if picking}
    <div class="pd-fix-picker">
      <PersonPicker
        excludeId={person.id}
        label={$t('frameleaf_people_fix_move_faces_to', { values: { count: picking.length } })}
        onPick={(target) => void pickPerson(target)}
        onNew={(name) => pickNew(name)}
        onCancel={() => (picking = null)}
      />
    </div>
  {:else if namingSelection}
    <div class="pd-fix-picker">
      <PersonNameField
        person={{ id: 'new-selection', name: '' }}
        placeholder={$t('frameleaf_people_fix_new_name')}
        label={$t('frameleaf_people_fix_new_name_label')}
        onCommit={(newName) => void createForSelection(newName, namingTargets)}
        onCancel={() => {
          namingSelection = false;
          namingTargets = [];
        }}
      />
    </div>
  {/if}
  {#if selectedRows.length > 0 && !picking && !namingSelection}
    <div class="pd-fix-selection" role="toolbar" aria-label={$t('frameleaf_people_fix_selection')}>
      <strong>{$t('frameleaf_people_fix_selected', { values: { count: selectedRows.length } })}</strong>
      <Button disabled={busy} onclick={() => (picking = selectedRows)}>
        <Icon icon={mdiAccountArrowRightOutline} size="16" aria-hidden="true" />
        {$t('frameleaf_people_fix_move_to')}
      </Button>
      <Button
        disabled={busy}
        onclick={() => {
          namingTargets = selectedRows;
          namingSelection = true;
        }}
      >
        <Icon icon={mdiAccountPlusOutline} size="16" aria-hidden="true" />
        {$t('frameleaf_people_fix_someone_new')}
      </Button>
      <Button variant="danger" disabled={busy} onclick={() => void removeAll(selectedRows)}>
        <Icon icon={mdiAccountOffOutline} size="16" aria-hidden="true" />
        {$t('frameleaf_people_fix_not_a_face')}
      </Button>
      <Button variant="quiet" disabled={busy} onclick={() => selected.clear()}>
        {$t('frameleaf_people_fix_clear_selection')}
      </Button>
    </div>
  {/if}
  <footer class="pd-fix-footer">
    <span role="status" aria-live="polite">
      {message ||
        (open > 0
          ? $t('frameleaf_people_fix_to_review', { values: { count: open } })
          : loading || loadFailed
            ? ''
            : $t('frameleaf_people_fix_done'))}
    </span>
    {@render footerLink?.()}
    <Button variant="primary" onclick={finish}>{$t('done')}</Button>
  </footer>
</div>

<style>
  /* template/src/people.css "fix-match side panel". */
  .pd-fix {
    position: fixed;
    top: 0;
    right: 0;
    bottom: 0;
    z-index: 40;
    display: flex;
    flex-direction: column;
    width: min(420px, 100vw);
    color: var(--fl-text);
    background: var(--fl-panel);
    border-left: 1px solid var(--fl-border); /* rtl: physical, the panel stays on the right edge */
    box-shadow: var(--fl-shadow-2);
    animation: pd-fix-in var(--fl-motion-slow) var(--fl-ease);
  }
  @keyframes pd-fix-in {
    from {
      transform: translateX(24px);
      opacity: 0;
    }
    to {
      transform: none;
      opacity: 1;
    }
  }
  .pd-fix-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--fl-space-3);
    padding: var(--fl-space-5) var(--fl-space-5) var(--fl-space-4);
    border-bottom: 1px solid var(--fl-border);
  }
  .pd-fix-header h2 {
    margin: 0 0 var(--fl-space-1);
    font-size: 17px;
    font-weight: 600;
  }
  /* The heading takes focus from script when the panel opens (tabindex -1); it is never a tab stop. */
  .pd-fix-header h2:focus {
    outline: none;
  }
  .pd-fix-header p {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  /* With nothing listed the states below sit under the header, where the rows will appear. */
  .pd-fix-list.is-empty {
    flex: none;
    padding-block: 0;
  }
  .pd-fix-list {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: var(--fl-space-1);
    margin: 0;
    padding: var(--fl-space-3);
    overflow: auto;
    list-style: none;
  }
  .pd-fix-row {
    display: grid;
    grid-template-columns: auto auto 1fr auto;
    align-items: center;
    gap: var(--fl-space-3);
    padding: var(--fl-space-2) var(--fl-space-3);
    border-radius: var(--fl-radius-card);
    transition: background var(--fl-motion) var(--fl-ease);
  }
  .pd-fix-row:hover {
    background: var(--fl-raised);
  }
  .pd-fix-row.is-done {
    opacity: 0.6;
  }
  .pd-fix-row.is-selected {
    background: var(--fl-accent-soft);
  }
  .pd-fix-check {
    width: 16px;
    height: 16px;
    accent-color: var(--fl-accent);
  }
  /* template/src/selection-bar.css: a count, the actions, then clear */
  .pd-fix-selection {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
    padding: var(--fl-space-3) var(--fl-space-5);
    border-top: 1px solid var(--fl-border);
  }
  .pd-fix-selection strong {
    margin-inline-end: auto;
    font-size: var(--fl-font-small);
    font-weight: 600;
  }
  .pd-fix-picker {
    padding: var(--fl-space-3) var(--fl-space-5);
    border-top: 1px solid var(--fl-border);
  }
  .pd-fix-thumb {
    display: inline-flex;
    padding: 0;
    background: none;
    border: 0;
    border-radius: 50%;
  }
  .pd-fix-copy {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-half);
    min-width: 0;
  }
  .pd-fix-copy strong {
    overflow: hidden;
    font-weight: 500;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .pd-fix-copy span {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .pd-fix-copy em {
    color: var(--fl-teal);
    font-size: var(--fl-font-small);
    font-style: normal;
  }
  .pd-fix-menu :global(.menu-root > button) {
    font-size: var(--fl-font-small);
    white-space: nowrap;
  }
  .pd-fix-menu :global([role='menu'] hr) {
    margin: var(--fl-space-2) var(--fl-space-1);
    border: 0;
    border-top: 1px solid var(--fl-border);
  }
  .danger {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    color: var(--fl-danger);
  }
  .pd-fix-naming {
    grid-column: 1 / -1;
  }
  .pd-fix-naming :global(.name-field) {
    max-width: none;
  }
  .note {
    padding: 0 var(--fl-space-5) var(--fl-space-3);
    color: var(--fl-muted);
  }
  .more {
    display: flex;
    justify-content: center;
    padding: 0 var(--fl-space-5) var(--fl-space-3);
  }
  .pd-fix-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3);
    padding: var(--fl-space-4) var(--fl-space-5);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    border-top: 1px solid var(--fl-border);
  }
  @media (max-width: 700px) {
    .pd-fix {
      top: auto;
      left: 0;
      width: 100%;
      max-height: 82dvh;
      border-top: 1px solid var(--fl-border);
      border-left: 0; /* rtl: physical, the panel stays on the right edge */
      border-radius: var(--fl-radius-card) var(--fl-radius-card) 0 0;
    }
    .pd-fix-row {
      grid-template-columns: auto auto 1fr;
    }
    .pd-fix-menu {
      grid-column: 1 / -1;
    }
    .pd-fix-menu :global(.menu-root),
    .pd-fix-menu :global(.menu-root > button) {
      width: 100%;
    }
  }
</style>
