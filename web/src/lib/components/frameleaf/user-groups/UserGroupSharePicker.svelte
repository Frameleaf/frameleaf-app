<script lang="ts">
  /**
   * "Your groups" in an album's share sheet and a space's invite panel (FL-805, prototype `ShareSheet` in
   * Household.jsx; API FL-777). Only groups the person sharing is in are offered (`GET /user-groups`),
   * except to an administrator, who may share with any group (FL-2253: `requireGroupShare` on the server),
   * so they get every group (`GET /admin/user-groups`). Groups are offered as chips with how many people each has; a group already sharing the album is left out. A chosen
   * chip carries its own role (Viewer, or Contributor: the album role `editor`) and a remove button,
   * and "Share with Family" shares with every chosen group. Every member gets access, people who join
   * the group later too; a space sends each of them an invitation.
   *
   * `query` is the sheet's own search: groups are matched by name as people are.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import Skeleton from '$lib/components/frameleaf/Skeleton.svelte';
  import UserGroupMark from '$lib/components/frameleaf/user-groups/UserGroupMark.svelte';
  import {
    GROUP_ROLES,
    groupRoleHelp,
    groupRoleLabel,
    type GroupRole,
  } from '$lib/components/frameleaf/user-groups/user-groups';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { handleError } from '$lib/utils/handle-error';
  import {
    UserGroupRole,
    getAllUserGroupsAdmin,
    getMyUserGroups,
    shareAlbumWithUserGroup,
    type UserGroupResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiAccountMultiplePlusOutline, mdiCheckCircleOutline, mdiClose } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  let {
    albumId,
    isSpace = false,
    sharedGroupIds = [],
    accessUserIds = [],
    query = '',
    onChanged,
  }: {
    albumId: string;
    isSpace?: boolean;
    /** Groups the album is already shared with. */
    sharedGroupIds?: string[];
    /** FL-2315: people who already have the album, or an invitation to the space. */
    accessUserIds?: string[];
    query?: string;
    onChanged: () => Promise<void> | void;
  } = $props();

  let groups = $state<UserGroupResponseDto[]>([]);
  let phase = $state<'loading' | 'ready' | 'error'>('loading');
  let chosen = $state<{ id: string; role: GroupRole }[]>([]);
  let busy = $state(false);
  let said = $state('');
  const headingId = $props.id();

  /** The server's rule: an administrator can share with any group, anyone else only with their own. */
  const isAdmin = $derived(!!authManager.user?.isAdmin);

  const load = async () => {
    phase = 'loading';
    try {
      groups = (await (isAdmin ? getAllUserGroupsAdmin() : getMyUserGroups())) ?? [];
      phase = 'ready';
    } catch {
      phase = 'error';
    }
  };
  onMount(() => void load());

  const needle = $derived(query.trim().toLowerCase());
  const isChosen = (id: string) => chosen.some((item) => item.id === id);
  const offered = $derived(
    groups.filter(
      (group) =>
        !sharedGroupIds.includes(group.id) &&
        !isChosen(group.id) &&
        (!needle || group.name.toLowerCase().includes(needle)),
    ),
  );
  const picked = $derived(
    chosen.flatMap((item) => {
      const group = groups.find(({ id }) => id === item.id);
      return group && !sharedGroupIds.includes(group.id) ? [{ ...item, group }] : [];
    }),
  );

  const choose = (id: string) => {
    said = '';
    chosen = [...chosen, { id, role: UserGroupRole.Viewer }];
  };
  const unchoose = (id: string) => {
    chosen = chosen.filter((item) => item.id !== id);
  };
  const setRole = (id: string, role: GroupRole) => {
    chosen = chosen.map((item) => (item.id === id ? { ...item, role } : item));
  };

  /**
   * Who sharing with the group adds: everyone in it but the person sharing, who has the album already. FL-2315: and
   * but those who had it (or an invitation) before, whom the share leaves as they were.
   */
  const newIn = (group: UserGroupResponseDto, had: Set<string>) =>
    group.members.filter(({ id }) => id !== authManager.user?.id && !had.has(id)).length;

  const share = async () => {
    const work = [...picked];
    if (work.length === 0) {
      return;
    }
    busy = true;
    const done: string[] = [];
    const had = new Set(accessUserIds);
    try {
      for (const { group, role } of work) {
        await shareAlbumWithUserGroup({ id: group.id, albumId, userGroupAlbumDto: { role } });
        done.push(group.id);
        const count = newIn(group, had);
        for (const { id } of group.members) {
          had.add(id);
        }
        said = isSpace
          ? $t('user_group_share_added_space', { values: { group: group.name, count } })
          : $t('user_group_share_added_album', { values: { group: group.name, count } });
      }
    } catch (error) {
      handleError(error, $t('user_group_save_error'));
    } finally {
      chosen = chosen.filter((item) => !done.includes(item.id));
      busy = false;
    }
    if (done.length > 0) {
      try {
        await onChanged();
      } catch {
        // the change is saved; the next read of the album shows it
      }
    }
  };
