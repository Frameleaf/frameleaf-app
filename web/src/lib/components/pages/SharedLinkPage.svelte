<script lang="ts">
  import { invalidateAll } from '$app/navigation';
  import { page } from '$app/state';
  import AlbumViewer from '$lib/components/album-page/AlbumViewer.svelte';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import IconButton from '$lib/components/frameleaf/IconButton.svelte';
  import PublicShellFrame from '$lib/components/frameleaf/PublicShellFrame.svelte';
  import UploadLinkVisitor from '$lib/components/frameleaf/UploadLinkVisitor.svelte';
  import IndividualSharedViewer from '$lib/components/share-page/IndividualSharedViewer.svelte';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { setSharedLink } from '$lib/utils';
  import { handleError, setUnauthorizedHandler } from '$lib/utils/handle-error';
  import { navigate } from '$lib/utils/navigation';
  import {
    isHttpError,
    sharedLinkLogin,
    SharedLinkType,
    type AssetResponseDto,
    type SharedLinkResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiAlertCircleOutline, mdiEyeOffOutline, mdiEyeOutline, mdiLockOutline } from '@mdi/js';
  import { tick, untrack } from 'svelte';
  import { t } from 'svelte-i18n';

  interface PageData {
    meta: {
      title: string;
      description?: string;
      imageUrl?: string;
    };
    sharedLink?: SharedLinkResponseDto;
    key?: string;
    slug?: string;
    asset?: AssetResponseDto;
    passwordRequired?: boolean;
  }

  interface Props {
    data: PageData;
  }

  const { data }: Props = $props();

  const seed = untrack(() => data);
  let activeLink = $state<SharedLinkResponseDto | undefined>(seed.sharedLink);
  let requiresPassword = $state(seed.passwordRequired ?? false);
  let pageTitle = $state(seed.meta.title);
  let pageDescription = $state(seed.meta.description);
  let passwordInput = $state('');
  let revealPassword = $state(false);
  let authError = $state('');

  const shareKey = $derived(data.key);
  const shareSlug = $derived(data.slug);
  const viewerKey = $derived(shareKey ?? shareSlug ?? activeLink?.id);
  const viewerOwnsLink = $derived(authManager.authenticated && authManager.user.id === activeLink?.userId);
  const activeSubAlbumTitle = $derived(
    activeLink?.subAlbums?.find((album) => album.id === page.url.searchParams.get('album'))?.albumName,
  );
  const documentTitle = $derived(activeSubAlbumTitle ? `${activeSubAlbumTitle} - Frameleaf` : pageTitle);

  let mounted = true;
  let routeVersion = 0;
  let submitSequence = 0;
  let trackedKey: string | undefined;
  let trackedSlug: string | undefined;

  $effect.pre(() => {
    const next = data;
    submitSequence += 1;
    if (next.key !== trackedKey || next.slug !== trackedSlug) {
      routeVersion += 1;
      trackedKey = next.key;
      trackedSlug = next.slug;
    }
    activeLink = next.sharedLink;
    requiresPassword = next.passwordRequired ?? false;
    pageTitle = next.meta.title;
    pageDescription = next.meta.description;
    passwordInput = '';
    authError = '';
    revealPassword = false;
    if (next.passwordRequired) {
      untrack(() => assetViewerManager.showAssetViewer(false));
    }
  });

  const captureRouteGuard = () => {
    const expectedVersion = routeVersion;
    const isSessionValid = authManager.captureSession();
    return () => mounted && expectedVersion === routeVersion && isSessionValid();
  };

  const submitPassword = async () => {
    const attempt = ++submitSequence;
    const isRouteCurrent = captureRouteGuard();
    const isAttemptCurrent = () => attempt === submitSequence && isRouteCurrent();
    const payload = { key: shareKey, slug: shareSlug, sharedLinkLoginDto: { password: passwordInput } };

    // Reset error before waiting so screen readers re-announce consecutive invalid attempts.
    authError = '';
    await tick();
    if (!isAttemptCurrent()) {
      return;
    }

    try {
      const unlocked = await sharedLinkLogin(payload);
      if (!isAttemptCurrent()) {
        return;
      }

      activeLink = unlocked;
      setSharedLink(unlocked);
      requiresPassword = false;
      pageTitle = `${unlocked.album?.albumName ?? unlocked.albumName ?? $t('public_share')} - Frameleaf`;
      pageDescription =
        unlocked.description ||
        $t('shared_photos_and_videos_count', { values: { assetCount: unlocked.assets.length } });

      await tick();
      if (!isAttemptCurrent()) {
        return;
      }

      await navigate(
        { targetRoute: 'current', assetId: null, assetGridRouteSearchParams: assetViewerManager.gridScrollTarget },
        { forceNavigate: true, replaceState: true, invalidateAll: true },
      );
    } catch (error) {
      if (!isAttemptCurrent()) {
        return;
      }
      if (isHttpError(error) && error.status === 401) {
        if (error.data?.message === 'Invalid password') {
          authError = $t('frameleaf_public_password_wrong');
        } else {
          await invalidateAll();
        }
        return;
      }
      handleError(error, $t('errors.unable_to_get_shared_link'));
    }
  };

  const handleFormSubmit = async (event: SubmitEvent) => {
    event.preventDefault();
    await submitPassword();
  };

  const handleUnauthorizedResponse = async (fallbackShowError: () => void) => {
    const stillCurrent = captureRouteGuard();
    setSharedLink(undefined);
    try {
      await invalidateAll();
      if (stillCurrent() && !page.error && page.data.sharedLink) {
        fallbackShowError();
      }
    } catch {
      if (stillCurrent()) {
        fallbackShowError();
      }
    }
  };

  $effect(() => {
    setUnauthorizedHandler((showError) => void handleUnauthorizedResponse(showError));
    return () => {
      mounted = false;
      setUnauthorizedHandler(undefined);
      setSharedLink(undefined);
    };
  });
