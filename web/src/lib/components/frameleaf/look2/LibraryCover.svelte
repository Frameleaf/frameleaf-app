<script lang="ts">
  /**
   * The top of an Everyday photo page: its newest day's best photo behind the top bar and the sidebar, and over
   * it that day (the Library itself) or the page's name. The photo is drawn on the body, under the whole app,
   * and `data-fl-cover` on the page makes what is over it see-through (look2-library.css). It scrolls away with
   * the photos and is gone before they reach it.
   */
  import Portal from '$lib/elements/Portal.svelte';
  import { formatLuxon } from '$lib/frameleaf/date-format';
  import { libraryCover, type LibraryCover } from '$lib/frameleaf/library-cover';
  import type { TimelineManager } from '$lib/managers/timeline-manager/timeline-manager.svelte';
  import { getAssetMediaUrl } from '$lib/utils';
  import { fromTimelinePlainDate } from '$lib/utils/timeline-util';
  import { AssetMediaSize, LibraryCover as CoverSize } from '@frameleaf/sdk';
  import { locale, t } from 'svelte-i18n';

  type Props = {
    title: string;
    count: number | null;
    manager: TimelineManager;
    /** The element the photos scroll in. */
    root?: HTMLElement;
    /** The Library itself is named after its newest day; every other page keeps its name. */
    named: boolean;
    /** False where no photo may stand at the top (the Locked page). Elsewhere `libraryCover` leaves Locked ones out. */
    picture: boolean;
    /** View > Top of the Page (FL-2558). Off is the page's name alone. */
    size?: CoverSize;
    /** The photos start with the newest, so the day over the picture is the latest one. */
    newestFirst?: boolean;
  };

  let { title, count, manager, root, named, picture, size = CoverSize.Full, newestFirst = true }: Props = $props();

  let cover = $state.raw<LibraryCover | null>(null);
  let coverMonth: string | undefined;
  $effect(() => {
    // ponytail: the first day in the page's own order; sorted oldest first that is the oldest day.
    const month = picture && size !== CoverSize.Off ? manager.months[0] : undefined;
    const day = month?.timelineDays[0];
    const next = day && libraryCover(day.viewerAssets.flatMap(({ asset }) => asset ?? []));
    // Kept only while its own month is scrolled away and let go of. A month that is there without a photo for
    // it, or gone, means the photo was locked, hidden or deleted, so it goes from here too.
    if (next || !month || month.isLoaded || month.viewId !== coverMonth) {
      cover = next ?? null;
      coverMonth = month?.viewId;
    }
  });

  const day = $derived(
    named && cover && !cover.asset.dateAccuracy ? fromTimelinePlainDate(cover.asset.localDateTime) : null,
  );
  const line = $derived.by(() => {
    if (!day || !cover) {
      return count === null ? '' : $t('items_count', { values: { count } });
    }
    const thisYear = day.year === new Date().getFullYear();
    const names = new Intl.ListFormat($locale ?? 'en', { type: 'conjunction' }).format(cover.people);
    return $t('frameleaf_library_cover_line', {
      values: {
        date: formatLuxon(
          day,
          { month: 'long', day: 'numeric', ...(!thisYear && { year: 'numeric' }) },
          $locale ?? undefined,
        ),
        withPeople: names ? 'yes' : 'no',
        people: names,
        withPlace: cover.place ? 'yes' : 'no',
        place: cover.place ?? '',
      },
    });
  });

  let art = $state<HTMLElement>();
  $effect(() => {
    if (!cover) {
      return;
    }
    document.documentElement.dataset.flCover = '';
    return () => delete document.documentElement.dataset.flCover;
  });
  $effect(() => {
    if (!root || !art) {
      return;
    }
    const element = art;
    const follow = (event?: Event) => {
      const scroller = event?.target;
      const cards = scroller instanceof HTMLElement && scroller.matches('.fl-tl-cards-scroll');
      if (event && !cards && !(scroller instanceof HTMLElement && scroller.matches('.fl-timeline-scroll'))) {
        return;
      }
      const top = cards ? scroller.scrollTop : manager.scrollTop;
      element.style.translate = `0 ${-Math.min(top, element.offsetHeight)}px`;
      element.style.opacity = String(Math.max(0, 1 - top / 420));
    };
    follow();
    // eslint-disable-next-line unicorn/prefer-observer-apis -- the cover moves with every step of the scroll
    root.addEventListener('scroll', follow, { capture: true, passive: true });
    return () => root.removeEventListener('scroll', follow, { capture: true });
  });
</script>

<div class="fl2-cover-title" class:has-picture={!!cover} data-size={size}>
  <!-- A weekday alone was read as today's (FL-2558). -->
  {#if day && newestFirst}<p class="fl2-cover-label">{$t('frameleaf_library_cover_latest')}</p>{/if}
  <!-- The page's name first for a screen reader: "Sunday" alone says nothing about where it is. -->
  <h1>
    {#if day}<span class="fl2-sr">{title}, </span>{day.toFormat('cccc')}{:else}{title}{/if}
  </h1>
  {#if line}<p data-testid="frameleaf-result-count">{line}</p>{/if}
</div>

{#if cover}
  <Portal target="body">
    <!-- It ends where the photos begin: with nothing between the title and them it stood out below the first date. -->
    <div
      class="fl2-cover"
      data-size={size}
      bind:this={art}
      style:max-height={manager.topSectionHeight > 0
        ? `calc(var(--fl-topbar-height-phone) + ${manager.topSectionHeight}px)`
        : undefined}
      aria-hidden="true"
    >
      <img src={getAssetMediaUrl({ id: cover.asset.id, size: AssetMediaSize.Preview })} alt="" draggable="false" />
    </div>
  </Portal>
{/if}