</script>

<section class="groups" aria-labelledby="{headingId}-title">
  {#if picked.length > 0}
    <div class="chips" role="group" aria-label={$t('user_group_share_chosen')}>
      {#each picked as item (item.id)}
        <span class="chip is-on">
          <UserGroupMark name={item.group.name} color={item.group.color} size={30} />
          <strong>{item.group.name}</strong>
          <label>
            <span class="sr-only">{$t('user_group_share_role_for', { values: { name: item.group.name } })}</span>
            <select
              value={item.role}
              disabled={busy}
              onchange={(event) => setRole(item.id, event.currentTarget.value as GroupRole)}
            >
              {#each GROUP_ROLES as role (role)}
                <option value={role}>{groupRoleLabel($t, role)}</option>
              {/each}
            </select>
          </label>
          <button
            type="button"
            class="chip-remove"
            disabled={busy}
            aria-label={$t('user_group_share_dont_add', { values: { name: item.group.name } })}
            title={$t('user_group_share_dont_add', { values: { name: item.group.name } })}
            onclick={() => unchoose(item.id)}
          >
            <Icon icon={mdiClose} size="16" aria-hidden />
          </button>
        </span>
      {/each}
    </div>
    <p class="lead">{groupRoleHelp($t, picked.at(-1)!.role)}</p>
    <div class="share-row">
      <Button variant="primary" disabled={busy} onclick={() => void share()}>
        <Icon icon={mdiAccountMultiplePlusOutline} size="16" aria-hidden />
        {picked.length === 1
          ? $t('user_group_share_action_one', { values: { group: picked[0].group.name } })
          : $t('user_group_share_action_many', { values: { count: picked.length } })}
      </Button>
    </div>
  {/if}

  <h3 id="{headingId}-title">{$t('user_group_share_groups')}</h3>
  {#if phase === 'loading'}
    <div class="chips" role="status" aria-label={$t('user_group_share_loading')}>
      {#each [120, 150, 96] as width (width)}
        <Skeleton variant="block" width="{width}px" height="40px" />
      {/each}
    </div>
  {:else if phase === 'error'}
    <InlineError message={$t('user_group_share_error')} onRetry={() => void load()} compact />
  {:else if groups.length === 0}
    <p class="lead">{isAdmin ? $t('user_group_share_no_groups_admin') : $t('user_group_share_no_groups')}</p>
  {:else}
    <p class="lead">{isAdmin ? $t('user_group_share_groups_lead_admin') : $t('user_group_share_groups_lead')}</p>
    {#if offered.length > 0}
      <div class="chips">
        {#each offered as group (group.id)}
          <button type="button" class="chip" disabled={busy} onclick={() => choose(group.id)}>
            <UserGroupMark name={group.name} color={group.color} size={30} />
            {group.name}
            <small>{group.members.length}</small>
          </button>
        {/each}
      </div>
    {/if}
  {/if}

  {#if said}
    <p class="said" role="status">
      <Icon icon={mdiCheckCircleOutline} size="16" aria-hidden />
      {said}
    </p>
  {/if}
</section>

<style>
  .groups {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-3);
  }
  h3 {
    margin: var(--fl-space-2) 0 0;
    color: var(--fl-muted);
    font-size: 0.75rem;
    font-weight: 600;
    letter-spacing: 0.01em;
  }
  .lead {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
  }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: 40px;
    padding: var(--fl-space-1) var(--fl-space-3) var(--fl-space-1) var(--fl-space-1);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-pill);
    background: transparent;
    color: var(--fl-text);
    font: inherit;
    font-size: var(--fl-font-callout);
    cursor: pointer;
  }
  button.chip:hover {
    background: var(--fl-raised);
  }
  .chip small {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .chip.is-on {
    padding-inline-end: var(--fl-space-1);
    border-color: var(--fl-accent);
    background: var(--fl-accent-soft);
    cursor: default;
  }
  .chip.is-on strong {
    font-weight: 600;
  }
  .chip select {
    min-height: 30px;
    padding: 0 var(--fl-space-2);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-pill);
    background: var(--fl-raised);
    color: var(--fl-text);
    font: inherit;
    font-size: var(--fl-font-small);
  }
  .chip-remove {
    display: grid;
    place-items: center;
    width: 30px;
    height: 30px;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: var(--fl-raised);
    color: var(--fl-text);
    cursor: pointer;
  }
  .share-row {
    display: flex;
    justify-content: flex-end;
  }
  .said {
    display: flex;
    align-items: flex-start;
    gap: var(--fl-space-2);
    margin: 0;
    padding: var(--fl-space-3);
    border-radius: var(--fl-radius-control);
    background: var(--fl-raised);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  .said :global(svg) {
    flex-shrink: 0;
    color: var(--fl-muted);
  }
</style>
