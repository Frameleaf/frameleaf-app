<script lang="ts">
  import { onMount } from 'svelte';
  import Icon from './Icon.svelte';
  import { blocked, type Need } from './point';
  import { readable } from './presentation';
  let {
    title,
    start,
    api,
    issue = () => null,
    note = () => null,
    use,
    close,
  }: {
    title: string;
    start: string;
    api: (path: string, body?: unknown) => Promise<any>;
    /** Why Manager would refuse this folder. Only for folders Manager itself refuses; anything else is a `note`. */
    issue?: (path: string) => string | null;
    /** Something worth knowing about a folder that doesn't stop it being used. */
    note?: (path: string) => string | null;
    use: (path: string) => void;
    close: () => void;
  } = $props();
  let dialog = $state<HTMLDialogElement>(),
    field = $state<HTMLInputElement>(),
    // The path as typed or pasted; Enter opens it. Otherwise it follows the open folder.
    typed = $state(''),
    listing = $state<{ path: string; parent: string | null; folders: { name: string; path: string }[]; truncated: boolean } | null>(null),
    error = $state(''),
    loading = $state(true);
  let latest = 0;
  async function open(path: string, asTyped = false) {
    const request = ++latest;
    error = '';
    loading = true;
    try {
      const answer = await api('folders', { path });
      if (request === latest) {
        listing = answer;
        // FL-1870: a typed folder that isn't there opens the nearest one that is. The typed text stays, so
        // "Use this folder" stays off and nobody picks the parent by mistake.
        if (asTyped && answer.path !== (path.replace(/\/+$/, '') || '/')) {
          error = 'That folder doesn’t exist yet. This is the nearest one that does: make the new folder here, or check the path.';
        } else {
          typed = answer.path;
        }
      }
    } catch (e) {
      if (request === latest) error = readable(e instanceof Error ? e.message : 'storage_volume_missing');
    } finally {
      if (request === latest) loading = false;
    }
  }
  onMount(() => {
    typed = start;
    dialog?.showModal();
    // Owner rule: a picker opens with the cursor in its field, never on Cancel.
    field?.focus();
    void open(start);
  });
  const problem = $derived(listing ? issue(listing.path) : null);
  const remark = $derived(listing && !problem ? note(listing.path) : null);
  const elsewhere = $derived(!!typed.trim() && typed.trim() !== listing?.path);
  const needs = (): Need[] => [
    [loading, '.folder-picker .folder-list', 'Still opening this folder. Wait a moment.'],
    [!loading && elsewhere, '.folder-picker .folder-path', error ? 'Choose a folder that exists, or make a new one here.' : 'Press Open to go to this folder first.'],
    [!loading && !elsewhere && (error || !listing), '.folder-picker .folder-path', 'This folder couldn’t be opened. Choose another one.'],
    [!loading && !elsewhere && !error && problem, '.folder-picker .folder-list', 'Frameleaf can’t use this folder. Choose another one.'],
    [!loading && !elsewhere && listing?.path === '/', '.folder-picker .folder-list', 'Choose a drive, then a folder on it.'],
  ];
  let naming = $state(false),
    name = $state(''),
    creating = $state(false);
  async function make() {
    if (!listing || !name.trim() || creating) return;
    // The same sequence as open(): an answer for a folder since left is dropped, never shown over the one open now.
    const request = ++latest;
    creating = true;
    error = '';
    try {
      const made = await api('create-folder', { path: listing.path, name: name.trim() });
      if (request !== latest) return;
      listing = made;
      typed = made.path;
      naming = false;
      name = '';
    } catch (e) {
      if (request === latest) error = readable(e instanceof Error ? e.message : 'storage_permissions');
    } finally {
      creating = false;
    }
  }
</script>

<dialog bind:this={dialog} class="folder-picker" aria-label={title} oncancel={(event) => { event.preventDefault(); close(); }}>
  <h2>{title}</h2>
  <form class="folder-path" onsubmit={(event) => { event.preventDefault(); event.stopPropagation(); if (typed.trim()) void open(typed.trim(), true); }}>
    <button type="button" class="button quiet" aria-label="Up one folder" disabled={!listing?.parent} onclick={() => open(listing!.parent!)}><Icon name="arrow"/></button>
    <input bind:this={field} bind:value={typed} aria-label="Folder path" placeholder="Type or paste a folder path" autocomplete="off" spellcheck="false" maxlength="4096" />
    {#if elsewhere}<button type="submit" class="button">Open</button>{/if}
    <button type="button" class="button quiet" disabled={!listing || listing.path === '/' || naming} onclick={() => (naming = true)}>New folder</button>
  </form>
  {#if naming}
    <form class="folder-new" onsubmit={(event) => { event.preventDefault(); event.stopPropagation(); void make(); }}>
      <!-- svelte-ignore a11y_autofocus -->
      <input bind:value={name} aria-label="Name of the new folder" placeholder="Folder name" autocomplete="off" spellcheck="false" maxlength="255" autofocus />
      <button type="submit" class="button" disabled={!name.trim() || /[\/\n,:]/.test(name) || creating}>Create</button>
      <button type="button" class="button quiet" onclick={() => { naming = false; name = ''; }}>Cancel</button>
    </form>
  {/if}
  <ul class="folder-list" aria-busy={loading}>
    {#if loading && !listing}<li class="folder-empty folder-opening" role="status"><span class="spinner" aria-hidden="true"></span>Opening…</li>{/if}
    {#each listing?.folders ?? [] as folder (folder.path)}
      <li><button type="button" disabled={loading} onclick={() => open(folder.path)}><Icon name="folder"/><span>{folder.name}</span></button></li>
    {/each}
    {#if listing?.path === '/'}<li class="folder-empty">Choose a drive, then a folder on it.</li>{/if}
    {#if listing && !listing.folders.length}<li class="folder-empty">No folders inside this one. Use it as it is, or make a new folder here.</li>{/if}
    {#if listing?.truncated}<li class="folder-empty">Only the first 500 folders are shown. Type the folder’s path above to open one that isn’t listed.</li>{/if}
  </ul>
  {#if error}<p class="field-error" role="alert">{error}</p>{:else if problem}<p class="folder-note" role="status">{problem}</p>{:else if remark}<p class="folder-note" role="status">{remark}</p>{/if}
  <div class="actions folder-actions">
    <button type="button" class="button quiet" onclick={close}>Cancel</button>
    <button type="button" class="button primary" onclick={() => { if (!blocked(needs)) use(listing!.path); }}>Use this folder</button>
  </div>
</dialog>
