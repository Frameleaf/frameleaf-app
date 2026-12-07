import type { WorkflowScheduleDto } from '@frameleaf/sdk';
import { discoverySearchRequest, type DiscoveryQuery } from '$lib/components/discovery/query';
import { cloneJson, emptyDraft, type WorkflowDraft } from './workflows';

/**
 * FL-1970: the closeness typed words are stored with until the library's own suggestion arrives (the
 * preview's `suggestedMaxDistance`), and when there is none. Strict enough to match nothing on the
 * search models, where words sit 0.7 to 1.0 from the photos they describe. The editor replaces it with
 * the suggestion whenever it finds it, so a search saved as an automation gets the suggestion too.
 */
export const LOOKS_LIKE_FALLBACK_DISTANCE = 0.4;

/** FL-1970: the longest typed words the server keeps (`WorkflowSourceSchema`, server `workflow-source.ts`). */
export const LOOKS_LIKE_MAX_LENGTH = 2000;

/** FL-1970: the preview's closeness suggestion for typed words, with the words it was asked for. */
export type LooksLikeSuggestion = {
  query: string;
  /** Absent when nothing looks like the words, or when it could not be worked out (`unavailable`). */
  suggested?: number;
  loosest?: number;
  /** The closeness could not be worked out this time; not the same as nothing looking like the words. */
  unavailable?: boolean;
};

/** Compile once, so saved-search edits and date shortcuts cannot change an existing rule. */
export function workflowFromSearch(query: DiscoveryQuery, name = ''): WorkflowDraft {
  if (query.mode === 'speech') {
    throw new Error('Spoken words cannot be copied into a workflow');
  }
  const request = discoverySearchRequest(query);
  return {
    ...emptyDraft('AssetChanged'),
    name: name || null,
    source: {
      filter: cloneJson(request.filter ?? {}),
      ...(request.imageEnrichment && { imageEnrichment: request.imageEnrichment }),
      ...(request.queryAssetId
        ? { semantic: { queryAssetId: request.queryAssetId, maxDistance: 0.4 } }
        : request.query
          ? { semantic: { query: request.query, maxDistance: LOOKS_LIKE_FALLBACK_DISTANCE } }
          : {}),
    },
  };
}

/**
 * "When it runs" (FL-1815): the server stores a cron line, the screen never shows one. `custom` is a
 * line saved earlier that these choices cannot say; it is kept as it is until it is replaced.
 */
export type ScheduleControls = {
  frequency: 'hourly' | 'daily' | 'weekly' | 'days' | 'monthly' | 'yearly' | 'custom';
  time: string;
  weekday: string;
  /** Days of the week, 0 is Sunday; for `days`, and the one day of `weekly`. */
  days: number[];
  /** Day of the month, 1 to 28 so every month has it; for `monthly` and `yearly`. */
  monthDay: number;
  /** 1 is January; for `yearly`. */
  month: number;
  cron: string;
};

const NUMBER = /^\d+$/;
const MONTH_DAY = /^([1-9]|1\d|2[0-8])$/;
const MONTH = /^([1-9]|1[0-2])$/;
const within = (value: string | undefined, max: number) => NUMBER.test(value ?? '') && Number(value) <= max;

export function scheduleControls(schedule: WorkflowScheduleDto): ScheduleControls {
  const cron = typeof schedule.cron === 'string' ? schedule.cron : '';
  const [minute, hour, day, month, weekday, extra] = cron.trim().split(/\s+/, 6);
  const simple = extra === undefined && within(minute, 59);
  const everyDay = simple && day === '*' && month === '*';
  const timed = everyDay && within(hour, 23);
  const clock = simple && within(hour, 23) && weekday === '*';
  const days = /^[0-6](,[0-6])*$/.test(weekday ?? '')
    ? [...new Set(weekday.split(',').map(Number))].sort((a, b) => a - b)
    : [];
  return {
    frequency:
      everyDay && hour === '*' && weekday === '*'
        ? 'hourly'
        : timed && weekday === '*'
          ? 'daily'
          : timed && days.length === 1
            ? 'weekly'
            : timed && days.length > 1
              ? 'days'
              : clock && MONTH_DAY.test(day ?? '') && month === '*'
                ? 'monthly'
                : clock && MONTH_DAY.test(day ?? '') && MONTH.test(month ?? '')
                  ? 'yearly'
                  : 'custom',
    time: `${within(hour, 23) ? hour.padStart(2, '0') : '09'}:${within(minute, 59) ? minute.padStart(2, '0') : '00'}`,
    weekday: String(days[0] ?? 1),
    days: days.length > 0 ? days : [1, 3, 5],
    monthDay: MONTH_DAY.test(day ?? '') ? Number(day) : 1,
    month: MONTH.test(month ?? '') ? Number(month) : 1,
    cron,
  };
}

export function workflowSchedule(controls: ScheduleControls): WorkflowScheduleDto {
  if (controls.frequency === 'custom') {
    return { cron: controls.cron };
  }
  const [hour, minute] = controls.time.split(':').map(Number);
  const days = [...new Set(controls.days)].sort((a, b) => a - b).join(',');
  const { frequency } = controls;
  const monthly = frequency === 'monthly' || frequency === 'yearly';
  return {
    cron: `${minute || 0} ${frequency === 'hourly' ? '*' : hour || 0} ${monthly ? controls.monthDay : '*'} ${
      frequency === 'yearly' ? controls.month : '*'
    } ${frequency === 'weekly' ? controls.weekday : frequency === 'days' && days ? days : '*'}`,
  };
}
