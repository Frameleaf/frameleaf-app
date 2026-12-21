<script lang="ts" module>
  export type Size = 'full' | 'xs' | 'sm' | 'md' | 'lg' | 'xl' | 'xxl' | 'xxxl';
</script>

<script lang="ts">
  import { getProfileImageUrl } from '$lib/utils';
  import type { UserAvatarColor } from '@frameleaf/sdk';
  import { t } from 'svelte-i18n';

  interface AvatarUser {
    id: string;
    name: string;
    email: string;
    profileImagePath: string;
    avatarColor: UserAvatarColor;
    profileChangedAt: string;
  }

  interface Props {
    user: AvatarUser;
    size?: Size;
    noTitle?: boolean;
    label?: string | undefined;
  }

  const { user, size = 'full', noTitle = false, label = undefined }: Props = $props();

  const TONE_MAP: Record<UserAvatarColor, string> = {
    primary: 'bg-primary text-light dark:text-light',
    pink: 'bg-pink-400 text-light dark:text-dark',
    red: 'bg-red-500 text-light dark:text-dark',
    yellow: 'bg-yellow-500 text-light dark:text-dark',
    blue: 'bg-blue-500 text-light dark:text-dark',
    green: 'bg-green-600 text-light dark:text-dark',
    purple: 'bg-purple-600 text-light dark:text-dark',
    orange: 'bg-orange-600 text-light dark:text-dark',
    gray: 'bg-gray-600 text-light dark:text-dark',
    amber: 'bg-amber-600 text-light dark:text-dark',
  };

  const DIMENSION_MAP: Record<Size, string> = {
    full: 'w-full h-full',
    xs: 'w-4.5 h-4.5',
    sm: 'w-7 h-7',
    md: 'w-10 h-10',
    lg: 'w-12 h-12',
    xl: 'w-16 h-16',
    xxl: 'w-24 h-24',
    xxxl: 'w-28 h-28',
  };

  const INITIAL_TEXT_MAP: Partial<Record<Size, string>> = {
    xs: 'text-[0.625rem]',
    sm: 'text-xs',
    lg: 'text-lg',
    xl: 'text-xl',
    xxl: 'text-2xl',
    xxxl: 'text-3xl',
  };

  let photoEl = $state<HTMLImageElement | undefined>();
  let useInitialFallback = $state(true);

  const photoUrl = $derived(user.profileImagePath ? getProfileImageUrl(user) : undefined);
  const avatarToneClass = $derived(TONE_MAP[user.avatarColor]);
  const figureSizeClass = $derived(DIMENSION_MAP[size]);
  const initialSizeClass = $derived(INITIAL_TEXT_MAP[size] ?? '');
  const resolvedLabel = $derived(label ?? (user.email ? `${user.name} (${user.email})` : user.name));
  const initialLetter = $derived(user.name[0] || '');

  $effect(() => {
    const img = photoEl;
    const src = photoUrl;
    useInitialFallback = true;

    if (!img || !src) {
      return;
    }

    let current = true;
    void img
      .decode()
      .then(() => {
        if (current) {
          useInitialFallback = false;
        }
      })
      .catch(() => {
        // Retain fallback tile when the profile image fails to decode.
      });

    return () => {
      current = false;
    };
  });
</script>

<figure class={[figureSizeClass, 'fl-squircle overflow-hidden shadow-md']} title={noTitle ? undefined : resolvedLabel}>
  {#if photoUrl}
    <img
      bind:this={photoEl}
      src={photoUrl}
      alt={$t('profile_image_of_user', { values: { user: resolvedLabel } })}
      class={['size-full object-cover', useInitialFallback && 'hidden']}
      draggable="false"
    />
  {/if}
  {#if useInitialFallback}
    <span
      class={[
        avatarToneClass,
        initialSizeClass,
        'flex size-full items-center justify-center font-medium uppercase select-none',
      ]}
    >
      {initialLetter}
    </span>
  {/if}
</figure>
