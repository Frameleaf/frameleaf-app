import type { ActionItem } from '@frameleaf/ui';
import { mdiCast, mdiCastConnected } from '@mdi/js';
import type { MessageFormatter } from 'svelte-i18n';
import { CastDestinationType, castManager } from '$lib/managers/cast-manager.svelte';
import { GCastDestination } from '$lib/utils/cast/gcast-destination.svelte';

const isGoogleCastAvailable = (): boolean => castManager.availableDestinations[0]?.type === CastDestinationType.GCAST;

export const getGlobalActions = ($t: MessageFormatter) => {
  const active = castManager.isCasting;

  const Cast: ActionItem = {
    title: $t('cast'),
    icon: active ? mdiCastConnected : mdiCast,
    color: active ? 'primary' : 'secondary',
    $if: isGoogleCastAvailable,
    onAction: () => void GCastDestination.showCastDialog(),
  };

  return { Cast };
};
