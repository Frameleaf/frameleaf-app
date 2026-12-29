<script lang="ts">
  import { getUserPreferencesAdmin, updateUserPreferencesAdmin, type UserAdminResponseDto } from '@frameleaf/sdk';
  import { CommandPaletteDefaultProvider, toastManager } from '@frameleaf/ui';
  import { t } from 'svelte-i18n';
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import OnEvents from '$lib/components/OnEvents.svelte';
  import AccountFormDialog from '$lib/components/frameleaf/AccountFormDialog.svelte';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import Skeleton from '$lib/components/frameleaf/Skeleton.svelte';
  import PageHeading from '$lib/components/frameleaf/settings/kit/PageHeading.svelte';
  import PersonPage from '$lib/components/frameleaf/settings/people/PersonPage.svelte';
  import { formatDate } from '$lib/frameleaf/date-format';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { Route } from '$lib/route';
  import { getUserAdminActions } from '$lib/services/user-admin.service';
  import { locale } from '$lib/stores/preferences.store';
  import { loadUserDetail, type UserDetailData } from './loaders';

  interface UserDetailProps {
    id: string;
    users?: UserAdminResponseDto[];
  }

  const { id, users }: UserDetailProps = $props();

  let detail = $state<UserDetailData | null | undefined>();
  let fetchNonce = $state(0);

  $effect(() => {
    const targetId = id;
    void fetchNonce;
    let stale = false;

    void loadUserDetail(targetId)
      .then((result) => {
        if (stale) {
          return;
        }
        if (result) {
          detail = result;
        } else {
          void goto(Route.users(), { replaceState: true });
        }
      })
      .catch(() => {
        if (!stale) {
          detail = null;
        }
      });

    return () => {
      stale = true;
    };
  });

  const editDialogRequested = $derived(page.url.searchParams.get('edit') === '1');

  function handleUserChanged(updated: UserAdminResponseDto) {
    if (updated.id !== detail?.user.id) {
      return;
    }
    detail.user = updated;
    fetchNonce += 1;
  }

  async function handleUserDeleted({ id: removedId }: { id: string }) {
    if (removedId === id) {
      await goto(Route.users());
    }
  }

  const navigateToOwnPrivacy = () => goto(`${Route.userSettings()}?isOpen=suppressed-content`);

  async function notifyPreferencesSaved(user: UserAdminResponseDto) {
    toastManager.primary($t('frameleaf_account_prefs_saved_toast', { values: { name: user.name } }));
    if (authManager.authenticated && user.id === authManager.user.id) {
      await authManager.refreshPreferences();
    }
  }

  function resolveRoleLabel(user: UserAdminResponseDto): string {
    if (user.accountKind === 'child') {
      return $t('frameleaf_userpage_kind_child');
    }
    if (user.accountKind === 'guest') {
      return $t('frameleaf_userpage_kind_guest');
    }
    return user.isAdmin ? $t('frameleaf_users_role_admin') : $t('frameleaf_userpage_role_member');
  }
</script>

<OnEvents
  onUserAdminUpdate={handleUserChanged}
  onUserAdminDelete={handleUserChanged}
  onUserAdminRestore={handleUserChanged}
  onUserAdminDeleted={handleUserDeleted}
/>

{#if detail}
  {@render userContent(detail)}
{:else if detail === null}
  <InlineError
    message={$t('frameleaf_cc_section_load_failed')}
    onRetry={() => {
      detail = undefined;
      fetchNonce += 1;
    }}
  />
{:else}
  <div class="detail-loading" role="status" aria-busy="true">
    <span class="sr-only">{$t('loading')}</span>
    <Skeleton variant="circle" />
    <Skeleton variant="text" lines={2} width="16rem" />
  </div>
{/if}

{#snippet userContent({ user, userPreferences, userSessions }: UserDetailData)}
  {@const actions = getUserAdminActions($t, user)}
  <CommandPaletteDefaultProvider
    name={$t('user')}
    actions={[actions.ResetPassword, actions.ResetPinCode, actions.Update, actions.Delete, actions.Restore]}
  />

  <div class="heading">
    <PageHeading
      overline={$t('frameleaf_settings_area_users')}
      title={user.name}
      typed
      description={$t('frameleaf_users_person_description', {
        values: {
          email: user.email || user.username || '',
          role: resolveRoleLabel(user),
          date: formatDate(new Date(user.createdAt), { day: 'numeric', month: 'short', year: 'numeric' }, $locale),
        },
      })}
      back={{ href: Route.users(), label: $t('frameleaf_settings_area_users') }}
    >
      {#snippet actions()}
        <Button onclick={() => void goto(Route.libraryAnalytics({ scope: `account:${user.id}` }))}>
          {$t('frameleaf_users_view_analytics')}
        </Button>
      {/snippet}
    </PageHeading>
  </div>

  <section aria-label={$t('frameleaf_account_detail_aria_label', { values: { name: user.name } })}>
    {#key user.id}
      <PersonPage
        {user}
        {users}
        preferences={userPreferences}
        sessions={userSessions}
        savePreferences={(update) => updateUserPreferencesAdmin({ id: user.id, userPreferencesUpdateDto: update })}
        loadPreferences={() => getUserPreferencesAdmin({ id: user.id })}
        onPreferencesSaved={() => notifyPreferencesSaved(user)}
        onOpenPrivacy={authManager.authenticated && user.id === authManager.user.id ? navigateToOwnPrivacy : undefined}
      />
    {/key}
  </section>

  {#if editDialogRequested}
    <AccountFormDialog {user} onClose={() => goto(Route.viewUser(user))} />
  {/if}
{/snippet}

<style>
  .heading {
    max-width: 1120px;
  }

  .detail-loading {
    display: flex;
    align-items: center;
    gap: var(--fl-space-4);
    padding: var(--fl-space-4) 0;
  }
</style>
