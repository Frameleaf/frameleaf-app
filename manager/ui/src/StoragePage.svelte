<script lang="ts" module>
  // FL-1323: the words and steps of each move, from the approved prototype (frameleaf-prototype src/manager-setup.mjs MOVES).
  export type MoveKind = 'media' | 'database' | 'thumbs' | 'rebuild';
  export const MOVES: Record<
    MoveKind,
    { title: string; pick?: string; notes: string[]; accept?: string; confirm: string }
  > = {
    media: {
      title: 'Move photos and videos',
      pick: 'Choose a bigger drive',
      notes: [
        'Frameleaf is unavailable while the move runs. Uploads and background work stop first, and a verified database recovery point is saved.',
        'Manager copies and checks every file, then switches the folder. The original copy is kept.',
      ],
      accept:
        'I have a separate backup of my photos and videos, and understand that returning to the old folder after new writes requires another verified move.',
      confirm: 'Move the library',
    },
    database: {
      title: 'Move the database',
      pick: 'Choose a folder for the database',
      notes: [
        'Frameleaf is unavailable until the move finishes.',
        'Manager saves a recovery point, copies the database and checks it. The current folder is kept, and if anything fails Frameleaf goes back to it.',
      ],
      confirm: 'Move the database',
    },
    thumbs: {
      title: 'Change the thumbnails folder',
      pick: 'Choose a folder for thumbnails',
      notes: [
        'Frameleaf is unavailable until the copy finishes. Uploads and background work pause first.',
        'Manager checks every copy before switching. If that drive ever fails, Frameleaf can make new thumbnails from your photos, but not the other files kept with them: versions developed in another app, restorations and creator pictures. Include this folder in your backups.',
      ],
      confirm: 'Use this folder',
    },
    rebuild: {
      title: 'Put thumbnails back with your photos',
      notes: [
        'Frameleaf starts straight away and makes new thumbnails in the background. On a large library this can take many hours.',
        'Your photos and videos are not touched.',
        'Versions developed in another app, restorations and creator pictures were on the missing drive too, and can’t be made again. If you can, connect it instead. Otherwise keep the drive: once it works, those files can be copied into the new folder.',
      ],
      confirm: 'Put back and rebuild',
    },
  };
  /** The chosen folder already holds these thumbnails (the same files, reached another way): nothing is copied. */
  const SAME_FOLDER_NOTES = [
    'Frameleaf restarts, which takes about a minute. Nothing is copied: these are the thumbnails you already have, reached at this folder.',
    'If thumbnails are ever missing from this folder, Frameleaf can make them again from your photos.',
  ];
  /** FL-2152: start fresh. Only files that can't be made again are copied; Frameleaf makes every thumbnail again. */
  const FRESH_NOTES = [
    'Frameleaf is unavailable while Manager copies and checks the files it can’t make again, such as versions developed in another app, restorations and creator pictures. Nothing is switched until every one is checked.',
    'Frameleaf then makes new thumbnails from your photos in the background. Until each one is made, its photo shows a placeholder. On a large library this can take many hours.',
    'Your current thumbnails folder is kept as it is. Keep it until the new thumbnails are made and you have checked that your photos look right. If an original turns out to be damaged, its only picture may be in there.',
  ];
  const NETWORK_SHARE_NOTE = 'This is a network share. Thumbnails load more slowly from one, and Frameleaf can’t start while it is offline.';
  /** Which review and start each move uses on the Manager API. */
  const ROUTES: Record<MoveKind, { review: string; start: string }> = {
    media: { review: 'review-move', start: 'move-library' },
    database: { review: 'review-database-move', start: 'move-database' },
    thumbs: { review: 'review-thumbnail-move', start: 'move-thumbnails' },
    rebuild: { review: 'review-thumbnails-home', start: 'thumbnails-home' },
  };
</script>

