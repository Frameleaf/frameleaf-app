<script lang="ts" module>
  /** December 20 to 26 by the viewer's own clock. */
  export const isHoliday = (now = new Date()) => now.getMonth() === 11 && now.getDate() >= 20 && now.getDate() <= 26;

  /** Whose visit it has played on: once each, whatever is opened and closed; reloading is a new visit. */
  export const visit: { playedFor?: string } = {};
</script>

<script lang="ts">
  /**
   * FL-2415 (prototype): the holiday message over the library. The server remembers per account that it was
   * seen, and picks the photos; the story itself is loaded only when it is about to play.
   *
   * `/photos?holiday` plays it on any day, seen or not.
   */
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import {
    getBaseUrl,
    getHolidayMessage,
    updateHolidayMessage,
    type HolidayMessageResponseDto,
    type HolidayPhotoDto,
  } from '@frameleaf/sdk';
  import { toastManager } from '@frameleaf/ui';
  import { mount, onMount, unmount } from 'svelte';
  import { t, type Translations } from 'svelte-i18n';

  const LINES = 18;
  /** How often the replay link asks whether the photos are ready, and for how long. */
  const ASK_AGAIN_MS = 3000;
  const PATIENCE = 200;

  onMount(() => {
    const viewer = authManager.authenticated ? authManager.user.id : '';
    const replay = new URLSearchParams(location.search).has('holiday');
    // Browser tests run in December too, and would find it in front of the library.
    if (visit.playedFor === viewer || (!replay && (!isHoliday() || navigator.webdriver))) {
      return;
    }
    let remove: (() => void) | undefined;
    let closePhotos: (() => void) | undefined;
    let unmounted = false;
    const year = new Date().getFullYear();

    const play = async () => {
      const ask = () => getHolidayMessage(replay ? { year, replay } : { year });
      let message = await ask();
      if (message.preparing && replay && !unmounted) {
        toastManager.primary($t('frameleaf_holiday_preparing'));
        for (let tries = 0; message.preparing && tries < PATIENCE && !unmounted; tries++) {
          await new Promise((resolve) => setTimeout(resolve, ASK_AGAIN_MS));
          // The server may be restarting; ask again.
          message = await ask().catch(() => message);
        }
        if (message.preparing && !unmounted) {
          toastManager.danger($t('errors.something_went_wrong'));
        }
      }
      const { show, preparing, version, playAgain } = message;
      if (!show) {
        // Unprepared, it is not shown at all rather than half finished; the library asks again when it is next opened.
        if (!preparing) {
          visit.playedFor = viewer;
        }
        return;
      }
      const toPicture = ({ id, x, y }: HolidayPhotoDto) => ({
        src: `${getBaseUrl()}/holiday-message/photos/${id}?version=${version}`,
        focus: { x, y },
      });
      const toPictures = (chosen: (HolidayPhotoDto | undefined)[]) => chosen.map((photo) => photo && toPicture(photo));
      const picturesOf = ({ photos, lines }: HolidayMessageResponseDto) => ({
        photos: photos.map((photo) => toPicture(photo)),
        lights: toPictures([lines.snowman, lines.sleigh, lines.cookies, lines.pajamas]),
        frames: toPictures([lines.grandma, lines.dad, lines.moments]),
      });
      const [{ playStory }, { default: HolidayPhotos }] = await Promise.all([
        import('$lib/frameleaf/holiday-story'),
        import('./HolidayPhotos.svelte'),
        import('$lib/frameleaf/holiday-story.css'),
      ]);
      // Never on top of something the viewer has already opened.
      if (unmounted || document.querySelector('dialog[open], [role="dialog"]')) {
        return;
      }
      visit.playedFor = viewer;
      const story = playStory({
        art: '/frameleaf/holiday-card.webp',
        audio: '/frameleaf/holiday-story.mp3',
        sound: '/frameleaf/holiday-story.m4a',
        ...picturesOf(message),
        again: playAgain,
        labels: {
          heading: $t('frameleaf_holiday_heading'),
          length: $t('frameleaf_holiday_length'),
          open: $t('frameleaf_holiday_open'),
          notNow: $t('frameleaf_holiday_not_now'),
          pause: $t('frameleaf_holiday_pause'),
          resume: $t('frameleaf_holiday_resume'),
          mute: $t('frameleaf_holiday_mute'),
          unmute: $t('frameleaf_holiday_unmute'),
          skip: $t('frameleaf_holiday_skip'),
          picture: $t('frameleaf_holiday_picture'),
          replay: $t('frameleaf_holiday_replay'),
          close: $t('frameleaf_holiday_close'),
          again: $t('frameleaf_holiday_again'),
          change: $t('frameleaf_holiday_change'),
          save: $t('frameleaf_holiday_save'),
          saving: $t('frameleaf_holiday_saving'),
          saved: $t('frameleaf_holiday_saved'),
          unsaved: $t('frameleaf_holiday_unsaved'),
          cancel: $t('cancel'),
          file: `Frameleaf ${year}`,
          lines: Array.from({ length: LINES }, (_, index) =>
            $t(`frameleaf_holiday_line_${String(index + 1).padStart(2, '0')}` as Translations),
          ),
        },
        // Out of season there is nothing to remember: next year's message is still to come.
        // If saving fails, the worst that happens is that it plays once more.
        onSeen: isHoliday()
          ? (playAgain) => void updateHolidayMessage({ holidayMessageUpdateDto: { year, playAgain } }).catch(() => {})
          : undefined,
        onChange: () => {
          if (closePhotos) {
            return;
          }
          const photos = mount(HolidayPhotos, {
            target: document.body,
            props: {
              message,
              srcOf: (photo: HolidayPhotoDto) => toPicture(photo).src,
              onChange: (changed: HolidayMessageResponseDto) => {
                message = changed;
                story.change(picturesOf(changed));
              },
              onPlay: story.replay,
              onClosed: () => closePhotos?.(),
            },
          });
          closePhotos = () => {
            closePhotos = undefined;
            void unmount(photos);
          };
        },
      });
      ({ remove } = story);
    };

    // A greeting is never worth an error message.
    play().catch(() => document.querySelector('dialog.xmas')?.remove());

    return () => {
      unmounted = true;
      closePhotos?.();
      remove?.();
    };
  });
</script>
