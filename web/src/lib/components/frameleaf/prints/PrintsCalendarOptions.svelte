<script lang="ts">
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import PrintsChoice from '$lib/components/frameleaf/prints/PrintsChoice.svelte';
  import PrintsNotice from '$lib/components/frameleaf/prints/PrintsNotice.svelte';
  import PrintsQty from '$lib/components/frameleaf/prints/PrintsQty.svelte';
  import PrintsSaveStatus from '$lib/components/frameleaf/prints/PrintsSaveStatus.svelte';
  import type { CalendarDocument, PrintCatalogue } from '$lib/frameleaf/prints/api';
  import { holidayRegion, restartCalendar } from '$lib/frameleaf/prints/editors';
  import { monthNames } from '$lib/frameleaf/prints/prints';
  import type { AutosaveStatus } from '$lib/frameleaf/prints/project-autosave';
  import { formatMoney } from '$lib/frameleaf/number-format';
  import { locale } from '$lib/stores/preferences.store';
  import type { Snippet } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  /** "Your calendar" (mock `CalendarEditor` side panel): start month, holidays, week start, size, copies, price. */
  let {
    catalogue,
    calendar,
    copies,
    status,
    onChange,
    onCopies,
    onRetry,
    children,
  }: {
    catalogue: PrintCatalogue;
    calendar: CalendarDocument;
    copies: number;
    status: AutosaveStatus;
    onChange: (calendar: CalendarDocument) => void;
    onCopies: (copies: number) => void;
    onRetry: () => void;
    children?: Snippet;
  } = $props();

  const id = $props.id();
  const months = $derived(monthNames($locale));
  const money = (cents: number) => formatMoney(cents, catalogue.currency, $locale);
  const regions = $derived(catalogue.holidayRegions);
  const none = $derived(regions[0] ?? 'No holidays');
  // What the person is typing in Holidays; it follows the calendar until they type.
  let typed = $derived(calendar.region === none ? '' : calendar.region);
  /** Undefined for a draft in a size that is no longer sold. */
  const size = $derived(catalogue.calendarSizes.find((entry) => entry.id === calendar.sizeId));
  const borrowed = $derived(calendar.months.filter((entry) => entry.borrowed));
  const list = (names: string[]) => new Intl.ListFormat($locale ?? undefined, { type: 'conjunction' }).format(names);

  function pickRegion() {
    const words = typed.trim();
    const region = words ? holidayRegion(regions, words) : none;
    if (words && region === none && words.toLowerCase() !== none.toLowerCase()) {
      // Not a region the lab knows: keep what was there.
      typed = calendar.region === none ? '' : calendar.region;
      return;
    }
    typed = region === none ? '' : region;
    if (region !== calendar.region) {
      onChange({ ...calendar, region });
    }
  }
</script>

<aside class="pb-side" aria-label={$t('frameleaf_prints_calendar_options')}>
  <div class="pb-card">
    <h2>{$headingName($t('frameleaf_prints_calendar_your_calendar'))}</h2>
    <label>
      {$t('frameleaf_prints_calendar_starts_in')}
      <select
        value={calendar.start}
        onchange={(event) => onChange(restartCalendar(calendar, Number(event.currentTarget.value)))}
      >
        {#each months as name, index (index)}
          <option value={index}>{name} {calendar.year}</option>
        {/each}
      </select>
    </label>
    <label>
      {$t('frameleaf_prints_calendar_holidays')}
      <input
        type="search"
        list="{id}-regions"
        autocomplete="off"
        placeholder={$t('frameleaf_prints_calendar_no_holidays')}
        value={typed}
        oninput={(event) => (typed = event.currentTarget.value)}
        onchange={pickRegion}
      />
    </label>
    <datalist id="{id}-regions">
      {#each regions.slice(1) as region (region)}<option value={region}></option>{/each}
    </datalist>
    <div class="pb-field">
      <span>{$t('frameleaf_prints_calendar_week_starts')}</span>
      <PrintsChoice
        label={$t('frameleaf_prints_calendar_week_starts')}
        value={String(calendar.weekStart)}
        onChange={(value) => onChange({ ...calendar, weekStart: value === '1' ? 1 : 0 })}
        options={[
          { value: '0', label: $t('frameleaf_prints_calendar_sunday') },
          { value: '1', label: $t('frameleaf_prints_calendar_monday') },
        ]}
      />
    </div>
    <div class="pb-field">
      <span>{$t('frameleaf_prints_size')}</span>
      <PrintsChoice
        label={$t('frameleaf_prints_size')}
        stack
        value={calendar.sizeId}
        onChange={(sizeId) => onChange({ ...calendar, sizeId })}
        options={catalogue.calendarSizes.map((entry) => ({
          value: entry.id,
          label: entry.label,
          detail: money(entry.price),
        }))}
      />
    </div>
    <div class="pb-field is-row">
      <span>{$t('frameleaf_prints_copies')}</span>
      <PrintsQty label={$t('frameleaf_prints_copies')} value={copies} onChange={onCopies} />
    </div>
    <dl class="pb-sums">
      <div class="is-total">
        <dt>{$t('frameleaf_prints_price')}</dt>
        <dd aria-live="polite">{size ? money(size.price * copies) : '—'}</dd>
      </div>
    </dl>
    {@render children?.()}
    <PrintsSaveStatus {status} {onRetry} />
  </div>
  {#if !size}
    <PrintsNotice tone="warning" title={$t('frameleaf_prints_size_not_sold')} />
  {/if}
  {#if borrowed.length > 0}
    <PrintsNotice
      tone="info"
      title={$t('frameleaf_prints_calendar_borrowed_title', { values: { count: borrowed.length } })}
    >
      {$t('frameleaf_prints_calendar_borrowed_text', {
        values: { months: list(borrowed.map((entry) => months[entry.month])) },
      })}
    </PrintsNotice>
  {/if}
</aside>
