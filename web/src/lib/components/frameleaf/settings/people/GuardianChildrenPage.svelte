<script lang="ts">
  /**
   * FL-2515: A guardian's page for their own children's settings and password reset.
   *
   * Available to any signed-in guardian (not only administrators), in both Classic and Frameleaf 2.0
   * looks, on desktop and phone. Only children returned by `GET /users/me/children` can be opened;
   * the server also enforces guardian-only access on `GET/PUT /users/:id/child-preferences` and
   * `PUT /users/:id/child-password`.
   */
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import AccountPreferencesEditor from '$lib/components/frameleaf/AccountPreferencesEditor.svelte';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import Skeleton from '$lib/components/frameleaf/Skeleton.svelte';
  import BackLink from '$lib/components/frameleaf/settings/kit/BackLink.svelte';
  import Field from '$lib/components/frameleaf/settings/kit/Field.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import UserAvatar from '$lib/components/shared-components/UserAvatar.svelte';
  import { t } from '$lib/frameleaf/american';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { handleError } from '$lib/utils/handle-error';
  import {
    getChildPreferences,
    getMyChildren,
    setChildPassword,
    updateChildPreferences,
    type UserChildResponseDto,
    type UserPreferencesResponseDto,
  } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import { mdiChevronRight } from '@mdi/js';

  const MIN_PASSWORD_LENGTH = 8;

  let children = $state<UserChildResponseDto[] | undefined>();
  let loadFailed = $state(false);
  let listNonce = $state(0);

  $effect(() => {
    void listNonce;
    let stale = false;
    loadFailed = false;

    void getMyChildren()
      .then((list) => {
        if (!stale) {
          children = Array.isArray(list) ? list : [];
        }
      })
      .catch(() => {
        if (!stale) {
          loadFailed = true;
          children = undefined;
        }
      });

    return () => {
      stale = true;
    };
  });

  const requestedChildId = $derived(page.url.searchParams.get('child') || undefined);

  const activeChild = $derived.by(() => {
    if (!children || children.length === 0) {
      return undefined;
    }
    if (requestedChildId) {
      return children.find((item) => item.id === requestedChildId);
    }
    return children.length === 1 ? children[0] : undefined;
  });

  const requestedChildForbidden = $derived(
    Boolean(children && requestedChildId && children.every((item) => item.id !== requestedChildId)),
  );

  // ---- Selected child's preferences ----
  let preferences = $state<UserPreferencesResponseDto | undefined>();
  let prefsError = $state<'forbidden' | 'failed' | null>(null);
  let prefsNonce = $state(0);

  $effect(() => {
    const childId = activeChild?.id;
    void prefsNonce;
    preferences = undefined;
    prefsError = null;
    if (!childId) {
      return;
    }

    let stale = false;
    void getChildPreferences({ id: childId })
      .then((loaded) => {
        if (!stale) {
          preferences = loaded;
        }
      })
      .catch((error: unknown) => {
        if (stale) {
          return;
        }
        const status =
          typeof error === 'object' && error !== null && 'status' in error
            ? (error as { status?: number }).status
            : undefined;
        prefsError = status === 403 ? 'forbidden' : 'failed';
      });

    return () => {
      stale = true;
    };
  });

  // ---- Guardian child password reset ----
  let childPassword = $state('');
  let childPasswordOpen = $state(false);
  let settingChildPassword = $state(false);

  $effect(() => {
    void activeChild?.id;
    childPassword = '';
    childPasswordOpen = false;
    settingChildPassword = false;
  });

  const submitChildPassword = async () => {
    const target = activeChild;
    if (!target || childPassword.length < MIN_PASSWORD_LENGTH || settingChildPassword) {
      return;
    }
    settingChildPassword = true;
    try {
      await setChildPassword({ id: target.id, userChildPasswordDto: { password: childPassword } });
      childPassword = '';
      childPasswordOpen = false;
      toastManager.primary($t('frameleaf_userpage_child_password_saved', { values: { name: target.name } }));
    } catch (error) {
      handleError(error, $t('errors.unable_to_reset_password'));
    } finally {
      settingChildPassword = false;
    }
  };

  const childUrl = (id?: string) => commandCenterUrl('preferences', 'children', id ? { child: id } : {});
  const childSubtitle = (child: UserChildResponseDto) => child.email || child.username || '';