<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import FolderPicker from './FolderPicker.svelte';
  import DriveLine from './DriveLine.svelte';
  import DriveSuggestion from './DriveSuggestion.svelte';
  import Icon from './Icon.svelte';
  import { blocked } from './point';
  import { startKey } from './request-key';
  import { folderOverlap, formatBytes, readable } from './presentation';
  import { driveHint, fastFolderIssue, gigabytes, type Drive, type Suggestion } from './drives';

  type Usage = {
    media: { path: string; bytes: number | null };
    database: { path: string; bytes: number | null };
    thumbnails: {
      path: string | null; own: boolean; missing: boolean | null; bytes: number | null; files: number | null;
      /** Unraid: the same thumbnails folder on the one drive that holds all of it, when it is reached through a share today. */
      direct?: { drive: string; share: string; path: string } | null;
    };
    drives: Drive[] | null;
    suggestions: { database: Suggestion | null; thumbs: Suggestion | null } | null;
  };
  let {
    api,
    folders = null,
    databaseBrowse = true,
    roots = [],
    storage = [],
    disabled = false,
    started,
    backupRoot = '',
    goTo = () => {},
    freshRetry = null,
    retried = () => {},
  }: {
    api: (path: string, body?: unknown) => Promise<any>;
    /** Where Manager's own folders are, when folders are chosen by browsing (dashboard.folderSetup). */
    folders?: { media: string; database: string; backups: string; manager: string } | null;
    /** False on an earlier install that mapped the broad folders: photos and thumbnails browse them, the database keeps its saved folders. */
    databaseBrowse?: boolean;
    /** Without browsing: the folders mounted into Manager to choose from. */
    roots?: string[];
    /** GET /manager-api/storage (FL-1324 StorageSpace): a place's drive is nearly full when its folder says so. */
    storage?: { path: string; uses?: string[]; lowOnSpace?: boolean | null; measurable?: boolean; totalBytes?: number | null }[];
    disabled?: boolean;
    started: (id: string) => void;
    /** FL-1476: where backups go, and a way to the pages that change the other things kept on this server. */
    backupRoot?: string;
    goTo?: (page: string) => void;
    /** FL-2152: a thumbnail move that failed or was cancelled: open its folder again, starting fresh. */
    freshRetry?: { root: string; exact: boolean; from?: string } | null;
    /** Called once a fresh retry is open, so leaving and coming back doesn't open it again. */
    retried?: () => void;
  } = $props();

  let usage = $state<Usage | null>(null),
    loadError = $state(''),
    checking = $state(false),
    picking = $state<MoveKind | null>(null),
    moving = $state<{ kind: MoveKind; path?: string; from?: string; exact?: boolean; fresh?: boolean } | null>(null),
    review = $state<any>(null),
    reviewError = $state(''),
    accepted = $state(false),
    starting = $state(false),
    dialog = $state<HTMLDialogElement>(),
    rootDialog = $state<HTMLDialogElement>();

  async function load() {
    checking = true;
    try {
      usage = await api('storage-usage');
      loadError = '';
    } catch (e) {
      loadError = readable(e instanceof Error ? e.message : 'request_failed');
    } finally {
      checking = false;
    }
  }
  onMount(load);
  // FL-1476: the extra folders added on Containers, shown so Storage lists everything Frameleaf can reach.
  let extraFolders = $state<{ container: string; source: string; target: string; readOnly: boolean }[]>([]);
  onMount(async () => {
    const answer = await api('container-settings').catch(() => null);
    const names: Record<string, string> = { 'frameleaf-server': 'Frameleaf server', 'frameleaf-machine-learning': 'Machine learning', database: 'Database' };
    extraFolders = Object.entries(answer?.services ?? {}).flatMap(([id, o]: [string, any]) =>
      (o?.mounts ?? []).map((m: { source: string; target: string; readOnly: boolean }) => ({ container: names[id] ?? id, ...m })),
    );
  });
  const within = (path: string, root: string) => path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`);
  /** Each drive with how full it is and which parts of the library are on it. */
  const driveRows = $derived.by(() => {
    if (!usage?.drives?.length) return [];
    const parts = [
      { name: 'Photos and videos', path: usage.media.path, bytes: usage.media.bytes },
      { name: 'Thumbnails', path: usage.thumbnails.path ?? usage.media.path, bytes: usage.thumbnails.bytes },
      { name: 'Database', path: usage.database.path, bytes: usage.database.bytes },
      ...(backupRoot ? [{ name: 'Recovery points', path: backupRoot, bytes: null }] : []),
    ];
    const owner = (path: string) => [...usage!.drives!].sort((a, b) => b.path.length - a.path.length).find((d) => within(path, d.path));
    return usage.drives.map((drive) => {
      const total = storage.find((s: any) => within(s.path, drive.path) && s.totalBytes)?.totalBytes as number | undefined;
      const used = total && drive.freeBytes !== null ? total - drive.freeBytes : null;
      return { drive, total, share: total && used !== null ? Math.round((used / total) * 100) : null, parts: parts.filter((p) => p.path && owner(p.path) === drive) };
    });
  });

  const drives = $derived(usage?.drives ?? []);
  /** "86 GB", "1.8 TB" as the prototype shows them; a library under 1 GB in plain units rather than "0 GB". */
  const amount = (bytes: number) => (bytes < 1024 ** 3 ? formatBytes(bytes) : gigabytes(bytes));
  const used = (bytes: number | null | undefined, rest = '') => (bytes == null ? '' : `${amount(bytes)} used${rest}`);
  const low = (path: string | null | undefined) => !!path && storage.some((place: { path: string; lowOnSpace?: boolean | null }) => place.path === path && place.lowOnSpace);
  /** FL-1324: a folder only Docker reaches (an imported library's thumbnails or database) can't be measured from here. */
  const unmeasurable = (path: string | null | undefined) =>
    !!path && storage.some((place: { path: string; measurable?: boolean }) => place.path === path && place.measurable === false);
  const view = $derived(
    !usage ? 'media' : usage.thumbnails.missing ? 'missing' : usage.thumbnails.own ? 'fast' : 'media',
  );

  const browses = (kind: MoveKind) => !!folders && (kind !== 'database' || databaseBrowse);
  /**
   * FL-1870: the folder picked is the folder sent, for every move: this page adds nothing to it. Thumbnails land in
   * it exactly (FL-1784). For photos and the database, Manager's move itself still makes a folder of its own inside
   * the chosen one (src/library-move.ts, src/postgres-storage.ts `allocate`), so the review says so before it starts.
   */
  const OWN_FOLDER_NOTE = 'Manager makes a folder of its own inside this one for the copy, so nothing already in it is touched.';
  /** Thumbnails go wherever the administrator says. Only a folder that would damage something else is refused. */
  const thumbsIssue = (path: string): string | null => {
    if (!folders) return null;
    if (path.split('/').length < 4) return 'Choose a folder inside this one, or make a new one.';
    if (folderOverlap(path, folders.manager)) return 'This folder holds Frameleaf Manager’s own settings. Choose a folder of its own.';
    if (folders.backups && folderOverlap(path, folders.backups)) return 'This folder holds your Frameleaf backups. Choose a folder of its own.';
    if (folders.database && folderOverlap(path, folders.database)) return 'This folder holds your Frameleaf database. Choose a folder of its own.';
    if (folders.media && folderOverlap(path, folders.media) && path.split('/').length <= folders.media.split('/').length)
      return 'This is your whole photos and videos folder. Choose a folder inside it, or one elsewhere.';
    if (folders.media && path !== usage?.thumbnails.path && within(path, folders.media))
      return 'This folder is inside your photos and videos folder. Choose a folder outside it, or the same folder on the drive itself.';
    return null;
  };
  /** Worth knowing before using a folder; never a reason to refuse it. */
  const thumbsNote = (path: string): string | null => {
    if (!usage) return null;
    if (path === usage.thumbnails.path) return 'Thumbnails are in this folder now.';
    if (path === usage.thumbnails.direct?.path || (usage.thumbnails.path && folderOverlap(path, usage.thumbnails.path) && path.split('/').length === usage.thumbnails.path.split('/').length))
      return 'This looks like the folder your thumbnails are in now. Manager checks when you use it, and copies nothing if it is.';
    if (path.startsWith('/mnt/remotes/')) return NETWORK_SHARE_NOTE;
    if (folders?.media && folderOverlap(path, folders.media)) return 'This folder is inside your photos and videos share.';
    return null;
  };
  /**
   * FL-1870: the picked folder is used as it is, so the folder a move opens in (the one that holds the
   * current folder) can no longer be the answer: Manager refuses a destination that contains the source.
   */
  const holdsCurrent = (path: string, kind: 'media' | 'database'): string | null => {
    const current = kind === 'media' ? usage?.media.path : usage?.database.path;
    if (!current || !(current === path || current.startsWith(`${path === '/' ? '' : path}/`))) return null;
    return kind === 'media'
      ? 'Your photos and videos are in this folder now. Open another folder, or make a new one here.'
      : 'Your database is in this folder now. Open another folder, or make a new one here.';
  };
  const pickerStart = (kind: MoveKind) => {
    const suggestion = kind === 'database' ? usage?.suggestions?.database : kind === 'thumbs' ? usage?.suggestions?.thumbs : null;
    if (suggestion?.status === 'found' || suggestion?.status === 'too_full') return suggestion.drive.base;
    const current = kind === 'media' ? usage?.media.path : kind === 'database' ? usage?.database.path : usage?.thumbnails.path;
    return current ? current.slice(0, current.lastIndexOf('/')) || '/' : '/mnt';
  };

  async function choose(kind: MoveKind) {
    picking = kind;
    if (!browses(kind)) {
      await tick();
      rootDialog?.showModal();
    }
  }
  /** Which open() the dialog belongs to: a review answered after its dialog closed is never shown in another. */
  let opened = 0;
  async function open(kind: MoveKind, path?: string, from?: string, exact = kind === 'thumbs' && browses(kind), fresh = false) {
    const request = ++opened;
    picking = null;
    rootDialog?.close();
    if (review) keys.delete(review.id);
    moving = { kind, path, from, exact, fresh };
    review = null;
    reviewError = '';
    accepted = false;
    await tick();
    if (!dialog?.open) dialog?.showModal();
    try {
      const route = ROUTES[kind].review;
      const answer = await api(
        route,
        // FL-1784: a browsed thumbnails folder is used as it is; a saved root still gets a folder of Manager's own inside it.
        // FL-2152: starting fresh, the review measures only the files that can't be made again.
        kind === 'rebuild' ? {} : kind === 'database' ? { databaseRoot: path } : kind === 'thumbs' ? { root: path, ...(exact && { exact: true }), ...(fresh && { fresh: true }) } : { root: path },
      );
      if (request === opened) review = answer;
    } catch (e) {
      if (request === opened)
        reviewError = readable(e instanceof Error ? e.message : 'request_failed', (e as { detail?: string }).detail);
    }
  }
  /** FL-2152: copy the thumbnails, or start fresh: the same folder is reviewed again the chosen way. */
  function chooseFresh(fresh: boolean) {
    if (moving?.kind === 'thumbs' && !starting && moving.fresh !== fresh) void open('thumbs', moving.path, moving.from, moving.exact, fresh);
  }
  $effect(() => {
    const retry = freshRetry;
    if (retry)
      untrack(() => {
        retried();
        void open('thumbs', retry.root, retry.from, retry.exact, true);
      });
  });
  /** A start retried after a lost response sends the same key, so Manager returns the operation it started. */
  const keys = new Map<string, string>();
  function close() {
    if (starting) return;
    if (review) keys.delete(review.id);
    opened++;
    dialog?.close();
    moving = null;
    review = null;
  }
  async function confirm() {
    if (!moving || !review || starting) return;
    starting = true;
    reviewError = '';
    try {
      const { id } = await api(ROUTES[moving.kind].start, { id: review.id, key: startKey(keys, review.id) });
      keys.delete(review.id);
      dialog?.close();
      moving = null;
      review = null;
      started(id);
    } catch (e) {
      reviewError = readable(e instanceof Error ? e.message : 'request_failed', (e as { detail?: string }).detail);
    } finally {
      starting = false;
    }
  }
  /** What the review measured, in the prototype's words. */
  const size = (kind: MoveKind, value: any) => {
    if (kind === 'thumbs' && value.fresh) {
      const copied = value.files ? `${value.files.toLocaleString()} ${value.files === 1 ? 'file' : 'files'} · ${amount(value.bytes)} to copy` : 'Nothing to copy';
      return value.assets == null ? copied : `${copied} · ${value.assets.toLocaleString()} thumbnails to make again`;
    }
    if (kind === 'thumbs') return value.same ? `${value.files.toLocaleString()} files already here · nothing to copy` : `${value.files.toLocaleString()} files · ${amount(value.bytes)} to copy`;
    if (kind === 'database') return `${amount(value.databaseBytes)} to copy`;
    if (kind === 'rebuild') return value.assets == null ? '' : `${value.assets.toLocaleString()} thumbnails to make again`;
    return `${amount(value.bytes)} to copy`;
  };
  const waitsForPause = (kind: MoveKind) => (kind === 'media' || kind === 'thumbs') && review && review.available === false;
</script>

{#snippet choice(checked: boolean, change: () => void, icon: string, title: string, body: string)}
  <label class="st-choice" class:checked><input type="radio" name="sp-thumbs-move" {checked} disabled={starting} onchange={change}/><span class="st-choice-head"><span class="st-choice-icon"><Icon name={icon}/></span><strong>{title}</strong><span class="st-choice-mark" aria-hidden="true"><Icon name="mdi-check"/></span></span><span class="st-choice-body">{body}</span></label>
{/snippet}

{#snippet hint(path: string | null | undefined)}
  <DriveLine {path} {drives} low={low(path)} unmeasurable={unmeasurable(path)} />
{/snippet}

{#snippet suggestion(kind: MoveKind, value: Suggestion | null | undefined)}
  {#if value?.status === 'found'}
    <DriveSuggestion suggestion={value} action={`Move to ${value.drive.name}…`} {disabled} use={() => open(kind, value.folder)} />
  {:else}
    <DriveSuggestion suggestion={value} action="" use={() => {}} />
  {/if}
{/snippet}

{#snippet place(icon: string, title: string, path: string | null | undefined, usedText: string, note: string, problem: boolean, advice: any, actions: any)}
  <li class="sp-place" data-status={problem ? 'problem' : undefined}>
    <span class="sp-mark" class:neutral={!problem}><Icon name={problem ? 'alert-circle' : icon} /></span>
    <div class="sp-body">
      <h2>{title}</h2>
      {#if path}<p>{path}</p>{/if}
      {@render hint(path)}
      {#if usedText}<p>{usedText}</p>{/if}
      {#if note}<p>{note}</p>{/if}
      {@render advice?.()}
      <div class="sp-actions">{@render actions()}</div>
    </div>
  </li>
{/snippet}

<div class="page-heading sp-heading"><div class="spread"><h1 tabindex="-1">Storage</h1></div><p>Where your library keeps its data. Move any of it to another drive when you need to.</p></div>
{#if loadError && !usage}
  <div class="notice warning" role="alert"><Icon name="warning" /><div class="grow"><strong>{loadError}</strong></div><button class="button quiet" onclick={load}>Try again</button></div>
{:else if usage}
  {#if driveRows.length}
    <section class="sp-drives" aria-labelledby="sp-drives-title">
      <h2 id="sp-drives-title">Drives</h2>
      {#each driveRows as row (row.drive.path)}
        <div class="sp-drive-row">
          <div class="sp-drive-head">
            <strong><Icon name={row.drive.speed === 'fast' ? 'bolt' : 'harddisk'} />{row.drive.label}</strong>
            <span>{row.drive.freeBytes !== null ? `${gigabytes(row.drive.freeBytes)} free` : 'Free space unknown'}{row.total ? ` of ${gigabytes(row.total)}` : ''}</span>
          </div>
          {#if row.share !== null}<span class="sp-meter" aria-label="{row.share}% used"><span style="width: {row.share}%" class:warn={row.share >= 90}></span></span>{/if}
          <p>{row.parts.length ? row.parts.map((p) => (p.bytes ? `${p.name} ${gigabytes(p.bytes)}` : p.name)).join(' · ') : 'Nothing of Frameleaf’s is here yet.'}</p>
        </div>
      {/each}
    </section>
  {/if}
  <ul class="sp-places" aria-label="Where your library keeps its data">
    {#snippet mediaActions()}<button type="button" class="button quiet" {disabled} onclick={() => choose('media')}>Move…</button>{/snippet}
    {@render place('images', 'Photos and videos', usage.media.path, used(usage.media.bytes), '', false, null, mediaActions)}

    {#snippet databaseAdvice()}{@render suggestion('database', usage!.suggestions?.database)}{/snippet}
    {#snippet databaseActions()}<button type="button" class="button quiet" {disabled} onclick={() => choose('database')}>{usage!.suggestions?.database?.status === 'found' ? 'Choose another folder…' : 'Move…'}</button>{/snippet}
    {@render place('database-outline', 'Database', usage.database.path, used(usage.database.bytes), '', false, databaseAdvice, databaseActions)}

    {#if view === 'missing'}
      {#snippet missingActions()}
        <button type="button" class="button quiet" disabled={checking} onclick={load}>{checking ? 'Checking…' : 'Check again'}</button>
        <button type="button" class="button quiet" {disabled} onclick={() => open('rebuild')}>Put back with your photos…</button>
      {/snippet}
      {@render place('image-outline', 'The thumbnail drive isn’t connected', usage.thumbnails.path, '', 'Frameleaf can’t start without it. Your photos are safe. Connect the drive and check again, or put thumbnails back with your photos and make them again. Developed versions, restorations and creator pictures on that drive can’t be made again.', true, null, missingActions)}
    {:else if view === 'fast'}
      {#snippet fastActions()}<button type="button" class="button quiet" {disabled} onclick={() => choose('thumbs')}>Change folder…</button>{/snippet}
      {@render place('image-outline', 'Thumbnails', usage.thumbnails.path, used(usage.thumbnails.bytes), 'If this drive fails, Frameleaf can make new thumbnails from your photos, but not the developed versions, restorations and creator pictures kept with them.', false, null, fastActions)}
    {:else}
      {@const direct = usage.thumbnails.direct}
      {#snippet thumbsAdvice()}
        {#if direct}
          <div class="st-suggest"><Icon name="bulb" /><div><strong>Your thumbnails are all on {direct.drive}</strong><p>Frameleaf reaches them through the {direct.share} share, which is slower than the drive itself. It can use {direct.path} instead, with nothing to copy.</p></div><button type="button" class="button" {disabled} onclick={() => open('thumbs', direct.path, usage!.thumbnails.path ?? undefined, true)}>Use {direct.drive} directly…</button></div>
        {:else}{@render suggestion('thumbs', usage!.suggestions?.thumbs)}{/if}
      {/snippet}
      {#snippet thumbsActions()}<button type="button" class="button quiet" {disabled} onclick={() => choose('thumbs')}>{direct || usage!.suggestions?.thumbs?.status === 'found' ? 'Choose another folder…' : 'Change folder…'}</button>{/snippet}
      {@render place('image-outline', 'Thumbnails', usage.thumbnails.path ?? usage.media.path, used(usage.thumbnails.bytes, ', with your photos and videos'), '', false, thumbsAdvice, thumbsActions)}
    {/if}
  </ul>
  <section class="sp-also" aria-labelledby="sp-also-title">
    <h2 id="sp-also-title">Also on This Server</h2>
    {#if backupRoot}
      <div class="sp-also-row"><Icon name="shield" /><div><strong>Recovery points</strong><p>{backupRoot}</p>{@render hint(backupRoot)}<p>Encrypted copies of the database. Your photos aren’t copied here.</p></div><button type="button" class="button quiet" onclick={() => goTo('backups')}>Recovery points</button></div>
    {/if}
    <div class="sp-also-row"><Icon name="cpu" /><div><strong>Downloaded models</strong><p>Kept by Docker on this server</p><p>Faces and smart search download these once and keep them between updates.</p></div></div>
    <div class="sp-also-row"><Icon name="folder" /><div>
      <strong>Extra folders</strong>
      {#if extraFolders.length}
        {#each extraFolders as folder (folder.container + folder.source)}<p>{folder.source} · {folder.readOnly ? 'Frameleaf can read it' : 'Frameleaf can read and change it'}</p>{/each}
      {:else}<p>None. Add folders Frameleaf can read, such as an old archive or a camera-card folder, on Containers.</p>{/if}
    </div><button type="button" class="button quiet" onclick={() => goTo('containers')}>Containers</button></div>
  </section>
{/if}

{#if picking && browses(picking)}
  <FolderPicker
    title={MOVES[picking].pick ?? ''}
    start={pickerStart(picking)}
    {api}
    issue={picking === 'media' ? (path: string) => holdsCurrent(path, 'media') : picking === 'thumbs' ? thumbsIssue : (path: string) => fastFolderIssue(path, folders!, 'database') ?? holdsCurrent(path, 'database')}
    note={picking === 'thumbs' ? thumbsNote : undefined}
    use={(path: string) => open(picking!, path, picking === 'thumbs' ? (usage?.thumbnails.path ?? undefined) : undefined)}
    close={() => (picking = null)}
  />
{:else if picking}
  <dialog class="folder-picker" bind:this={rootDialog} aria-label={MOVES[picking].pick} oncancel={(event) => { event.preventDefault(); rootDialog?.close(); picking = null; }}>
    <h2>{MOVES[picking].pick}</h2>
    <ul class="folder-list">
      {#each roots as root (root)}<li><button type="button" onclick={() => open(picking!, root)}><Icon name="folder" /><span>{root}</span></button></li>{/each}
      {#if !roots.length}<li class="folder-empty">No other drive is mounted into Manager. Add one to Manager’s folders first.</li>{/if}
    </ul>
    <div class="actions folder-actions"><button type="button" class="button quiet" onclick={() => { rootDialog?.close(); picking = null; }}>Cancel</button></div>
  </dialog>
{/if}

{#if moving}
  {@const move = MOVES[moving.kind]}
  <dialog class="sp-move" bind:this={dialog} aria-label={move.title} oncancel={(event) => { event.preventDefault(); close(); }}>
    <header><h2>{move.title}</h2></header>
    {#if moving.path}
      {@const drive = driveHint(moving.path, drives)}
      <dl class="sp-facts">{#if moving.from}<div><dt>Now</dt><dd>{moving.from}</dd></div>{/if}<div><dt>{moving.kind === 'thumbs' ? 'New folder' : 'Chosen folder'}</dt><dd>{moving.path}</dd></div>{#if drive}<div><dt>Drive</dt><dd>{drive.text}</dd></div>{/if}</dl>
    {/if}
    {#if moving.kind === 'thumbs' && !review?.same}
      <div class="st-choices sp-move-choices" role="radiogroup" aria-label="How to move thumbnails">
        {@render choice(!moving.fresh, () => chooseFresh(false), 'mdi-copy', 'Copy thumbnails', 'Every thumbnail is ready as soon as Frameleaf starts.')}
        {@render choice(!!moving.fresh, () => chooseFresh(true), 'refresh', 'Start fresh', 'Frameleaf makes new thumbnails from your photos. Only files it can’t make again are copied.')}
      </div>
    {/if}
    {#if review}
      {@const measured = size(moving.kind, review)}
      {#if measured}<strong class="sp-move-size">{measured}</strong>{/if}
    {:else if !reviewError}
      <strong class="sp-move-size checking">Checking the folder…</strong>
    {/if}
    <div class="sp-move-notes">{#each moving.kind === 'thumbs' && moving.fresh ? FRESH_NOTES : moving.kind === 'thumbs' && review?.same ? SAME_FOLDER_NOTES : move.notes as note (note)}<p>{note}</p>{/each}</div>
    {#if moving.path && (moving.kind === 'media' || moving.kind === 'database')}
      <p class="sp-move-problem" role="note"><Icon name="info-outline" /><span>{OWN_FOLDER_NOTE}</span></p>
    {/if}
    {#if review?.missingFiles}
      <p class="sp-move-problem" role="status"><Icon name="info-outline" /><span>{review.missingFiles.toLocaleString()} of the files in your thumbnails folder aren’t in this one: they are on another drive. Frameleaf can make missing thumbnails again, but not versions developed in another app, restorations or creator pictures. If you have any, move all the files to this drive first.</span></p>
    {/if}
    {#if review?.networkShare}
      <p class="sp-move-problem" role="status"><Icon name="info-outline" /><span>{NETWORK_SHARE_NOTE}</span></p>
    {/if}
    {#if waitsForPause(moving.kind)}
      <p class="sp-move-problem" role="status"><Icon name="info-outline" /><span>This server can’t yet confirm that uploads and background work have stopped, so moving isn’t available. Nothing was stopped or moved.</span></p>
    {/if}
    {#if reviewError}<p class="sp-move-problem" role="alert"><Icon name="info-outline" /><span>{reviewError}</span></p>{/if}
    {#if move.accept}
      <label class="sp-check"><input type="checkbox" bind:checked={accepted} />{move.accept}</label>
    {/if}
    <footer>
      <button type="button" class="button quiet" disabled={starting} onclick={close}>Cancel</button>
      <button type="button" class="button primary" disabled={disabled || starting || !review || waitsForPause(moving.kind)} onclick={() => { if (!blocked(() => [[move.accept && !accepted, '.sp-check', 'Check the box to continue.']])) void confirm(); }}>{moving.kind === 'thumbs' && moving.fresh ? 'Start fresh' : move.confirm}</button>
    </footer>
  </dialog>
{/if}

<style>
  /* FL-2152: copy or start fresh, in the thumbnails move review (frameleaf-prototype .mgs-move-choices). */
  .sp-move-choices { margin: 4px 0 14px; }
  .sp-drives, .sp-also { display: grid; max-width: 820px; margin: 0 0 16px; border: 1px solid var(--border); border-radius: 12px; background: var(--panel); font-size: 14px; line-height: 1.5; }
  .sp-also { margin: 16px 0 0; }
  .sp-drives h2, .sp-also h2 { padding: 18px 20px 6px; font-size: 16px; }
  .sp-drive-row { display: grid; gap: 6px; padding: 14px 20px; border-top: 1px solid var(--border); }
  .sp-drive-row:first-of-type { border-top: 0; }
  .sp-drive-head { display: flex; flex-wrap: wrap; gap: 4px 16px; justify-content: space-between; align-items: center; }
  .sp-drive-head strong { display: inline-flex; gap: 8px; align-items: center; font-weight: 500; }
  .sp-drive-head strong :global(svg) { width: 16px; height: 16px; color: var(--muted); }
  .sp-drive-head span, .sp-drive-row p, .sp-also-row p { color: var(--muted); font-size: 13px; }
  .sp-meter { display: block; height: 6px; border-radius: 6px; background: var(--raised); overflow: hidden; }
  .sp-meter > span { display: block; height: 100%; background: var(--accent); }
  .sp-meter > span.warn { background: var(--amber); }
  .sp-also-row { display: grid; grid-template-columns: 20px minmax(0, 1fr) auto; gap: 14px; align-items: start; padding: 14px 20px; border-top: 1px solid var(--border); }
  .sp-also-row:first-of-type { border-top: 0; }
  .sp-also-row > :global(svg) { width: 18px; height: 18px; margin-top: 2px; color: var(--muted); }
  .sp-also-row strong { font-weight: 500; }
  .sp-also-row p { overflow-wrap: anywhere; }
  @media (max-width: 720px) {
    .sp-also-row { grid-template-columns: 20px minmax(0, 1fr); }
    .sp-also-row > .button { grid-column: 2; justify-self: start; }
  }
  /* FL-1323: Manager's Storage page, measured from the prototype (frameleaf-prototype manager-setup.css .mgs-issue,
     .mgs-drive, .mgs-suggest, .mgs-move; accounts-libraries.css .resource-dialog; first-run-setup.css .frs-facts). */
  /* The prototype's heading (first-run-setup.css .frs-head), as FL-1317 gives the setup screens. */
  .sp-places {
    font-size: 14px;
    line-height: 1.5;
    display: grid;
    gap: 12px;
    max-width: 820px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .sp-place {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: 16px;
    padding: 20px;
    border: 1px solid var(--border);
    border-radius: 12px;
    background: var(--panel);
  }
  .sp-mark {
    display: grid;
    place-items: center;
    width: 36px;
    height: 36px;
    border-radius: 50%;
    color: var(--red);
    background: color-mix(in srgb, var(--red) 14%, transparent);
  }
  .sp-mark.neutral {
    color: var(--muted);
    background: var(--raised);
  }
  .sp-mark :global(svg) {
    width: 20px;
    height: 20px;
  }
  .sp-body {
    display: grid;
    gap: 8px;
    justify-items: start;
    min-width: 0;
  }
  .sp-body h2 {
    margin: 0;
    font-size: 14px;
    font-weight: 600;
    line-height: 1.5;
    letter-spacing: -0.2px;
    text-wrap: balance;
  }
  .sp-body > p {
    margin: 0;
    color: var(--muted);
    font-size: 14px;
    line-height: 1.5;
    overflow-wrap: anywhere;
  }
  /* The drive line and suggestion are FL-1321's shared .st-drive and .st-suggest (style.css); here they fill the row. */
  .sp-body > :global(.st-suggest),
  .sp-body > :global(.st-suggest-note) {
    width: 100%;
  }
  .sp-move-problem {
    display: flex;
    gap: 8px;
    align-items: flex-start;
    width: 100%;
    margin: 0;
    color: var(--muted);
    font-size: 13px;
    line-height: 1.5;
  }
  .sp-move-problem :global(svg) {
    width: 16px;
    height: 16px;
    margin-top: 2px;
  }
  .sp-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .sp-actions .button {
    margin-top: 8px;
  }
  .sp-place .button,
  .sp-move .button {
    width: auto;
    min-height: 36px;
    padding: 7px 11px;
    border-radius: 8px;
    background: var(--raised);
    font-weight: 400;
    line-height: 1.5;
  }
  .sp-place .button {
    font-size: 14px;
  }
  .sp-body :global(.st-suggest .button) {
    line-height: 1.5;
  }
  .sp-move {
    font-size: 14px;
    line-height: 1.5;
    width: min(620px, calc(100vw - 32px));
    max-width: none;
    padding: 24px;
    border-radius: 12px;
  }
  .sp-move header {
    margin-bottom: 24px;
  }
  .sp-move h2 {
    margin: 0;
    font-size: 20px;
    font-weight: 600;
    line-height: 1.5;
    letter-spacing: -0.4px;
    text-wrap: balance;
  }
  .sp-facts {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
    gap: 10px 16px;
    margin: 0;
    padding: 19px 0;
    border-bottom: 1px solid var(--border);
    color: var(--muted);
    font-size: 13px;
  }
  .sp-facts dt {
    color: var(--muted);
    font-size: 13px;
    line-height: 1.5;
  }
  .sp-facts dd {
    margin: 0;
    color: var(--text);
    font-size: 14px;
    font-weight: 600;
    line-height: 1.5;
    overflow-wrap: anywhere;
  }
  .sp-move-size {
    display: block;
    margin: 12px 0;
    font-size: 14px;
    line-height: 1.5;
  }
  .sp-move-size.checking {
    color: var(--muted);
    font-weight: 400;
  }
  .sp-move-notes {
    display: grid;
    gap: 8px;
  }
  .sp-move-notes p {
    margin: 0;
    font-size: 14px;
    line-height: 1.6;
  }
  .sp-move-problem {
    margin-top: 16px;
  }
  .sp-check {
    display: flex;
    gap: 10px;
    align-items: flex-start;
    margin-top: 16px;
    color: var(--muted);
    font-size: 13px;
    line-height: 1.5;
  }
  .sp-check input {
    width: auto;
    flex-shrink: 0;
    margin-top: 3px;
    accent-color: var(--accent);
  }
  .sp-move footer {
    display: flex;
    justify-content: flex-end;
    gap: 10px;
    margin-top: 28px;
    padding-top: 20px;
    border-top: 1px solid var(--border);
  }
  .sp-move footer .button {
    font-size: 14px;
  }
  .sp-move footer .button.primary {
    background: var(--accent);
    font-weight: 600;
  }
  /* Phones: 44px touch targets, as across the prototype. */
  @media (max-width: 700px) {
    .sp-place .button,
    .sp-move .button,
    .sp-body :global(.st-suggest .button) {
      min-height: 44px;
    }
  }
  @media (max-width: 640px) {
    .sp-place {
      gap: 12px;
      padding: 16px;
    }
  }
  @media (max-width: 540px) {
    .sp-move {
      padding: 18px;
    }
  }
</style>
