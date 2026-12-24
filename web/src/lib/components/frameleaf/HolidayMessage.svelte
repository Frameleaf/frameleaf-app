<script lang="ts" module>
  /** December 20 to 26 by the viewer's own clock. */
  export const isHoliday = (now = new Date()) => now.getMonth() === 11 && now.getDate() >= 20 && now.getDate() <= 26;

  /** Whose visit it has played on: once each, whatever is opened and closed; reloading is a new visit. */
  export const visit: { playedFor?: string } = {};
</script>

<script lang="ts">
  /**
   * FL-2415 (prototype): the holiday message over the library. The server
   * remembers per account that it was seen, and picks the photos; the animation itself is loaded only
   * when it is about to play.
   */
  import { formatDate } from '$lib/frameleaf/date-format';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { getAssetMediaUrl } from '$lib/utils';
  import { AssetMediaSize, getHolidayMessage, updateHolidayMessage } from '@frameleaf/sdk';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  /** When the photo was taken: the holiday and year, or the month for one from another time of year. */
  const labelOf = (takenOn: string) => {
    const [year, month, day] = takenOn.split('-').map(Number);
    if (month === 12 && (day === 24 || day === 25)) {
      return $t('frameleaf_holiday_photo_label', { values: { year: String(year) } });
    }
    return formatDate(new Date(takenOn), { month: 'long', year: 'numeric', timeZone: 'UTC' });
  };

  onMount(() => {
    const viewer = authManager.authenticated ? authManager.user.id : '';
    // Browser tests run in December too, and would find it in front of the library.
    if (visit.playedFor === viewer || !isHoliday() || navigator.webdriver) {
      return;
    }
    let remove: (() => void) | undefined;
    let unmounted = false;
    const year = new Date().getFullYear();

    const play = async () => {
      const { show, playAgain, photos } = await getHolidayMessage({ year });
      if (!show) {
        visit.playedFor = viewer;
        return;
      }
      const [{ playHoliday }] = await Promise.all([
        import('$lib/frameleaf/holiday-moment'),
        import('$lib/frameleaf/holiday-moment.css'),
      ]);
      // Never on top of something the viewer has already opened.
      if (unmounted || document.querySelector('dialog[open], [role="dialog"]')) {
        return;
      }
      visit.playedFor = viewer;
      ({ remove } = playHoliday({
        art: '/frameleaf/holiday-card.webp',
        photos: photos.map(({ id, takenOn }) => ({
          src: getAssetMediaUrl({ id, size: AssetMediaSize.Preview }),
          label: labelOf(takenOn),
        })),
        again: playAgain,
        labels: {
          title: $t('frameleaf_holiday_title'),
          picture: $t('frameleaf_holiday_picture'),
          skip: $t('frameleaf_holiday_skip'),
          replay: $t('frameleaf_holiday_replay'),
          close: $t('frameleaf_holiday_close'),
          again: $t('frameleaf_holiday_again'),
        },
        // If this fails, the worst that happens is that it plays once more.
        onSeen: (playAgain) =>
          void updateHolidayMessage({ holidayMessageUpdateDto: { year, playAgain } }).catch(() => {}),
      }));
    };

    // A greeting is never worth an error message.
    play().catch(() => {});

    return () => {
      unmounted = true;
      remove?.();
    };
  });
</script>