</script>

<KitPage>
  {#if loadFailed}
    <InlineError
      message={$t('frameleaf_cc_section_load_failed')}
      onRetry={() => {
        listNonce += 1;
      }}
    />
  {:else if children === undefined}
    <div class="children-loading" role="status" aria-busy="true">
      <span class="sr-only">{$t('loading')}</span>
      <Skeleton variant="circle" />
      <Skeleton variant="text" lines={2} width="16rem" />
    </div>
  {:else if requestedChildForbidden}
    <Notice tone="warn" title={$t('frameleaf_children_forbidden_title')}>
      {$t('frameleaf_children_forbidden_body')}
      {#snippet action()}
        {#if (children?.length ?? 0) > 0}
          <Button onclick={() => void goto(childUrl())}>{$t('frameleaf_children_all')}</Button>
        {/if}
      {/snippet}
    </Notice>
  {:else if children.length === 0}
    <Notice title={$t('frameleaf_children_empty_title')}>
      {$t('frameleaf_children_empty_body')}
    </Notice>
  {:else if !activeChild}
    <Section title={$t('frameleaf_children_list_title')} description={$t('frameleaf_children_list_description')}>
      <ul class="child-list">
        {#each children as child (child.id)}
          {@const subtitle = childSubtitle(child)}
          <li>
            <a class="child-row" href={childUrl(child.id)}>
              <UserAvatar user={child} size="md" />
              <span class="child-meta">
                <strong>{child.name}</strong>
                {#if subtitle}
                  <small>{subtitle}</small>
                {/if}
              </span>
              <span class="child-chevron" aria-hidden="true">
                <Icon icon={mdiChevronRight} size="20" />
              </span>
            </a>
          </li>
        {/each}
      </ul>
    </Section>
  {:else}
    {#if children.length > 1}
      <div class="child-nav">
        <BackLink href={childUrl()} label={$t('frameleaf_children_all')} />
        <div class="child-switcher" role="navigation" aria-label={$t('frameleaf_children_list_title')}>
          {#each children as child (child.id)}
            <a
              class="child-pill"
              href={childUrl(child.id)}
              aria-current={child.id === activeChild.id ? 'page' : undefined}
            >
              {child.name}
            </a>
          {/each}
        </div>
      </div>
    {/if}

    <div class="child-banner">
      <UserAvatar user={activeChild} size="lg" />
      <div class="child-banner-text">
        <h2>{activeChild.name}</h2>
        {#if childSubtitle(activeChild)}
          <p>{childSubtitle(activeChild)}</p>
        {/if}
      </div>
    </div>

    <Section
      title={$t('frameleaf_children_password_section')}
      description={$t('frameleaf_children_password_section_description', { values: { name: activeChild.name } })}
    >
      <Row label={$t('frameleaf_userpage_child_password_title')} help={$t('frameleaf_userpage_child_password_help')}>
        {#if childPasswordOpen}
          <div class="child-pw">
            <Field
              type="password"
              label={$t('frameleaf_userpage_child_password_new')}
              value={childPassword}
              disabled={settingChildPassword}
              onChange={(value) => (childPassword = value)}
            />
            <div class="child-pw-actions">
              <Button
                variant="primary"
                disabled={childPassword.length < MIN_PASSWORD_LENGTH || settingChildPassword}
                onclick={() => void submitChildPassword()}
              >
                {$t('save')}
              </Button>
              <Button
                disabled={settingChildPassword}
                onclick={() => {
                  childPassword = '';
                  childPasswordOpen = false;
                }}
              >
                {$t('cancel')}
              </Button>
            </div>
          </div>
        {:else}
          <Button onclick={() => (childPasswordOpen = true)}>
            {$t('frameleaf_userpage_child_password_action')}
          </Button>
        {/if}
      </Row>
    </Section>

    <Section
      title={$t('frameleaf_children_settings_title')}
      description={$t('frameleaf_children_settings_description', { values: { name: activeChild.name } })}
    >
      {#if prefsError === 'forbidden'}
        <Notice tone="warn" title={$t('frameleaf_children_forbidden_title')}>
          {$t('frameleaf_children_forbidden_body')}
        </Notice>
      {:else if prefsError === 'failed'}
        <InlineError
          message={$t('frameleaf_cc_section_load_failed')}
          onRetry={() => {
            prefsNonce += 1;
          }}
        />
      {:else if !preferences}
        <div class="children-loading" role="status" aria-busy="true">
          <span class="sr-only">{$t('loading')}</span>
          <Skeleton variant="text" lines={4} width="100%" />
        </div>
      {:else}
        {#key activeChild.id}
          <AccountPreferencesEditor
            {preferences}
            accountName={activeChild.name}
            editable={true}
            save={(update) => updateChildPreferences({ id: activeChild.id, userPreferencesUpdateDto: update })}
            load={() => getChildPreferences({ id: activeChild.id })}
            onSaved={() =>
              toastManager.primary($t('frameleaf_account_prefs_saved_toast', { values: { name: activeChild.name } }))}
          />
        {/key}
      {/if}
    </Section>
  {/if}
</KitPage>

<style>
  .children-loading {
    display: flex;
    align-items: center;
    gap: var(--fl-space-4);
    padding: var(--fl-space-4) 0;
  }

  .child-list {
    display: grid;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .child-list li + li {
    border-top: 1px solid var(--fl-border);
  }

  .child-row {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--fl-space-3);
    padding: var(--fl-space-3) var(--fl-space-2);
    border-radius: var(--fl-radius-control);
    color: var(--fl-text);
    text-decoration: none;
    transition: background 120ms ease;
  }

  .child-row:hover {
    background: var(--fl-raised);
  }

  .child-row:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }

  .child-meta {
    display: grid;
    gap: var(--fl-space-1);
    min-width: 0;
  }

  .child-meta strong {
    font-size: var(--fl-font-callout);
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .child-meta small {
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .child-chevron {
    color: var(--fl-muted);
    display: inline-flex;
    align-items: center;
  }

  .child-nav {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3);
  }

  .child-switcher {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
  }

  .child-pill {
    display: inline-flex;
    align-items: center;
    min-height: 36px;
    padding: 0 var(--fl-space-3);
    border-radius: 999px;
    background: transparent;
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    text-decoration: none;
    transition:
      background 120ms ease,
      color 120ms ease;
  }

  .child-pill:hover {
    background: var(--fl-raised);
    color: var(--fl-text);
  }

  .child-pill[aria-current='page'] {
    background: var(--fl-accent);
    color: var(--fl-accent-text);
    font-weight: 600;
  }

  .child-pill:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }

  .child-banner {
    display: flex;
    align-items: center;
    gap: var(--fl-space-4);
    padding: var(--fl-space-2) 0 var(--fl-space-4);
    border-bottom: 1px solid var(--fl-border);
  }

  .child-banner-text {
    min-width: 0;
  }

  .child-banner-text h2 {
    margin: 0;
    font-size: var(--fl-font-title, 1.125rem);
    font-weight: 600;
    color: var(--fl-text);
  }

  .child-banner-text p {
    margin: var(--fl-space-1) 0 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .child-pw {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
  }

  .child-pw-actions {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
  }

  @media (max-width: 700px) {
    .child-pw {
      flex-direction: column;
      align-items: stretch;
      width: 100%;
    }

    .child-pw-actions {
      justify-content: flex-end;
    }

    .child-pill {
      min-height: var(--fl-control-height);
    }
  }
</style>
