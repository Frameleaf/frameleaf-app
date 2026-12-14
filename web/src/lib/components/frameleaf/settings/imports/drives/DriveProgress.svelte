<script lang="ts">
  /**
   * How far a check or an import is: the count in words with a bar under it (the mock's `Progress`).
   * Without a `total` the length is not known yet and the bar keeps moving. The words are a live
   * region, so a change is announced without taking the focus.
   */
  let {
    label,
    text,
    note,
    done,
    total,
  }: {
    /** What the bar measures, for a screen reader. */
    label: string;
    /** "2,140 of 6,930 photos and videos added". */
    text: string;
    /** "paused", "waiting", "stopped". */
    note?: string;
    done?: number;
    total?: number;
  } = $props();

  const percent = $derived(
    total && done !== undefined ? Math.round(Math.min(1, Math.max(0, done / total)) * 100) : undefined,
  );
</script>

<div class="drive-progress">
  <p role="status">
    <strong>{text}</strong>
    {#if note}<span>· {note}</span>{/if}
  </p>
  <div
    class="track"
    class:is-open={percent === undefined}
    role="progressbar"
    aria-label={label}
    aria-valuemin={0}
    aria-valuemax={100}
    aria-valuenow={percent}
    aria-valuetext={note ? `${text} · ${note}` : text}
  >
    <span style:width={percent === undefined ? undefined : `${percent}%`}></span>
  </div>
</div>

<style>
  .drive-progress {
    display: grid;
    gap: var(--fl-space-3);
  }
  p {
    margin: 0;
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }
  strong {
    font-weight: 600;
  }
  p span {
    color: var(--fl-muted);
  }
  .track {
    height: 4px;
    overflow: hidden;
    background: var(--fl-border);
    border-radius: 999px;
  }
  .track span {
    display: block;
    height: 100%;
    background: var(--fl-accent);
    border-radius: inherit;
  }
  .track.is-open span {
    width: 35%;
    animation: drive-progress-slide 1.4s ease-in-out infinite alternate;
  }
  @keyframes drive-progress-slide {
    to {
      transform: translateX(186%);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .track.is-open span {
      width: 100%;
      opacity: 0.4;
      animation: none;
    }
  }
</style>
