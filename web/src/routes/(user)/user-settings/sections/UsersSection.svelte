<script lang="ts">
  import {
    getAccountActivityAdmin,
    getServerStatistics,
    searchUsersAdmin,
    UserVisibility,
    type UsageByUserDto,
    type UserAdminResponseDto,
  } from '@frameleaf/sdk';
  import { CommandPaletteDefaultProvider, Icon } from '@frameleaf/ui';
  import { mdiAccountGroupOutline, mdiAccountPlusOutline, mdiChevronRight, mdiHarddisk, mdiHistory } from '@mdi/js';
  import { DateTime } from 'luxon';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import OnEvents from '$lib/components/OnEvents.svelte';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import Skeleton from '$lib/components/frameleaf/Skeleton.svelte';
  import SupporterTag from '$lib/components/frameleaf/SupporterTag.svelte';
  import Choice from '$lib/components/frameleaf/settings/kit/Choice.svelte';
  import Coverage, { type CoverageRow } from '$lib/components/frameleaf/settings/kit/Coverage.svelte';
  import Hero from '$lib/components/frameleaf/settings/kit/Hero.svelte';
  import Item from '$lib/components/frameleaf/settings/kit/Item.svelte';
  import ItemList from '$lib/components/frameleaf/settings/kit/ItemList.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Meter from '$lib/components/frameleaf/settings/kit/Meter.svelte';
  import PageHeading from '$lib/components/frameleaf/settings/kit/PageHeading.svelte';
  import type { KitTone } from '$lib/components/frameleaf/settings/kit/Pill.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import AddPerson from '$lib/components/frameleaf/settings/people/AddPerson.svelte';
  import SpacePicker from '$lib/components/frameleaf/settings/people/SpacePicker.svelte';
  import { spaceWords } from '$lib/components/frameleaf/settings/people/space';
  import HouseholdActivity from '$lib/components/frameleaf/settings/security/HouseholdActivity.svelte';
  import UserAvatar from '$lib/components/shared-components/UserAvatar.svelte';
  import { UUID_REGEX } from '$lib/constants';
  import {
    ACTIVITY_KEPT_DAYS,
    activityDay,
    activityTime,
    daysAgo,
    type ActivityEvent,
  } from '$lib/frameleaf/account-activity';
  import { accountLifecycle, accountQuotaUsage } from '$lib/frameleaf/accounts';
  import { formatDate } from '$lib/frameleaf/date-format';
  import { motionScrollBehavior } from '$lib/frameleaf/motion';
  import { getSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { Route } from '$lib/route';
  import { getUserAdminsActions } from '$lib/services/user-admin.service';
  import { locale } from '$lib/stores/preferences.store';
  import { userInteraction } from '$lib/stores/user.svelte';
  import { requestServerInfo } from '$lib/utils/auth';
  import { getByteUnitString } from '$lib/utils/byte-units';
  import AccountRequestsSection from './AccountRequestsSection.svelte';
  import UserDetail from './UserDetail.svelte';
  import UserGroupDetail from './UserGroupDetail.svelte';
  import UserGroupsSection from './UserGroupsSection.svelte';

  interface HeroSummary {
    tone: 'good' | 'warn' | 'quiet';
    title: string;
    body: string;
    person?: UserAdminResponseDto;
  }

  const userParam = $derived(page.url.searchParams.get('user'));
  const activeUserId = $derived(userParam && UUID_REGEX.test(userParam) ? userParam : undefined);
  const addingUser = $derived(page.url.searchParams.get('new') === '1');
  const groupParam = $derived(page.url.searchParams.get('group'));
  const activeGroupId = $derived(groupParam && UUID_REGEX.test(groupParam) ? groupParam : undefined);
  const viewingActivity = $derived(page.url.searchParams.get('show') === 'activity');
  const whoParam = $derived(page.url.searchParams.get('who'));
  const activitySubjectId = $derived(whoParam && UUID_REGEX.test(whoParam) ? whoParam : undefined);

  let accountList = $state<UserAdminResponseDto[]>([]);
  let totalStorageUsed = $state<number | undefined>();
  let lastSeenByUser = $state<Map<string, string>>(new Map());
  let mostRecentEvent = $state<ActivityEvent | null | undefined>();
  let initialLoaded = $state(false);
  let loadError = $state(false);
  let subpageContainer = $state<HTMLElement | undefined>();

  let loadEpoch = 0;

  function fetchAccounts() {
    loadError = false;
    const token = ++loadEpoch;

    void searchUsersAdmin({ withDeleted: true })
      .then((list) => {
        if (token === loadEpoch) {
          accountList = list;
          initialLoaded = true;
        }
      })
      .catch(() => {
        if (token === loadEpoch) {
          loadError = true;
          loadEpoch += 1;
        }
      });

    void requestServerInfo().catch(() => {});
  }

  onMount(() => {
    fetchAccounts();

    void getServerStatistics()
      .then((stats) => {
        totalStorageUsed = stats.usage;
        const perUser = stats.usageByUser as Array<UsageByUserDto & { lastActiveAt?: string | null }>;
        lastSeenByUser = new Map(
          perUser.flatMap((row) => (row.lastActiveAt ? [[row.userId, row.lastActiveAt] as const] : [])),
        );
      })
      .catch(() => {});

    void (async () => {
      try {
        const { events } = await getAccountActivityAdmin({ take: 1 });
        mostRecentEvent = events[0] ?? null;
      } catch {
        // Activity preview is optional.
      }
    })();
  });

  const latestActivitySummary = $derived.by(() => {
    if (!mostRecentEvent) {
      return undefined;
    }
    const now = new Date();
    const formattedTime = activityTime(mostRecentEvent.createdAt, $locale);
    const elapsedDays = daysAgo(mostRecentEvent.createdAt, now);

    if (elapsedDays <= 0) {
      return $t('frameleaf_account_activity_log_row_latest_today', { values: { time: formattedTime } });
    }
    if (elapsedDays === 1) {
      return $t('frameleaf_account_activity_log_row_latest_yesterday', { values: { time: formattedTime } });
    }
    return $t('frameleaf_account_activity_log_row_latest_on', {
      values: { day: activityDay($t, mostRecentEvent.createdAt, now, $locale) },
    });
  });

  async function syncAccountEntry(updated: UserAdminResponseDto) {
    const idx = accountList.findIndex(({ id }) => id === updated.id);
    if (idx === -1) {
      accountList = await searchUsersAdmin({ withDeleted: true });
    } else {
      accountList[idx] = updated;
    }
  }

  function removeAccountEntry({ id: removedId }: { id: string }) {
    accountList = accountList.filter(({ id }) => id !== removedId);
  }

  async function finishAccountCreation(created?: UserAdminResponseDto) {
    await (created ? goto(Route.viewUser(created), { replaceState: true }) : goto(Route.users()));
  }

  const configDraft = getSystemConfigDraft();
  const configLocked = $derived(featureFlagsManager.value.configFile);
  const defaultNewQuota = $derived(configDraft?.draft.user.newUserStorageQuota ?? null);

  function updateDefaultNewQuota(quota: number | null) {
    const draft = configDraft?.draft;
    if (!draft) {
      return;
    }
    draft.user.newUserStorageQuota = quota;
    draft.oauth.defaultStorageQuota = quota;
    if (draft.frameleafCloud?.signIn) {
      draft.frameleafCloud.signIn.invitedStorageQuota = quota;
    }
  }

  const sharingVisibility = $derived(
    configDraft?.draft.server.userVisibility ??
      (configDraft?.draft.server.publicUsers ? UserVisibility.Everyone : UserVisibility.Nobody),
  );

  function updateSharingVisibility(nextVal: string) {
    const draft = configDraft?.draft;
    if (!draft) {
      return;
    }
    draft.server.userVisibility = nextVal as UserVisibility;
    draft.server.publicUsers = nextVal === UserVisibility.Everyone;
  }

  const adminCommands = $derived(getUserAdminsActions($t));
  const formatBytes = (val: number) => getByteUnitString(val, $locale);
  const signedInUserId = $derived(authManager.authenticated ? authManager.user.id : undefined);

  const hasSupporterBadge = (user: UserAdminResponseDto) =>
    featureFlagsManager.value.supporter || Boolean(user.license);

  const isNearQuotaLimit = (user: UserAdminResponseDto) => {
    const usage = accountQuotaUsage(user);
    return accountLifecycle(user) === 'active' && Boolean(usage) && usage!.fraction > 0.9;
  };

  const orderedAccounts = $derived(
    [...accountList].sort(
      (left, right) =>
        Number(accountLifecycle(left) !== 'active') - Number(accountLifecycle(right) !== 'active') ||
        left.name.localeCompare(right.name, $locale),
    ),
  );

  const activeAccounts = $derived(accountList.filter((u) => accountLifecycle(u) === 'active'));
  const adminCount = $derived(activeAccounts.filter((u) => u.isAdmin).length);
  const nearLimitAccounts = $derived(activeAccounts.filter((u) => isNearQuotaLimit(u)));
  const singleAccountServer = $derived(activeAccounts.length <= 1);

  function accountBadge(user: UserAdminResponseDto): { tone: KitTone; text: string } {
    const lifecycle = accountLifecycle(user);
    if (lifecycle === 'removing') {
      return { tone: 'off', text: $t('frameleaf_users_status_removing') };
    }
    if (lifecycle === 'deleted') {
      return { tone: 'warn', text: $t('frameleaf_users_status_deleted') };
    }
    if (user.accessEndsAt && new Date(user.accessEndsAt).getTime() <= Date.now()) {
      return { tone: 'warn', text: $t('frameleaf_users_status_access_ended') };
    }
    if (user.uploadsPaused) {
      return { tone: 'off', text: $t('frameleaf_users_status_paused') };
    }
    return isNearQuotaLimit(user)
      ? { tone: 'warn', text: $t('frameleaf_users_status_almost_full') }
      : { tone: 'good', text: $t('frameleaf_users_status_active') };
  }

  function describeAccountRole(user: UserAdminResponseDto): string {
    if (user.accountKind === 'child') {
      const guardianNames = (user.guardianIds ?? [])
        .map((gid) => accountList.find((entry) => entry.id === gid)?.name)
        .filter(Boolean);
      return guardianNames.length > 0
        ? $t('frameleaf_users_detail_child', { values: { guardian: guardianNames.join(', ') } })
        : $t('frameleaf_userpage_kind_child');
    }
    if (user.accountKind === 'guest') {
      return user.accessEndsAt
        ? $t('frameleaf_users_detail_guest_until', {
            values: {
              date: formatDate(
                new Date(user.accessEndsAt),
                { day: 'numeric', month: 'short', year: 'numeric' },
                $locale,
              ),
            },
          })
        : $t('frameleaf_userpage_kind_guest');
    }
    return user.isAdmin ? $t('frameleaf_users_role_admin') : $t('frameleaf_userpage_role_member');
  }

  function describeJoinAndActivity(user: UserAdminResponseDto): string {
    const joinDate = formatDate(new Date(user.createdAt), { day: 'numeric', month: 'short', year: 'numeric' }, $locale);
    const seenAt = lastSeenByUser.get(user.id);
    const relativeSeen = seenAt ? DateTime.fromISO(seenAt, { locale: $locale }).toRelativeCalendar() : null;
    return relativeSeen
      ? $t('frameleaf_users_joined_active', { values: { date: joinDate, when: relativeSeen } })
      : $t('frameleaf_users_joined', { values: { date: joinDate } });
  }

  const topHero = $derived.by((): HeroSummary => {
    if (activeAccounts.length <= 1) {
      return {
        tone: 'quiet',
        title: $t('frameleaf_users_hero_alone_title'),
        body: $t('frameleaf_users_hero_alone_body'),
      };
    }
    if (nearLimitAccounts.length === 1) {
      const [constrained] = nearLimitAccounts;
      const quota = accountQuotaUsage(constrained);
      return {
        tone: 'warn',
        title: $t('frameleaf_users_hero_full_title', { values: { name: constrained.name } }),
        body: $t('frameleaf_users_hero_full_body', {
          values: { used: formatBytes(quota?.used ?? 0), total: formatBytes(quota?.total ?? 0) },
        }),
        person: constrained,
      };
    }
    if (nearLimitAccounts.length > 1) {
      return {
        tone: 'warn',
        title: $t('frameleaf_users_hero_full_many_title', { values: { count: nearLimitAccounts.length } }),
        body: $t('frameleaf_users_hero_full_many_body'),
      };
    }
    return {
      tone: 'good',
      title: $t('frameleaf_users_hero_title', { values: { count: activeAccounts.length } }),
      body: $t('frameleaf_users_hero_body', {
        values: { admins: adminCount, members: activeAccounts.length - adminCount },
      }),
    };
  });

  const storageCoverageRows = $derived.by((): CoverageRow[] => {
    const serverDisk = userInteraction.serverInfo;
    const rows: CoverageRow[] = [];

    if (totalStorageUsed !== undefined) {
      rows.push({
        icon: mdiHarddisk,
        name: $t('frameleaf_users_space_used'),
        detail: $t('frameleaf_users_space_used_detail'),
        tone: serverDisk && serverDisk.diskUsagePercentage >= 90 ? 'warn' : 'good',
        value: serverDisk
          ? $t('frameleaf_users_space_used_value', {
              values: { used: formatBytes(totalStorageUsed), total: formatBytes(serverDisk.diskSizeRaw) },
            })
          : formatBytes(totalStorageUsed),
      });
    }

    if (configDraft) {
      rows.push({
        icon: mdiAccountPlusOutline,
        name: $t('frameleaf_userpage_new_space_title'),
        detail: $t('frameleaf_users_space_new_detail'),
        tone: 'good',
        value:
          defaultNewQuota === null
            ? $t('frameleaf_userpage_space_none')
            : $t('frameleaf_users_space_new_each', { values: { space: spaceWords(defaultNewQuota) } }),
      });
    }

    return rows;
  });

  $effect(() => {
    if ((activeUserId || activeGroupId || addingUser || viewingActivity) && subpageContainer) {
      subpageContainer.scrollIntoView?.({ block: 'start', behavior: motionScrollBehavior() });
    }
  });
</script>

<OnEvents
  onUserAdminCreate={syncAccountEntry}
  onUserAdminUpdate={syncAccountEntry}
  onUserAdminDelete={syncAccountEntry}
  onUserAdminRestore={syncAccountEntry}
  onUserAdminDeleted={removeAccountEntry}
/>

<CommandPaletteDefaultProvider name={$t('users')} actions={[adminCommands.Create]} />

{#snippet createAccountButton(primary: boolean)}
  <Button variant={primary ? 'primary' : 'default'} onclick={() => void goto(Route.newUser())}>
    <Icon icon={mdiAccountPlusOutline} size="1.125rem" aria-hidden />
    {$t('frameleaf_users_create')}
  </Button>
{/snippet}

{#snippet heroCta()}
  {#if singleAccountServer}
    {@render createAccountButton(true)}
  {:else if topHero.person}
    {@const constrainedUser = topHero.person}
    <Button variant="primary" onclick={() => void goto(Route.viewUser(constrainedUser))}>
      {$t('frameleaf_users_hero_full_action', { values: { name: constrainedUser.name } })}
    </Button>
  {/if}
{/snippet}

{#snippet headerAddAction()}
  {@render createAccountButton(false)}
{/snippet}

{#snippet supporterChip()}
  <SupporterTag />
{/snippet}

{#snippet accountRow(user: UserAdminResponseDto)}
  {@const badge = accountBadge(user)}
  {@const quota = accountQuotaUsage(user)}
  {@const usedBytes = user.quotaUsageInBytes ?? 0}
  {@const contactLine =
    user.email || (user.username ? $t('frameleaf_users_detail_username', { values: { username: user.username } }) : '')}
  {@const roleSummary = describeAccountRole(user)}
  <Item
    name={user.id === signedInUserId ? $t('frameleaf_users_you', { values: { name: user.name } }) : user.name}
    tag={hasSupporterBadge(user) ? supporterChip : undefined}
    detail="{contactLine} · {roleSummary}"
    tone={badge.tone}
    status={badge.text}
    note={describeJoinAndActivity(user)}
  >
    {#snippet media()}
      <span class="avatar"><UserAvatar {user} noTitle /></span>
    {/snippet}

    {#snippet measure()}
      {#if quota}
        <Meter
          label={$t('frameleaf_users_quota_usage', { values: { name: user.name } })}
          value={formatBytes(usedBytes)}
          max={$t('frameleaf_users_space_of', { values: { total: formatBytes(quota.total) } })}
          fraction={quota.fraction}
        />
      {:else}
        <Meter
          label={$t('frameleaf_users_quota_usage', { values: { name: user.name } })}
          value={formatBytes(usedBytes)}
          max="· {$t('frameleaf_users_quota_unlimited')}"
        />
      {/if}
    {/snippet}

    {#snippet action()}
      <Button
        label={$t('frameleaf_users_open_person', { values: { name: user.name } })}
        onclick={() => void goto(Route.viewUser(user))}
      >
        {$t('frameleaf_security_who_open')}<Icon icon={mdiChevronRight} size="1em" aria-hidden />
      </Button>
    {/snippet}
  </Item>
{/snippet}

{#if activeUserId}
  {#key activeUserId}
    <div class="person" bind:this={subpageContainer}>
      <UserDetail id={activeUserId} users={accountList} />
    </div>
  {/key}
{:else if activeGroupId}
  {#key activeGroupId}
    <div class="person" bind:this={subpageContainer}>
      <UserGroupDetail id={activeGroupId} users={accountList} />
    </div>
  {/key}
{:else if viewingActivity}
  <div class="person" bind:this={subpageContainer}>
    <PageHeading
      overline={$t('frameleaf_settings_area_users')}
      title={$t('frameleaf_account_activity_log_title')}
      description={$t('frameleaf_account_activity_log_description')}
      back={{ href: Route.users(), label: $t('frameleaf_settings_area_users') }}
    />
    <HouseholdActivity
      who={activitySubjectId}
      onWho={(who) => void goto(Route.activityLog({ who }), { replaceState: true, reset: false })}
    />
  </div>
{:else if addingUser}
  <div class="person" bind:this={subpageContainer}>
    <PageHeading
      overline={$t('frameleaf_settings_area_users')}
      title={$t('frameleaf_userpage_add_title')}
      description={$t('frameleaf_userpage_add_description')}
      back={{ href: Route.users(), label: $t('frameleaf_settings_area_users') }}
    />
    <AddPerson users={accountList} onDone={finishAccountCreation} />
  </div>
{:else}
  <PageHeading
    overline={$t('frameleaf_settings_group_server')}
    title={$t('frameleaf_settings_area_users')}
    description={$t('frameleaf_users_subtitle')}
  />

  {#if initialLoaded}
    <KitPage>
      <Hero
        tone={topHero.tone}
        icon={mdiAccountGroupOutline}
        title={topHero.title}
        body={topHero.body}
        label={$t('frameleaf_users_hero_label')}
        actions={singleAccountServer || topHero.person ? heroCta : undefined}
      >
        {#if !singleAccountServer && storageCoverageRows.length > 0}
          <Coverage rows={storageCoverageRows} />
        {/if}
      </Hero>

      <Section title={$t('frameleaf_settings_area_users')} action={singleAccountServer ? undefined : headerAddAction}>
        <ItemList>
          {#each orderedAccounts as user (user.id)}
            {@render accountRow(user)}
          {/each}
        </ItemList>
      </Section>

      <UserGroupsSection users={orderedAccounts} />

      {#if !singleAccountServer}
        <Section title={$t('frameleaf_account_activity_log_section')}>
          <ItemList>
            <Item
              icon={mdiHistory}
              name={$t('frameleaf_account_activity_log_title')}
              detail={$t('frameleaf_account_activity_log_row_detail')}
              tone={latestActivitySummary ? 'good' : 'off'}
              status={latestActivitySummary}
              note={$t('frameleaf_account_activity_log_row_note', { values: { days: ACTIVITY_KEPT_DAYS } })}
            >
              {#snippet action()}
                <Button
                  label={$t('frameleaf_account_activity_log_open')}
                  onclick={() => void goto(Route.activityLog())}
                >
                  {$t('frameleaf_security_who_open')}<Icon icon={mdiChevronRight} size="1em" aria-hidden />
                </Button>
              {/snippet}
            </Item>
          </ItemList>
        </Section>
      {/if}

      {#if configDraft}
        <Section
          title={$t('frameleaf_user_visibility_title')}
          description={$t('frameleaf_user_visibility_description')}
        >
          <Choice
            label={$t('frameleaf_user_visibility_title')}
            value={sharingVisibility}
            disabled={configLocked}
            options={[
              {
                value: UserVisibility.Everyone,
                label: $t('frameleaf_user_visibility_everyone'),
                detail: $t('frameleaf_user_visibility_everyone_detail'),
              },
              {
                value: UserVisibility.SharedWith,
                label: $t('frameleaf_layout_recommended', {
                  values: { name: $t('frameleaf_user_visibility_shared') },
                }),
                detail: $t('frameleaf_user_visibility_shared_detail'),
              },
              {
                value: UserVisibility.Nobody,
                label: $t('frameleaf_user_visibility_nobody'),
                detail: $t('frameleaf_user_visibility_nobody_detail'),
              },
            ]}
            onChange={updateSharingVisibility}
          />
        </Section>

        <AccountRequestsSection
          on={configDraft.draft.server.accountRequests ?? false}
          held={configLocked}
          newSpace={defaultNewQuota}
          onApproved={fetchAccounts}
          onToggle={(enabled) => (configDraft.draft.server.accountRequests = enabled)}
        />

        <Section title={$t('frameleaf_userpage_new_space_title')}>
          <Row
            label={$t('frameleaf_userpage_new_space')}
            help={$t('frameleaf_userpage_new_space_help', {
              values: {
                space: defaultNewQuota === null ? $t('frameleaf_userpage_space_none') : spaceWords(defaultNewQuota),
              },
            })}
          >
            <SpacePicker
              label={$t('frameleaf_userpage_space_for_new')}
              value={defaultNewQuota}
              disabled={configLocked}
              onChange={updateDefaultNewQuota}
            />
          </Row>
          <p class="hint">{$t('frameleaf_userpage_new_space_shared')}</p>
        </Section>
      {/if}
    </KitPage>
  {:else if loadError}
    <InlineError message={$t('frameleaf_cc_section_load_failed')} onRetry={fetchAccounts} />
  {:else}
    <div class="users-loading" role="status" aria-busy="true">
      <span class="sr-only">{$t('loading')}</span>
      <Skeleton variant="block" height="8rem" />
      <Skeleton variant="block" height="12rem" />
    </div>
  {/if}
{/if}

<style>
  .person {
    scroll-margin-top: var(--fl-space-8);
  }

  .avatar {
    display: block;
    width: 44px;
    height: 44px;
    overflow: hidden;
    border-radius: 18%;
  }

  .hint {
    margin: 0;
    padding: 0 0 var(--fl-space-5);
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }

  .users-loading {
    display: grid;
    gap: var(--fl-space-3);
    max-width: 1120px;
  }
</style>
