/**
 * FL-1930: a video's own start timecode, as the camera or recorder wrote it.
 *
 * ffprobe reports it as a `timecode` tag on the container, on the picture stream or on a `tmcd`
 * data track. The label is `HH:MM:SS:FF`; a drop-frame label has `;` before the frames (some
 * writers use `.`, which is stored as `;`). Anything else is not a timecode and is left out.
 */
const TIMECODE = /^(\d{2}):([0-5]\d):([0-5]\d)([:;.])(\d{2,3})$/;

export const parseSourceTimecode = (value: unknown): string | null => {
  if (typeof value !== 'string') {
    return null;
  }
  const match = TIMECODE.exec(value.trim());
  if (!match) {
    return null;
  }
  const [, hours, minutes, seconds, separator, frames] = match;
  return `${hours}:${minutes}:${seconds}${separator === ':' ? ':' : ';'}${frames}`;
};

type TaggedStream = { codec_type?: string; codec_tag_string?: unknown; tags?: Record<string, unknown> };

/**
 * The first usable timecode of a probed file: the container's, then a picture stream's, then a
 * timecode (`tmcd`) track's, then any other stream's.
 */
export const sourceTimecodeOf = (probe: {
  format?: { tags?: Record<string, unknown> };
  streams?: readonly TaggedStream[];
}): string | null => {
  const streams = probe.streams ?? [];
  const candidates = [
    probe.format?.tags?.timecode,
    ...streams.filter((stream) => stream.codec_type === 'video').map((stream) => stream.tags?.timecode),
    ...streams.filter((stream) => stream.codec_tag_string === 'tmcd').map((stream) => stream.tags?.timecode),
    ...streams.map((stream) => stream.tags?.timecode),
  ];
  for (const candidate of candidates) {
    const timecode = parseSourceTimecode(candidate);
    if (timecode) {
      return timecode;
    }
  }
  return null;
};

/** The rates a camera's timecode counts at; NTSC ones as their exact fractions. */
const TIMECODE_RATES = [24, 25, 30, 48, 50, 60, 100, 120].flatMap((rate) =>
  rate % 25 === 0 ? [rate] : [(rate * 1000) / 1001, rate],
);

/**
 * Where a timecode label falls in real seconds at this frame rate, as editors count it: the label's
 * frame number (drop-frame labels skip numbers, never frames) over the exact rate. The stored rate is
 * a stream's average, so it is snapped to the nearest standard rate first (a variable-rate phone clip
 * at 29.92 counts at 30000/1001). Null without a usable label, or a rate within 3% of none.
 */
export const sourceTimecodeSeconds = (label: string | null | undefined, fps: number | null | undefined) => {
  const match = label ? TIMECODE.exec(label) : null;
  if (!match || !fps || !(fps > 0)) {
    return null;
  }
  let rate = TIMECODE_RATES[0];
  for (const standard of TIMECODE_RATES) {
    if (Math.abs(standard - fps) < Math.abs(rate - fps)) {
      rate = standard;
    }
  }
  if (Math.abs(rate - fps) > rate * 0.03) {
    return null;
  }
  const nominal = Math.round(rate);
  const [hours, minutes, seconds, frames] = [match[1], match[2], match[3], match[5]].map(Number);
  let count = ((hours * 60 + minutes) * 60 + seconds) * nominal + frames;
  if (match[4] !== ':' && (nominal === 30 || nominal === 60)) {
    const totalMinutes = hours * 60 + minutes;
    count -= (nominal / 15) * (totalMinutes - Math.floor(totalMinutes / 10));
  }
  return count / rate;
};
