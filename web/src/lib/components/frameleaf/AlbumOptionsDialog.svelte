<script lang="ts">
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import { isOwner } from '$lib/frameleaf/album-directory';
  import { ensureLockedPin, prepareAlbumLock, undoAlbumLocks, type AlbumLock } from '$lib/frameleaf/locked-access';
  import { toastUndo } from '$lib/frameleaf/toast';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { handleUpdateAlbumInfo } from '$lib/services/album.service';
  import { handleError } from '$lib/utils/handle-error';
  import { AlbumKind, AssetOrder, type AlbumResponseDto } from '@frameleaf/sdk';
  import { t } from '$lib/frameleaf/boards-words';

  /**
   * Album, collection and shared space options (FL-53), ported from `OptionsDialog` in
   * `design/frameleaf/template/src/CollectionHeader.jsx`: display order, and whether
   * members may like and comment. Both are fields of `PATCH /albums/{id}` (`order`,
   * `isActivityEnabled`); nothing here is a local preference. The owner can also lock the album
   * (`isLocked`): their items in it, and every item of theirs added later, go into Locked.
   */
  interface Props {
    album: AlbumResponseDto;
    open?: boolean;
    onUpdated: (album: AlbumResponseDto) => void;
  }

  let { album, open = $bindable(false), onUpdated }: Props = $props();

  const groupId = $props.id();

  /** FL-869: Custom is the album's own order; the date order is kept beside it for when Custom is turned off. */
  let order = $state<AssetOrder | 'custom'>(album.isCustomOrder ? 'custom' : (album.order ?? AssetOrder.Desc));
  const canUseCustom = $derived(album.kind === AlbumKind.Album && !album.isSmart);
  let activityEnabled = $state(album.isActivityEnabled);
  let locked = $state(album.isLocked ?? false);
  let holdsScans = $state(album.holdsScans ?? false);
  const owner = $derived(isOwner(album, authManager.user.id));
  const canLock = $derived(owner && (album.kind === AlbumKind.Album || Boolean(album.isLocked)));
  let saving = $state(false);

  $effect(() => {
    if (!open) {
      return;
    }

    order = album.isCustomOrder ? 'custom' : (album.order ?? AssetOrder.Desc);
    activityEnabled = album.isActivityEnabled;
    locked = album.isLocked ?? false;
    holdsScans = album.holdsScans ?? false;
  });

  const customChanged = $derived((order === 'custom') !== Boolean(album.isCustomOrder));

  const undoLocked = async (lock: AlbumLock) => {
    try {
      await undoAlbumLocks([lock]);
    } catch (error) {
      handleError(error, $t('errors.unable_to_update_album_info'));
    }
  };

  const save = async () => {
    saving = true;
    try {
      // FL-2107: locking needs a PIN, or the album's photos could not be opened again
      const locking = locked && !album.isLocked;
      if (locking && !(await ensureLockedPin())) {
        return;
      }
      const lock = locking ? await prepareAlbumLock(album) : undefined;
      const updated = await handleUpdateAlbumInfo(
        album.id,
        {
          ...(order !== 'custom' && { order }),
          ...(customChanged && { isCustomOrder: order === 'custom' }),
          isActivityEnabled: activityEnabled,
          ...(holdsScans !== (album.holdsScans ?? false) && { holdsScans }),
          // Only the owner may send it; unchanged it stays out so editors can still save.
          ...(locked !== (album.isLocked ?? false) && { isLocked: locked }),
        },
        lock ? undefined : { message: $t('frameleaf_album_options_saved') },
      );
      if (updated) {
        if (lock) {
          toastUndo($t('frameleaf_albums_locked', { values: { name: album.albumName || $t('unnamed_album') } }), () =>
            undoLocked(lock),
          );
        }
        onUpdated(updated);
        open = false;
      }
    } catch (error) {
      handleError(error, $t('errors.unable_to_update_album_info'));
    } finally {
      saving = false;
    }
  };
</script>

<Dialog title={$t('frameleaf_album_options_title')} closeLabel={$t('close')} bind:open>
  <div class="options">
    <fieldset>
      <legend>{$t('display_order')}</legend>
      <label>
        <input type="radio" name={`${groupId}-order`} value={AssetOrder.Desc} bind:group={order} />
        <span>{$t('newest_first')}</span>
      </label>
      <label>
        <input type="radio" name={`${groupId}-order`} value={AssetOrder.Asc} bind:group={order} />
        <span>{$t('oldest_first')}</span>
      </label>
      {#if canUseCustom}
        <label>
          <input type="radio" name={`${groupId}-order`} value="custom" bind:group={order} />
          <span>{$t('frameleaf_album_order_custom')}</span>
        </label>
      {/if}
    </fieldset>

    <label class="switch">
      <input type="checkbox" role="switch" bind:checked={activityEnabled} />
      <span class="switch-text">
        <strong>{$t('frameleaf_album_options_activity')}</strong>
        <small>{$t('frameleaf_album_options_activity_description')}</small>
      </span>
    </label>

    {#if album.kind !== 'space'}
      <label class="switch">
        <input type="checkbox" role="switch" bind:checked={holdsScans} />
        <span class="switch-text">
          <strong>{$t('frameleaf_album_options_holds_scans')}</strong>
          <small>{$t('frameleaf_album_options_holds_scans_description')}</small>
        </span>
      </label>
    {/if}

    {#if canLock}
      <label class="switch">
        <input type="checkbox" role="switch" bind:checked={locked} />
        <span class="switch-text">
          <strong>{$t('frameleaf_album_options_locked')}</strong>
          <small>{$t('frameleaf_album_options_locked_description')}</small>
        </span>
      </label>
    {/if}

    <div class="buttons">
      <button type="button" class="fl-control" disabled={saving} onclick={() => (open = false)}>{$t('cancel')}</button>
      <button type="button" class="primary fl-control" disabled={saving} onclick={() => void save()}
        >{$t('save')}</button
      >
    </div>
  </div>
</Dialog>

<style>
  .options {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    margin-block-start: 1rem;
    width: min(28rem, 100%);
  }
  fieldset {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
    border: 0;
    padding: 0;
    margin: 0;
  }
  legend {
    font-size: 0.75rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--fl-muted);
    padding: 0;
    margin-block-end: 0.25rem;
  }
  label {
    display: flex;
    align-items: flex-start;
    gap: 0.5rem;
    color: var(--fl-text);
    font-size: 0.875rem;
    line-height: 1.25rem;
    cursor: pointer;
  }
  /* Kept at its own size beside a long description, and level with the first line of its text. */
  label input {
    flex: none;
    width: 1rem;
    height: 1rem;
    min-width: 0;
    min-height: 0;
    margin: 0.125rem 0 0;
  }
  @media (pointer: coarse) {
    label {
      padding-block: 0.625rem;
    }
  }
  .switch-text {
    display: flex;
    flex-direction: column;
  }
  .switch-text small {
    color: var(--fl-muted);
  }
  .buttons {
    display: flex;
    justify-content: flex-end;
    gap: 0.5rem;
  }
  .buttons button {
    padding: 0 1rem;
    min-height: var(--fl-control-height);
    color: var(--fl-text);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius);
  }
  .buttons .primary {
    background: var(--fl-accent);
    border-color: var(--fl-accent);
    color: var(--fl-accent-text);
  }
  .buttons button:disabled {
    opacity: 0.6;
  }
</style>
