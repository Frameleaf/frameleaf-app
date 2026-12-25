<script lang="ts">
  /**
   * FL-784: what a partner receives, after the approved prototype's `PartnerScopeSheet`
   * (SharingScope.jsx, notes/sharing-scope): Everything (the default) or Only what I choose, from the
   * owner's own folders, albums and people and a start date. The foot says how many photos and videos
   * that sends now; the server counts it (FL-774) a moment after each change. Save is off while
   * nothing is chosen.
   *
   * The same sheet is the last step of adding a partner (`adding`: the main button shares instead of
   * saving). The page that opens it does the saving, so its own guards against a second click, a
   * changed sign-in and a page that was left still apply.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import { readEveryPage } from '$lib/frameleaf/all-people';
  import { formatDateRange } from '$lib/frameleaf/date-format';
  import { formatCount } from '$lib/frameleaf/number-format';
  import {
    draftFromScope,
    everythingDraft,
    folderName,
    scopeDraftIsEmpty,
    scopeUpdateDto,
    sinceDateOfYear,
    sinceLabel,
    sinceYears,
    type PartnerScopeDraft,
  } from '$lib/frameleaf/partner-scope';
  import { railSession } from '$lib/frameleaf/rail-session.svelte';
  import MoreRows, { rowPage } from '$lib/components/frameleaf/MoreRows.svelte';
  import { getAssetMediaUrl, getPeopleThumbnailUrl } from '$lib/utils';
  import {
    AlbumKind,
    AlbumUserRole,
    AssetMediaSize,
    estimatePartnerScope,
    getAlbumStats,
    getPartnerScope,
    getPeoplePicker,
    getUniqueOriginalPaths,
    PartnerScopeMode,
    type AlbumStatsItemDto,
    type PartnerScopeUpdateDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAccountMultipleOutline,
    mdiAlertCircleOutline,
    mdiCalendarStartOutline,
    mdiChevronDown,
    mdiChevronUp,
    mdiFolderMultipleOutline,
    mdiFolderOutline,
    mdiHistory,
    mdiImageAlbum,
    mdiLockOutline,
  } from '@mdi/js';
  import { chunk } from 'lodash-es';
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import { locale, t, type Translations } from 'svelte-i18n';

  let {
    open = $bindable(false),
    partner,
    adding = false,
    onSave,
    onClosed,
  }: {
    open?: boolean;
    /** Who receives. Only the name is shown. */
    partner: { id: string; name: string };
    /** The last step of adding this partner: nothing is saved for them yet. */
    adding?: boolean;
    /** Saves the choice; resolves true once it is saved, and the sheet then closes. */
    onSave: (scope: PartnerScopeUpdateDto) => Promise<boolean>;
    onClosed?: () => void;
  } = $props();

  type Kind = 'folders' | 'albums' | 'people';
  type Field = 'folders' | 'albumIds' | 'personIds';
  type Option = { id: string; name: string; detail?: string; count?: number; image?: string };

  const PICKERS: ReadonlyArray<{
    kind: Kind;
    field: Field;
    icon: string;
    title: Translations;
    help: Translations;
    none: Translations;
  }> = [
    {
      kind: 'folders',
      field: 'folders',
      icon: mdiFolderMultipleOutline,
      title: 'partner_scope_folders',
      help: 'partner_scope_folders_help',
      none: 'partner_scope_folders_empty',
    },
    {
      kind: 'albums',
      field: 'albumIds',
      icon: mdiImageAlbum,
      title: 'partner_scope_albums',
      help: 'partner_scope_albums_help',
      none: 'partner_scope_albums_empty',
    },
    {
      kind: 'people',
      field: 'personIds',
      icon: mdiAccountMultipleOutline,
      title: 'partner_scope_people',
      help: 'partner_scope_people_help',
      none: 'partner_scope_people_empty',
    },
  ];
  /** A list longer than this gets a field to find something in it. */
  const FILTER_FROM = 12;
  /** How long after a change the count is asked for, so ticking several boxes asks once. */
  const COUNT_DELAY_MS = 300;

  const name = $derived(partner.name);
  const count = (value: number) => formatCount(value, $locale ?? 'en-US');

  let alive = true;
  onDestroy(() => {
    alive = false;
  });

  let draft = $state<PartnerScopeDraft>(everythingDraft());
  /** The saved scope has been read (there is none to read while adding). */
  let scopeLoaded = $state(untrack(() => adding));
  let sources = $state<Record<Kind, Option[]> | null>(null);
  let status = $state<'ready' | 'loading' | 'error'>('ready');
  let expanded = $state<Kind | null>(null);
  let filter = $state('');
  let saving = $state(false);

  /** Ready, loading or didn't load. Everything needs none of the lists, so it is ready without them. */
  const phase = $derived(
    scopeLoaded && (draft.mode === PartnerScopeMode.Everything || sources !== null) ? 'ready' : status,
  );
  const chosen = $derived(draft.mode === PartnerScopeMode.Chosen);
  const empty = $derived(scopeDraftIsEmpty(draft));

  let shown = $state<number | null>(null);
  // How many of the items counted are Locked; null when the server did not say.
  let lockedShown = $state<number | null>(null);
  let countStatus = $state<'counting' | 'ready' | 'error'>('counting');
  // Not $state: which choice `shown` is for, and which request is the newest.
  /** Rows drawn so far; more are drawn as the end of the list is scrolled near. */
  let rowLimit = $state(rowPage());
  let countedKey = '';
  let countRun = 0;

  // Saved selections that may be absent from the live picker (emptied folders, hidden people, or removed
  // albums) stay listed as ticked rows so they can be seen and unticked instead of silently dropped.
  let savedFolders = $state<string[]>([]);
  let savedAlbums = $state<Option[]>([]);
  let savedPeople = $state<Option[]>([]);
  /** Each album's dates and cover, which the slim list leaves out: read behind the list, and shown as they come. */
  let albumStats = $state.raw<ReadonlyMap<string, AlbumStatsItemDto>>(new Map());
  const readAlbumStats = async (ids: string[]) => {
    try {
      for (const albumIds of chunk(ids, 5000)) {
        const { albums } = await getAlbumStats({ albumStatsDto: { albumIds } });
        if (!alive) {
          return;
        }
        albumStats = new Map([...albumStats, ...albums.map((item) => [item.id, item] as const)]);
      }
    } catch {
      // the names are enough to choose by
    }
  };
  const withAlbumStats = (option: Option): Option => {
    const stats = albumStats.get(option.id);
    return stats
      ? {
          ...option,
          detail:
            stats.startDate && stats.endDate
              ? formatDateRange(stats.startDate, stats.endDate, { month: 'short', year: 'numeric' })
              : undefined,
          image: stats.albumThumbnailAssetId
            ? getAssetMediaUrl({ id: stats.albumThumbnailAssetId, size: AssetMediaSize.Thumbnail })
            : undefined,
        }
      : option;
  };
  const optionsOf = (kind: Kind): Option[] => {
    const listedOptions = sources?.[kind] ?? [];
    const options = kind === 'albums' ? listedOptions.map((option) => withAlbumStats(option)) : listedOptions;
    if (sources === null) {
      return options;
    }
    const listed = new Set(options.map(({ id }) => id));
    if (kind === 'folders') {
      return [
        ...options,
        ...savedFolders
          .filter((path) => !listed.has(path))
          .map((path) => ({ id: path, name: folderName(path), detail: path })),
      ];
    }
    const extras = kind === 'albums' ? savedAlbums : savedPeople;
    return [...options, ...extras.filter(({ id }) => !listed.has(id))];
  };

  const readSources = async (): Promise<Record<Kind, Option[]>> => {
    const [albums, people, paths] = await Promise.all([
      railSession.loadListed(),
      // every page, so anyone named can be chosen (FL-1803)
      readEveryPage((page) => getPeoplePicker({ withHidden: false, page, size: 1000 })),
      getUniqueOriginalPaths(),
    ]);
    const byName = (a: Option, b: Option) =>
      a.name.localeCompare(b.name, $locale ?? undefined) || a.id.localeCompare(b.id);
    const own = albums.filter(({ kind, role }) => kind === AlbumKind.Album && role === AlbumUserRole.Owner);
    void readAlbumStats(own.map(({ id }) => id));
    return {
      folders: paths
        // the server takes folders of the library only, by their whole path
        .filter((path) => path.startsWith('/'))
        .map((path) => ({ id: path, name: folderName(path), detail: path }))
        .sort(byName),
      albums: own
        .map((album) => ({
          id: album.id,
          name: album.albumName || $t('frameleaf_backup_keeps_untitled'),
          count: album.assetCount,
        }))
        .sort(byName),
      people: people
        .filter((person) => person.name)
        .map((person) => ({
          id: person.id,
          name: person.name,
          detail: $t('partner_scope_person_photos', { values: { count: person.assetCount } }),
          count: person.assetCount,
          image: getPeopleThumbnailUrl(person),
        }))
        .sort(byName),
    };
  };

  let loadRun = 0;
  const load = async () => {
    const run = ++loadRun;
    const current = () => alive && run === loadRun;
    status = 'loading';
    try {
      if (!scopeLoaded) {
        const saved = await getPartnerScope({ id: partner.id });
        if (!current()) {
          return;
        }
        draft = draftFromScope(saved);
        savedFolders = draft.folders;
        savedAlbums = saved.albums.map(({ id, name }) => ({ id, name: name || id }));
        savedPeople = saved.people.map(({ id, name }) => ({ id, name: name || id }));
        countedKey = JSON.stringify(scopeUpdateDto(draft));
        shown = saved.count;
        lockedShown = saved.lockedCount ?? null;
        countStatus = 'ready';
        scopeLoaded = true;
        if (draft.mode === PartnerScopeMode.Chosen) {
          expanded = 'albums';
        }
      }
      if (draft.mode === PartnerScopeMode.Chosen && sources === null) {
        const found = await readSources();
        if (!current()) {
          return;
        }
        sources = found;
      }
      status = 'ready';
    } catch {
      if (current()) {
        status = 'error';
      }
    }
  };

  onMount(() => {
    if (!scopeLoaded) {
      void load();
    }
  });

  const setMode = (mode: PartnerScopeMode) => {
    if (mode === draft.mode) {
      return;
    }
    draft = { ...draft, mode };
    if (mode === PartnerScopeMode.Chosen) {
      expanded ??= 'albums';
      if (sources === null && status !== 'loading') {
        void load();
      }
    }
  };

  const MODES = [PartnerScopeMode.Everything, PartnerScopeMode.Chosen];
  let modeGroup = $state<HTMLElement>();
  /** A radio group: the arrow keys move the choice, and Tab leaves it. */
  const modeKey = async (event: KeyboardEvent) => {
    const steps: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
    const step = steps[event.key];
    if (!step) {
      return;
    }
    event.preventDefault();
    setMode(MODES[(MODES.indexOf(draft.mode) + step + MODES.length) % MODES.length]);
    await tick();
    modeGroup?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
  };

  let pickerList = $state<HTMLElement>();
  const toggleExpanded = async (kind: Kind) => {
    expanded = expanded === kind ? null : kind;
    filter = '';
    if (expanded) {
      await tick();
      // a picker opens with the cursor in its search field, when it has one
      pickerList?.querySelector<HTMLElement>('input[type="search"]')?.focus();
    }
  };

  const toggle = (field: Field, id: string, on: boolean) => {
    const before = draft[field];
    draft = { ...draft, [field]: on ? [...new Set([...before, id])] : before.filter((value) => value !== id) };
  };

  const matching = (options: Option[]) => {
    const wanted = filter.trim().toLowerCase();
    return wanted
      ? options.filter((option) => `${option.name} ${option.detail ?? ''}`.toLowerCase().includes(wanted))
      : options;
  };

  // "From a date": the years on offer, and a saved day that is not the first of one of them.
  const years = sinceYears(new Date().getFullYear());
  const sinceOptions = $derived.by(() => {
    const options = years.map((year) => sinceDateOfYear(year));
    return draft.sinceDate && !options.includes(draft.sinceDate) ? [draft.sinceDate, ...options] : options;
  });
  const sinceText = (value: string) =>
    $t('partner_scope_since_year', { values: { date: sinceLabel(value, $locale ?? undefined) } });

  // The live count: asked for a moment after the choice last changed, and only the newest answer is shown.
  const key = $derived(JSON.stringify(scopeUpdateDto(draft)));
  $effect(() => {
    const wanted = key;
    if (phase !== 'ready' || empty) {
      return;
    }
    if (wanted === countedKey) {
      // back at the choice the number shown is for: drop any request still on its way
      countRun++;
      countStatus = 'ready';
      return;
    }
    const run = ++countRun;
    countStatus = 'counting';
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const result = await estimatePartnerScope({ partnerScopeUpdateDto: JSON.parse(wanted) });
          if (alive && run === countRun) {
            shown = result.count;
            lockedShown = result.lockedCount ?? null;
            countedKey = wanted;
            countStatus = 'ready';
          }
        } catch {
          if (alive && run === countRun) {
            countStatus = 'error';
          }
        }
      })();
    }, COUNT_DELAY_MS);
    return () => clearTimeout(timer);
  });

  // The Locked number belongs to the count shown: said only while that count is current and has some.
  const lockedCount = $derived(countStatus === 'ready' && !empty && lockedShown ? lockedShown : null);

  const save = async () => {
    if (saving || phase !== 'ready' || empty) {
      return;
    }
    const payload = scopeUpdateDto(draft);
    const submitted = JSON.stringify(payload);
    saving = true;
    try {
      if ((await onSave(payload)) && alive && JSON.stringify(scopeUpdateDto(draft)) === submitted) {
        open = false;
      }
    } finally {
      saving = false;
    }
  };

  const id = $props.id();
