<script lang="ts">
  import {
    FONTS,
    INK,
    LINE_HEIGHT,
    photoFrame,
    shapePath,
    type DesignPhotos,
    type DesignSide,
    type PrintDesign,
  } from '$lib/frameleaf/prints/design';
  import type { DesignArea } from '$lib/frameleaf/prints/design-store';
  import { HOLIDAY_YEAR, holidayKey, monthGrid, monthNames } from '$lib/frameleaf/prints/prints';

  /**
   * One side of a design as it will be printed (FL-2552), in millimetres. With `calendar`, a month also gets its days,
   * as the lab prints them: in English, like the print. `empty` is written in spaces that have no photo.
   */
  let {
    side,
    area,
    photos,
    calendar,
    holidays = {},
    productId = '',
    empty = '',
  }: {
    side: DesignSide;
    area: DesignArea;
    photos: DesignPhotos;
    calendar?: PrintDesign['calendar'];
    /** The days off of the calendar's region, by `MM-DD`. */
    holidays?: Record<string, unknown>;
    productId?: string;
    empty?: string;
  } = $props();

  const id = $props.id();
  const days = $derived(side.areaId === 'month' ? calendar : undefined);
  // The picture is this share of a month's page; its days are below it, or beside it on a desk calendar.
  const beside = $derived(productId === 'deskcal');
  const page = $derived(
    days
      ? {
          width: beside ? (area.widthMm * 210) / 120 : area.widthMm,
          height: beside ? area.heightMm : area.heightMm / 0.62,
        }
      : { width: area.widthMm, height: area.heightMm },
  );
  const month = $derived.by(() => {
    if (!days) {
      return undefined;
    }
    const at = days.start + side.page;
    const shown = days.year + Math.floor(at / 12);
    const weeks = monthGrid(shown, at % 12, days.weekStart);
    const left = (beside ? area.widthMm : 0) + area.safeMm;
    const top = (beside ? 0 : area.heightMm) + area.safeMm;
    const row = (page.height - top - area.safeMm) / (weeks.length + 2.2);
    const column = (page.width - left - area.safeMm) / 7;
    return {
      weeks,
      at: at % 12,
      holidays: shown === HOLIDAY_YEAR ? Object.keys(holidays) : [],
      left,
      top,
      row,
      column,
      size: Math.min(row * 0.6, column * 0.45),
      name: `${monthNames('en')[at % 12]} ${shown}`,
      initials: days.weekStart === 1 ? 'MTWTFSS' : 'SMTWTFS',
      sunday: days.weekStart === 1 ? 6 : 0,
    };
  });
  const line = (x1: number, y1: number, x2: number, y2: number) =>
    `M${x1 * area.widthMm} ${y1 * area.heightMm}L${x2 * area.widthMm} ${y2 * area.heightMm}`;
  const turn = (by: number, { width, height }: { width: number; height: number }) =>
    by === 90
      ? `translate(${height} 0) rotate(90)`
      : by === 180
        ? `translate(${width} ${height}) rotate(180)`
        : by === 270
          ? `translate(0 ${width}) rotate(270)`
          : '';
</script>

<svg class="pb-design" viewBox="0 0 {page.width} {page.height}" aria-hidden="true">
  <defs>
    <clipPath id="{id}-side"><path d={shapePath(area.shape, 0, 0, area.widthMm, area.heightMm)} /></clipPath>
  </defs>
  <g clip-path="url(#{id}-side)">
    {#if side.background}<rect width={area.widthMm} height={area.heightMm} fill={side.background} />{/if}
    {#if productId === 'postcard' && side.areaId === 'back'}
      <!-- fl-tokens-allow: printed ink, the same in every theme -->
      <g fill="none" stroke="#8a949b" stroke-width={area.widthMm / 400}>
        <path
          d={line(0.5, 0.12, 0.5, 0.88) +
            [0, 1, 2, 3].map((row) => line(0.56, 0.5 + row * 0.11, 0.94, 0.5 + row * 0.11)).join('')}
        />
        <rect x={area.widthMm * 0.8} y={area.heightMm * 0.1} width={area.widthMm * 0.14} height={area.heightMm * 0.2} />
      </g>
    {/if}
    {#each side.elements as element, index (index)}
      {#if element.t === 'image'}
        {@const photo = element.assetId ? photos[element.assetId] : undefined}
        {@const frame = photoFrame(element, area, photo ?? { width: 1, height: 1 })}
        {@const { left, top, width, height } = frame.box}
        <clipPath id="{id}-{index}"><path d={shapePath(element.shape, left, top, width, height)} /></clipPath>
        <g clip-path="url(#{id}-{index})">
          {#if photo}
            <image
              href={photo.image}
              width={photo.width}
              height={photo.height}
              preserveAspectRatio="none"
              transform="translate({frame.left} {frame.top}) scale({frame.scale}) {turn(element.turn, photo)}"
            />
          {:else}
            <rect class="pb-design-space" x={left} y={top} {width} {height} />
            {#if empty && !element.assetId}
              <text
                class="pb-design-empty"
                x={left + width / 2}
                y={top + height / 2}
                font-size={Math.min(width / 9, height / 5, area.heightMm * 0.05)}>{empty}</text
              >
            {/if}
          {/if}
        </g>
      {:else}
        {@const font = FONTS[element.font]}
        {@const size = element.size * area.heightMm}
        {@const lines = element.text.split('\n')}
        <text
          font-family={font.family}
          font-weight={font.weight}
          font-size={size}
          fill={element.color}
          text-anchor="middle"
        >
          {#each lines as words, at (at)}
            <tspan
              style:white-space="pre"
              x={element.x * area.widthMm}
              y={element.y * area.heightMm + ((at - (lines.length - 1) / 2) * LINE_HEIGHT + font.middle) * size}
              >{words}</tspan
            >
          {/each}
        </text>
      {/if}
    {/each}
  </g>
  {#if month}
    {@const { left, top, row, column, size } = month}
    <g font-family={FONTS.sans.family} font-weight={FONTS.sans.weight} fill={INK} text-anchor="middle">
      <!-- fl-tokens-allow: paper is white in every theme -->
      <rect
        x={beside ? area.widthMm : 0}
        y={beside ? 0 : area.heightMm}
        width={page.width}
        height={page.height}
        fill="#ffffff"
      />
      <text x={left + column * 0.25} y={top + row * 0.6 + size * 0.5} font-size={size * 1.5} text-anchor="start"
        >{month.name}</text
      >
      {#each month.initials as initial, at (at)}
        <text x={left + column * (at + 0.5)} y={top + row * 1.7 + size * 0.27} font-size={size * 0.8}>{initial}</text>
      {/each}
      {#each month.weeks as week, down (down)}
        {#each week as day, at (at)}
          {#if day !== null}
            <!-- fl-tokens-allow: printed ink, the same in every theme -->
            <text
              x={left + column * (at + 0.5)}
              y={top + row * (down + 2.7) + size * 0.34}
              font-size={size}
              fill={at === month.sunday || month.holidays.includes(holidayKey(month.at, day)) ? '#b3261e' : INK}
              >{day}</text
            >
          {/if}
        {/each}
      {/each}
    </g>
  {/if}
</svg>