</script>

<svelte:head>
  <title>{documentTitle}</title>
  <meta name="description" content={pageDescription} />
</svelte:head>

{#if requiresPassword}
  <PublicShellFrame hero>
    <form class="pv-password-card" novalidate onsubmit={handleFormSubmit}>
      <Icon icon={mdiLockOutline} size="40" aria-hidden={true} />
      <h1>{$t('frameleaf_public_password_title')}</h1>
      <p>{$t('frameleaf_public_password_body')}</p>
      <div class="pv-password-field">
        <input
          type={revealPassword ? 'text' : 'password'}
          autocomplete="off"
          placeholder={$t('password')}
          aria-label={$t('password')}
          aria-invalid={Boolean(authError)}
          aria-describedby={authError ? 'pv-password-error' : undefined}
          bind:value={passwordInput}
          oninput={() => {
            authError = '';
          }}
        />
        <IconButton
          label={revealPassword ? $t('hide_password') : $t('show_password')}
          pressed={revealPassword}
          onclick={() => {
            revealPassword = !revealPassword;
          }}
        >
          <Icon icon={revealPassword ? mdiEyeOffOutline : mdiEyeOutline} size="1.25em" aria-hidden={true} />
        </IconButton>
      </div>
      {#if authError}
        <p id="pv-password-error" class="pv-password-error" role="alert">
          <Icon icon={mdiAlertCircleOutline} size="16" aria-hidden={true} />
          {authError}
        </p>
      {/if}
      <Button type="submit" variant="primary">{$t('continue')}</Button>
    </form>
  </PublicShellFrame>
{/if}

{#key viewerKey}
  {#if !requiresPassword && activeLink}
    {#if activeLink.uploadOnly}
      <UploadLinkVisitor sharedLink={activeLink} key={shareKey} slug={shareSlug} />
    {:else if activeLink.type === SharedLinkType.Album}
      <AlbumViewer sharedLink={activeLink} />
    {:else if activeLink.type === SharedLinkType.Individual}
      <div class="fl-scrollbar">
        <IndividualSharedViewer bind:sharedLink={activeLink} isOwned={viewerOwnsLink} />
      </div>
    {/if}
  {/if}
{/key}

<style>
  .pv-password-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.75rem;
    width: min(24rem, 100%);
    padding: 1.5rem;
    text-align: center;
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    box-shadow: var(--fl-shadow-1);
  }
  .pv-password-card h1 {
    font-size: 1.25rem;
  }
  .pv-password-card p {
    color: var(--fl-muted);
    font-size: 0.875rem;
  }
  .pv-password-error {
    display: flex;
    align-items: flex-start;
    gap: 0.5rem;
    width: 100%;
    margin: 0.25rem 0 0;
    padding: 0.625rem 0.75rem;
    border-radius: var(--fl-radius-control);
    background: color-mix(in srgb, var(--fl-danger), transparent 88%);
    line-height: 1.5;
    text-align: start;
  }
  .pv-password-error :global(svg) {
    flex-shrink: 0;
    margin-top: 1px; /* fl-tokens-allow: hairline under the 2px step */
  }
  .pv-password-card .pv-password-error {
    color: var(--fl-danger);
  }
  .pv-password-field {
    display: flex;
    gap: var(--fl-space-2);
    width: 100%;
  }
  .pv-password-field input {
    flex: 1;
    min-width: 0;
    color: var(--fl-text);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    padding: 0.5rem 0.75rem;
  }
</style>