</script>

<Dialog
  bind:open
  size="medium"
  title={$t('partner_scope_title', { values: { name } })}
  closeLabel={$t('close')}
  {onClosed}
>
  <div class="sheet">
    <div class="mode">
      <div
        bind:this={modeGroup}
        class="segmented"
        role="radiogroup"
        aria-label={$t('partner_scope_title', { values: { name } })}
        aria-describedby="{id}-mode"
      >
        {#each MODES as mode (mode)}
          {@const on = draft.mode === mode}
          <button
            type="button"
            role="radio"
            aria-checked={on}
            tabindex={on ? 0 : -1}
            data-initial-focus={on ? '' : undefined}
            class:is-on={on}
            onclick={() => setMode(mode)}
            onkeydown={modeKey}
          >
            {mode === PartnerScopeMode.Everything ? $t('partner_scope_everything') : $t('partner_scope_chosen')}
          </button>
        {/each}
      </div>
      <p id="{id}-mode">
        {chosen
          ? $t('partner_scope_chosen_help', { values: { name } })
          : $t('partner_scope_everything_help', { values: { name } })}
      </p>
    </div>

    {#if phase === 'error'}
      <div class="failed" role="alert">
        <Icon icon={mdiAlertCircleOutline} size="20" aria-hidden={true} />
        <div>
          <strong>{$t('partner_scope_load_failed_title')}</strong>
          <p>{$t('partner_scope_load_failed_body', { values: { name } })}</p>
        </div>
        <Button onclick={() => void load()}>{$t('partner_scope_try_again')}</Button>
      </div>
    {:else if chosen}
      <div class="pickers">
        {#each PICKERS as picker (picker.kind)}
          {@const picked = draft[picker.field]}
          {@const isOpen = expanded === picker.kind}
          {@const options = optionsOf(picker.kind)}
          <section class="picker" class:is-open={isOpen}>
            <button
              type="button"
              class="picker-head"
              aria-expanded={isOpen}
              aria-controls="{id}-{picker.kind}"
              onclick={() => void toggleExpanded(picker.kind)}
            >
              <span class="picker-icon"><Icon icon={picker.icon} size="20" aria-hidden={true} /></span>
              <span>
                <strong>{$t(picker.title)}</strong>
                <small>{$t(picker.help)}</small>
              </span>
              <em class:is-on={picked.length > 0}>
                {#if phase === 'loading'}
                  <span aria-hidden="true">…</span>
                {:else if picked.length > 0}
                  {$t('partner_scope_chosen_count', { values: { count: count(picked.length) } })}
                {:else}
                  {$t('partner_scope_none')}
                {/if}
              </em>
              <Icon icon={isOpen ? mdiChevronUp : mdiChevronDown} size="20" aria-hidden={true} />
            </button>
            {#if isOpen}
              <div id="{id}-{picker.kind}" class="picker-body" bind:this={pickerList}>
                {#if phase === 'loading'}
                  <ul class="checklist" aria-busy="true" aria-label={$t('loading')}>
                    {#each [0, 1, 2] as row (row)}
                      <li class="skeleton" aria-hidden="true"><span></span><span></span></li>
                    {/each}
                  </ul>
                {:else if options.length === 0}
                  <p class="empty">{$t(picker.none)}</p>
                {:else}
                  {@const visible = matching(options)}
                  {#if options.length > FILTER_FROM}
                    <input
                      class="filter"
                      type="search"
                      aria-label={$t('partner_scope_filter')}
                      placeholder={$t('partner_scope_filter')}
                      bind:value={filter}
                    />
                  {/if}
                  {#if visible.length === 0}
                    <p class="empty">{$t('partner_scope_filter_none')}</p>
                  {:else}
                    <ul class="checklist" aria-label={$t(picker.title)}>
                      {#each visible.slice(0, rowLimit) as option (option.id)}
                        <li>
                          <label class="check">
                            <input
                              type="checkbox"
                              checked={picked.includes(option.id)}
                              onchange={(event) => toggle(picker.field, option.id, event.currentTarget.checked)}
                            />
                            {#if option.image}
                              <img
                                src={option.image}
                                alt=""
                                loading="lazy"
                                class:fl-squircle={picker.kind === 'people'}
                              />
                            {:else}
                              <span class="check-icon">
                                <Icon
                                  icon={picker.kind === 'folders' ? mdiFolderOutline : picker.icon}
                                  size="20"
                                  aria-hidden={true}
                                />
                              </span>
                            {/if}
                            <span class="check-name">
                              <strong>{option.name}</strong>
                              {#if option.detail}<small>{option.detail}</small>{/if}
                            </span>
                            {#if option.count !== undefined}<em aria-hidden="true">{count(option.count)}</em>{/if}
                          </label>
                        </li>
                      {/each}
                      {#if visible.length > rowLimit}
                        {#key rowLimit}<MoreRows onNear={() => (rowLimit += rowPage())} />{/key}
                      {/if}
                    </ul>
                  {/if}
                {/if}
              </div>
            {/if}
          </section>
        {/each}
        <section class="picker">
          <div class="picker-head is-static">
            <span class="picker-icon"><Icon icon={mdiCalendarStartOutline} size="20" aria-hidden={true} /></span>
            <span>
              <strong>{$t('partner_scope_since')}</strong>
              <small id="{id}-since">{$t('partner_scope_since_help')}</small>
            </span>
            <select
              aria-label={$t('partner_scope_since')}
              aria-describedby="{id}-since"
              value={draft.sinceDate ?? ''}
              disabled={phase === 'loading'}
              onchange={(event) => (draft = { ...draft, sinceDate: event.currentTarget.value || null })}
            >
              <option value="">{$t('partner_scope_since_any')}</option>
              {#each sinceOptions as value (value)}
                <option {value}>{sinceText(value)}</option>
              {/each}
            </select>
          </div>
        </section>
        {#if empty && phase === 'ready'}
          <p class="need">{$t('partner_scope_need')}</p>
        {/if}
      </div>
    {/if}

    <ul class="notes">
      <li>
        <Icon icon={mdiHistory} size="18" aria-hidden={true} />
        <span>
          <strong>{$t('partner_scope_keeps_title', { values: { name } })}</strong>
          {$t('partner_scope_keeps_body')}
        </span>
      </li>
      <li>
        <Icon icon={mdiLockOutline} size="18" aria-hidden={true} />
        <span>
          <strong>
            {#if lockedCount === null}
              {chosen
                ? $t('partner_scope_locked_chosen_title', { values: { name } })
                : $t('partner_scope_locked_title', { values: { name } })}
            {:else}
              {chosen
                ? $t('partner_scope_locked_chosen_count', { values: { name, count: lockedCount } })
                : $t('partner_scope_locked_count', { values: { name, count: lockedCount } })}
            {/if}
          </strong>
          {$t('partner_scope_locked_body', { values: { name } })}
        </span>
      </li>
    </ul>
  </div>

  {#snippet actions()}
    <span class="count" role="status" aria-live="polite">
      {#if phase === 'error'}
        {$t('partner_scope_count_failed')}
      {:else if phase === 'loading'}
        {$t('partner_scope_counting')}
      {:else if empty}
        {$t('partner_scope_nothing_chosen')}
      {:else if countStatus === 'error'}
        {$t('partner_scope_count_failed')}
      {:else if countStatus === 'counting' || shown === null}
        {$t('partner_scope_counting')}
      {:else}
        <strong>{count(shown)}</strong>
        {$t('partner_scope_count_label', { values: { count: shown } })}
      {/if}
    </span>
    <Button onclick={() => (open = false)}>{$t('cancel')}</Button>
    <Button variant="primary" disabled={saving || phase !== 'ready' || empty} onclick={() => void save()}>
      {adding ? $t('partner_scope_share_with', { values: { name } }) : $t('save')}
    </Button>
  {/snippet}
</Dialog>

<style>
  /* Sizes and gaps are the prototype's (sharing-scope.css), on the app's tokens. */
  .sheet {
    display: grid;
    gap: var(--fl-space-6);
    padding: var(--fl-space-1) 0 var(--fl-space-2);
  }
  .mode {
    display: grid;
    gap: var(--fl-space-3);
  }
  .segmented {
    display: grid;
    grid-template-columns: 1fr 1fr;
    width: 100%;
    max-width: 420px;
    padding: var(--fl-space-1);
    background: var(--fl-canvas);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .segmented button {
    min-height: 36px;
    padding: 0 var(--fl-space-3);
    color: var(--fl-muted);
    font: inherit;
    font-size: var(--fl-font-size);
    background: transparent;
    border: 0;
    border-radius: calc(var(--fl-radius-control) - 3px);
    cursor: pointer;
  }
  .segmented button:hover {
    color: var(--fl-text);
  }
  .segmented button.is-on {
    color: var(--fl-text);
    font-weight: 600;
    background: var(--fl-raised);
    box-shadow: var(--fl-shadow-1);
  }
  .segmented button:focus-visible,
  .picker-head:focus-visible,
  .picker select:focus-visible,
  .filter:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .mode p {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.6;
  }

  .pickers {
    display: grid;
    gap: var(--fl-space-2);
  }
  .picker {
    overflow: hidden;
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .picker.is-open {
    border-color: var(--fl-border-strong);
  }
  .picker-head {
    display: grid;
    grid-template-columns: 40px minmax(0, 1fr) auto auto;
    align-items: center;
    gap: var(--fl-space-4);
    width: 100%;
    min-height: 72px;
    padding: var(--fl-space-3) var(--fl-space-4);
    color: var(--fl-text);
    font: inherit;
    text-align: start;
    background: transparent;
    border: 0;
  }
  .picker-head.is-static {
    grid-template-columns: 40px minmax(0, 1fr) auto;
  }
  button.picker-head {
    cursor: pointer;
  }
  button.picker-head:hover,
  .check:hover {
    background: color-mix(in srgb, var(--fl-text) 6%, transparent);
  }
  .picker-head strong,
  .check strong {
    display: block;
    font-size: var(--fl-font-size);
    font-weight: 600;
  }
  .picker-head small,
  .check small {
    display: block;
    margin-top: var(--fl-space-1);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.45;
    overflow-wrap: anywhere;
  }
  .picker-head em {
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    font-style: normal;
    white-space: nowrap;
  }
  .picker-head em.is-on {
    color: var(--fl-accent);
    font-weight: 600;
  }
  .picker select {
    min-width: 148px;
    min-height: 36px;
    padding: 0 var(--fl-space-3);
    color: var(--fl-text);
    font: inherit;
    font-size: var(--fl-font-callout);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .picker-icon,
  .check-icon {
    display: grid;
    place-items: center;
    width: 40px;
    height: 40px;
    color: var(--fl-accent);
    background: color-mix(in srgb, var(--fl-accent) 13%, var(--fl-panel));
    border-radius: var(--fl-radius-control);
  }
  .picker-body {
    border-top: 1px solid var(--fl-border);
  }
  .filter {
    display: block;
    width: calc(100% - 2 * var(--fl-space-4));
    min-height: 36px;
    margin: var(--fl-space-3) var(--fl-space-4) var(--fl-space-1);
    padding: 0 var(--fl-space-3);
    color: var(--fl-text);
    font: inherit;
    font-size: var(--fl-font-callout);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .checklist {
    display: grid;
    gap: var(--fl-space-1);
    max-height: 344px;
    margin: 0;
    padding: var(--fl-space-2) var(--fl-space-2) var(--fl-space-3);
    overflow: auto;
    list-style: none;
  }
  .check {
    display: grid;
    grid-template-columns: 20px 40px minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--fl-space-4);
    min-height: 60px;
    margin: 0;
    padding: var(--fl-space-2) var(--fl-space-3);
    color: var(--fl-text);
    border-radius: var(--fl-radius-control);
    cursor: pointer;
  }
  .check input {
    width: 18px;
    height: 18px;
    margin: 0;
    accent-color: var(--fl-accent);
  }
  .check img {
    width: 40px;
    height: 40px;
    object-fit: cover;
    border-radius: var(--fl-radius-control);
  }
  .check-name {
    min-width: 0;
  }
  .check em {
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    font-style: normal;
    font-variant-numeric: tabular-nums;
  }
  .skeleton {
    display: grid;
    grid-template-columns: 40px minmax(0, 220px);
    align-items: center;
    gap: var(--fl-space-4);
    min-height: 60px;
    padding: var(--fl-space-2) var(--fl-space-3);
  }
  .skeleton span {
    height: 40px;
    background: color-mix(in srgb, var(--fl-text) 6%, transparent);
    border-radius: var(--fl-radius-control);
    animation: scope-pulse 1.4s var(--fl-ease) infinite;
  }
  .skeleton span + span {
    height: 14px;
  }
  @keyframes scope-pulse {
    50% {
      opacity: 0.45;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .skeleton span {
      animation: none;
    }
  }
  .empty {
    margin: 0;
    padding: var(--fl-space-4) var(--fl-space-5) var(--fl-space-5);
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }
  .need {
    margin: var(--fl-space-2) 0 0;
    color: var(--fl-warning);
    font-size: var(--fl-font-callout);
  }

  .failed {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--fl-space-4);
    padding: var(--fl-space-4) var(--fl-space-5);
    background: color-mix(in srgb, var(--fl-warning) 10%, var(--fl-panel));
    border: 1px solid color-mix(in srgb, var(--fl-warning) 40%, var(--fl-border));
    border-radius: var(--fl-radius-card);
  }
  .failed > :global(svg) {
    color: var(--fl-warning);
  }
  .failed strong {
    display: block;
    font-size: var(--fl-font-size);
    font-weight: 600;
  }
  .failed p {
    margin: var(--fl-space-1) 0 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }

  .notes {
    display: grid;
    gap: var(--fl-space-3);
    margin: 0;
    padding: var(--fl-space-4) var(--fl-space-5);
    list-style: none;
    background: var(--fl-canvas);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .notes li {
    display: grid;
    grid-template-columns: 18px minmax(0, 1fr);
    gap: var(--fl-space-3);
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.55;
  }
  .notes li > :global(svg) {
    margin-top: var(--fl-space-half);
  }
  .notes strong {
    color: var(--fl-text);
    font-weight: 600;
  }

  .count {
    align-self: center;
    margin-inline-end: auto;
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    font-variant-numeric: tabular-nums;
  }
  .count strong {
    color: var(--fl-text);
    font-size: var(--fl-font-size);
    font-weight: 600;
  }

  @media (max-width: 700px) {
    .picker-head {
      grid-template-columns: 40px minmax(0, 1fr) auto;
      gap: var(--fl-space-3);
    }
    .picker-head > :global(svg) {
      display: none;
    }
    .picker-head.is-static {
      grid-template-columns: 40px minmax(0, 1fr);
    }
    .picker-head.is-static select {
      grid-column: 2;
      justify-self: start;
    }
    .failed {
      grid-template-columns: auto minmax(0, 1fr);
    }
    .failed > :global(button) {
      grid-column: 2;
      justify-self: start;
    }
    .count {
      flex-basis: 100%;
    }
  }
</style>
