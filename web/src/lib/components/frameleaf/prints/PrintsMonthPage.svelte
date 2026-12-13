<script lang="ts">
  import type { CalendarMonth } from '$lib/frameleaf/prints/api';
  import type { PrintPhoto } from '$lib/frameleaf/prints/photos';
  import { holidayKey, monthGrid, monthNames, weekdayNames } from '$lib/frameleaf/prints/prints';
  import { locale } from '$lib/stores/preferences.store';

  /** One real month page (mock `MonthPage`): the month's photo, then its weeks, holidays named under their day. */
  let {
    entry,
    photo,
    weekStart,
    holidays,
    small = false,
  }: {
    entry: CalendarMonth;
    photo: PrintPhoto | undefined;
    weekStart: 0 | 1;
    holidays: Record<string, string>;
    small?: boolean;
  } = $props();

  const name = $derived(monthNames($locale)[entry.month]);
  const weeks = $derived(monthGrid(entry.year, entry.month, weekStart));
  const order = $derived(Array.from({ length: 7 }, (_, index) => (index + weekStart) % 7));
  const long = $derived(weekdayNames($locale, 'long'));
  const shown = $derived(weekdayNames($locale, small ? 'narrow' : 'short'));
  const holiday = (day: number | null) => (day ? holidays[holidayKey(entry.month, day)] : undefined);
</script>

<div class="pb-month" class:is-small={small}>
  <span class="pb-month-photo">
    {#if photo}<img src={small ? photo.thumb : photo.image} alt={small ? '' : photo.name} />{/if}
  </span>
  <div class="pb-month-body">
    <strong>{small ? name : `${name} ${entry.year}`}</strong>
    <table aria-label={small ? undefined : `${name} ${entry.year}`} aria-hidden={small || undefined}>
      <thead>
        <tr>
          {#each order as day (day)}<th scope="col" abbr={long[day]}>{shown[day]}</th>{/each}
        </tr>
      </thead>
      <tbody>
        {#each weeks as week, at (at)}
          <tr>
            {#each week as day, cell (cell)}
              {@const named = holiday(day)}
              <td class:is-holiday={!!named}>
                {#if day}<span>{day}</span>{/if}
                {#if !small && named}<small>{named}</small>{/if}
              </td>
            {/each}
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
</div>
