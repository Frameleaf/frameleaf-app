/**
 * FL-784: what a partner receives, as the web's scope sheet holds it while the owner chooses, and
 * the words for it on a partner row ("3 albums, 2 people, since 2020"). The server keeps the scope
 * and counts what it sends (FL-774); nothing here decides what is shared.
 */
import { PartnerScopeMode, type PartnerScopeDto, type PartnerScopeUpdateDto } from '@frameleaf/sdk';
import { formatDate } from '$lib/frameleaf/date-format';

export type PartnerScopeDraft = {
  mode: PartnerScopeMode;
  /** YYYY-MM-DD: only items taken on or after this day. */
  sinceDate: string | null;
  albumIds: string[];
  personIds: string[];
  folders: string[];
};

export const everythingDraft = (): PartnerScopeDraft => ({
  mode: PartnerScopeMode.Everything,
  sinceDate: null,
  albumIds: [],
  personIds: [],
  folders: [],
});

export const draftFromScope = (scope?: PartnerScopeDto | null): PartnerScopeDraft =>
  scope && scope.mode === PartnerScopeMode.Chosen
    ? {
        mode: PartnerScopeMode.Chosen,
        sinceDate: scope.sinceDate,
        albumIds: scope.albums.map(({ id }) => id),
        personIds: scope.people.map(({ id }) => id),
        folders: [...scope.folders],
      }
    : everythingDraft();

/** "Only what I choose" with nothing in it: the server refuses it, so Save stays off. */
export const scopeDraftIsEmpty = (draft: PartnerScopeDraft) =>
  draft.mode === PartnerScopeMode.Chosen &&
  draft.sinceDate === null &&
  draft.albumIds.length + draft.personIds.length + draft.folders.length === 0;

/** The request for a draft. Everything names nothing, so what was ticked before is not sent. */
export const scopeUpdateDto = (draft: PartnerScopeDraft): PartnerScopeUpdateDto =>
  draft.mode === PartnerScopeMode.Everything
    ? { mode: PartnerScopeMode.Everything }
    : {
        mode: PartnerScopeMode.Chosen,
        sinceDate: draft.sinceDate,
        albumIds: draft.albumIds,
        personIds: draft.personIds,
        folders: draft.folders,
      };

/** The years "From a date" offers: this year and the four before it, then further back in wider steps. */
export const sinceYears = (thisYear: number) => [0, 1, 2, 3, 4, 6, 8, 11].map((back) => thisYear - back);

export const sinceDateOfYear = (year: number) => `${String(year).padStart(4, '0')}-01-01`;

/** The year a start date stands for when it is the first day of one, as the sheet saves it. */
export const sinceYearOf = (sinceDate: string | null) => {
  const match = sinceDate ? /^(\d{4})-01-01$/.exec(sinceDate) : null;
  return match ? Number(match[1]) : null;
};

/** A start date in words: its year when it is the first day of one, otherwise the day itself. */
export const sinceLabel = (sinceDate: string, locale?: string) => {
  const year = sinceYearOf(sinceDate);
  return year === null
    ? formatDate(`${sinceDate}T00:00:00Z`, { dateStyle: 'medium', timeZone: 'UTC' }, locale)
    : String(year);
};

/** The last part of a folder's path, which is all a partner row or the partner's own view says of it. */
export const folderName = (path: string) => path.split('/').findLast(Boolean) ?? path;

/** `$t`, as far as the summary needs it (its keys are checked against the catalogue where it is passed). */
type Say = (
  key:
    | 'partner_scope_everything'
    | 'partner_scope_summary_folders'
    | 'partner_scope_summary_albums'
    | 'partner_scope_summary_people'
    | 'partner_scope_summary_since'
    | 'partner_scope_summary_everything_since'
    | 'partner_scope_summary_nothing',
  options?: { values: Record<string, string | number> },
) => string;

/** The chip on a partner row: "Everything", or "3 albums, 2 people, since 2020". */
export const partnerScopeSummary = (
  scope: { mode: PartnerScopeMode; folders: number; albums: number; people: number; sinceDate: string | null },
  say: Say,
  locale?: string,
) => {
  if (scope.mode === PartnerScopeMode.Everything) {
    return say('partner_scope_everything');
  }
  const parts = [
    scope.folders > 0 ? say('partner_scope_summary_folders', { values: { count: scope.folders } }) : '',
    scope.albums > 0 ? say('partner_scope_summary_albums', { values: { count: scope.albums } }) : '',
    scope.people > 0 ? say('partner_scope_summary_people', { values: { count: scope.people } }) : '',
  ].filter(Boolean);
  if (scope.sinceDate) {
    const date = sinceLabel(scope.sinceDate, locale);
    parts.push(
      say(parts.length > 0 ? 'partner_scope_summary_since' : 'partner_scope_summary_everything_since', {
        values: { date },
      }),
    );
  }
  if (parts.length === 0) {
    return say('partner_scope_summary_nothing');
  }
  return new Intl.ListFormat(locale && locale !== 'default' ? locale : undefined, {
    style: 'short',
    type: 'unit',
  }).format(parts);
};

export const summaryOfScope = (scope: PartnerScopeDto | undefined, say: Say, locale?: string) =>
  partnerScopeSummary(
    {
      mode: scope?.mode ?? PartnerScopeMode.Everything,
      folders: scope?.folders.length ?? 0,
      albums: scope?.albums.length ?? 0,
      people: scope?.people.length ?? 0,
      sinceDate: scope?.sinceDate ?? null,
    },
    say,
    locale,
  );
