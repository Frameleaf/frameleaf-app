<script lang="ts">
  import ConfirmDialog from '$lib/components/frameleaf/ConfirmDialog.svelte';
  import UserAvatar from '$lib/components/shared-components/UserAvatar.svelte';
  import ListSkeleton from '$lib/components/frameleaf/ListSkeleton.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import {
    AlbumKind,
    AlbumUserRole,
    getPartners,
    PartnerDirection,
    transferAlbum,
    type AlbumResponseDto,
    type UserAvatarColor,
  } from '@frameleaf/sdk';
  import { toastManager } from '@frameleaf/ui';
  import { t } from '$lib/frameleaf/boards-words';

  /**
   * FL-846 "Transfer ownership…" (prototype `TransferAlbumDialog`, AlbumMoveTransfer.jsx): the owner
   * picks someone already in the album or space or, for an album, a partner they share a library
   * with. People are shown by name and picture only, never an address (FL-1743). The new owner can
   * rename, share and delete it; the old owner stays on as an editor. Their photos stay theirs, and
   * Locked photos stay private to whoever owns them, so nothing about the photos themselves changes.
   */
  let {
    album,
    open = $bindable(true),
    onTransferred,
  }: {
    album: AlbumResponseDto;
    open?: boolean;
    /** After the server accepted it, with the new owner's name. */
    onTransferred?: (name: string) => unknown;
  } = $props();

  type Candidate = {
    id: string;
    name: string;
    role: 'editor' | 'viewer' | 'partner';
    avatar: {
      id: string;
      name: string;
      email: string;
      profileImagePath: string;
      avatarColor: UserAvatarColor;
      profileChangedAt: string;
    };
  };

  const me = $derived(authManager.user.id);
  const isSpace = $derived(album.kind === AlbumKind.Space);
  const albumName = $derived(album.albumName || $t('unnamed_album'));

  // The address is left out of the avatar too, so its tooltip and alt text say the name only.
  const avatarOf = (user: Omit<Candidate['avatar'], 'email'> & { email?: string }) => ({ ...user, email: '' });

  const members = $derived<Candidate[]>(
    album.albumUsers
      .filter(({ user }) => user.id !== me)
      .map(({ user, role }) => ({
        id: user.id,
        name: user.name,
        role: role === AlbumUserRole.Viewer ? 'viewer' : 'editor',
        avatar: avatarOf(user),
      })),
  );
  let partners = $state<Candidate[]>([]);
  let loading = $state(false);
  let chosen = $state<string | null>(null);

  const candidates = $derived([
    ...members,
    ...partners.filter(({ id }) => members.every((member) => member.id !== id)),
  ]);
  const target = $derived(candidates.find(({ id }) => id === chosen));

  /** Partners either way round; a shared space only ever goes to one of its members. */
  const loadPartners = async () => {
    if (isSpace) {
      return;
    }
    loading = true;
    try {
      const [sharedBy, sharedWith] = await Promise.all([
        getPartners({ direction: PartnerDirection.SharedBy }),
        getPartners({ direction: PartnerDirection.SharedWith }),
      ]);
      const seen = new Set<string>();
      partners = [...sharedBy, ...sharedWith]
        .filter(({ id }) => id !== me && !seen.has(id) && seen.add(id))
        .map((partner) => ({ id: partner.id, name: partner.name, role: 'partner' as const, avatar: avatarOf(partner) }))
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      // Members can still be chosen; partners are only offered when they can be read.
      partners = [];
    } finally {
      loading = false;
    }
  };

  // Each opening starts with nobody chosen and reads the partners afresh; closing forgets the album.
  let loadedFor = '';
  $effect(() => {
    if (!open) {
      loadedFor = '';
    } else if (loadedFor !== album.id) {
      loadedFor = album.id;
      chosen = null;
      void loadPartners();
    }
  });

  const roleLabel = (role: Candidate['role']) =>
    role === 'partner'
      ? $t('frameleaf_album_transfer_partner')
      : role === 'viewer'
        ? $t('frameleaf_album_role_viewer')
        : $t('frameleaf_album_role_editor');

  const transfer = async () => {
    if (!target) {
      return;
    }
    await transferAlbum({ id: album.id, albumTransferDto: { userId: target.id } });
    eventManager.emit('AlbumUpdate', {
      ...album,
      albumUsers: album.albumUsers.map((albumUser) =>
        albumUser.user.id === me ? { ...albumUser, role: AlbumUserRole.Editor } : albumUser,
      ),
    });
    toastManager.primary($t('frameleaf_album_transfer_done', { values: { name: target.name, album: albumName } }));
    await onTransferred?.(target.name);
  };
</script>

<ConfirmDialog
  bind:open
  title={$t('frameleaf_album_transfer_title', { values: { name: albumName } })}
  confirmText={target
    ? $t('frameleaf_album_transfer_confirm_named', { values: { name: target.name } })
    : $t('frameleaf_album_transfer')}
  disabled={!target}
  onConfirm={transfer}
>
  {#snippet prompt()}
    {#if candidates.length > 0}
      <div class="list" role="radiogroup" aria-label={$t('frameleaf_album_transfer_new_owner')}>
        {#each candidates as candidate (candidate.id)}
          <label class="row">
            <input
              type="radio"
              name="album-transfer-owner"
              value={candidate.id}
              checked={chosen === candidate.id}
              onchange={() => (chosen = candidate.id)}
            />
            <span class="avatar" aria-hidden="true"><UserAvatar user={candidate.avatar} size="sm" noTitle /></span>
            <span class="name">{candidate.name}</span>
            <small>{roleLabel(candidate.role)}</small>
          </label>
        {/each}
      </div>
    {:else if loading}
      <ListSkeleton rows={2} />
    {:else}
      <p class="empty">
        {isSpace ? $t('frameleaf_album_transfer_none_space') : $t('frameleaf_album_transfer_none_album')}
      </p>
    {/if}
    <p class="summary" aria-live="polite">
      {target
        ? $t('frameleaf_album_transfer_summary_named', {
            values: { name: target.name, kind: isSpace ? 'space' : 'album' },
          })
        : $t('frameleaf_album_transfer_summary', { values: { kind: isSpace ? 'space' : 'album' } })}
    </p>
  {/snippet}
</ConfirmDialog>

<style>
  .list {
    display: grid;
    gap: var(--fl-space-1);
    max-height: min(40dvh, 18rem);
    overflow: auto;
    padding: var(--fl-space-1);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius);
  }
  .row {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    min-height: 48px;
    padding: var(--fl-space-1) var(--fl-space-3);
    border-radius: var(--fl-radius);
    cursor: pointer;
  }
  .row:hover,
  .row:has(input:checked) {
    background: var(--fl-raised);
  }
  .row:has(input:focus-visible) {
    outline: 2px solid var(--fl-accent);
    outline-offset: -2px;
  }
  .row input {
    flex-shrink: 0;
    width: 18px;
    height: 18px;
    margin: 0;
    accent-color: var(--fl-accent);
  }
  .avatar {
    display: inline-flex;
    flex-shrink: 0;
  }
  .name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  small {
    flex-shrink: 0;
    color: var(--fl-muted);
    font-size: 0.75rem;
  }
  .empty,
  .summary {
    margin: 0;
    color: var(--fl-muted);
    font-size: 0.8125rem;
  }
  .summary {
    margin-top: var(--fl-space-3);
  }
</style>
