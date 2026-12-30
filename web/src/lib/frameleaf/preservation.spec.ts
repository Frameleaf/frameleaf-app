import {
  MediaOperationKind,
  MediaOperationStatus,
  PreservationPackageStatus,
  PreservationRestoreStatus,
  PreservationSupportCategory,
  PreservationSupportLevel,
  PreservationVerificationStatus,
  type MediaOperationDto,
  type PreservationPackageDto,
} from '@frameleaf/sdk';
import {
  defaultPackageName,
  emptyScope,
  findingKey,
  groupSupport,
  hasRoomFor,
  isOperationActive,
  packageState,
  pollDelay,
  reasonKey,
  restoreState,
  restoreStep,
  scopeLabelKey,
  PRESERVATION_MAX_SELECTED,
  scopeToRequest,
  searchScope,
  selectionForPreservation,
  selectionShortfall,
  supportLevelKey,
} from './preservation';
import { emptyPaletteCatalog } from './search-palette';

const operation = (status: MediaOperationStatus, kind = MediaOperationKind.PreservationExport) =>
  ({ status, kind }) as MediaOperationDto;

const packageOf = (overrides: Partial<PreservationPackageDto> = {}) =>
  ({
    status: PreservationPackageStatus.Ready,
    operation: null,
    verification: null,
    ...overrides,
  }) as PreservationPackageDto;

describe('scopeToRequest', () => {
  it('asks for the whole library, favourites or chosen albums', () => {
    expect(scopeToRequest(emptyScope())).toEqual({ filter: {} });
    expect(scopeToRequest({ ...emptyScope(), kind: 'favorites' })).toEqual({ filter: { isFavorite: { eq: true } } });
    expect(scopeToRequest({ ...emptyScope(), kind: 'albums', albumIds: ['a', 'b'] })).toEqual({
      filter: { albumIds: { any: ['a', 'b'] } },
    });
  });

  it('turns days into an inclusive range of the local days the photos were taken', () => {
    // The capture day on the photo's own clock (localDateTime), as the timeline and search count days:
    // a UTC instant would move an evening photo west of Greenwich into the next day.
    expect(scopeToRequest({ ...emptyScope(), kind: 'dates', from: '2024-01-01', to: '2024-12-31' })).toEqual({
      filter: { localDateTime: { gte: '2024-01-01T00:00:00.000Z', lt: '2025-01-01T00:00:00.000Z' } },
    });
    expect(scopeToRequest({ ...emptyScope(), kind: 'dates', from: '2024-05-01', to: '' })).toEqual({
      filter: { localDateTime: { gte: '2024-05-01T00:00:00.000Z' } },
    });
  });

  it('asks nothing of a selection that is not finished', () => {
    expect(scopeToRequest({ ...emptyScope(), kind: 'albums' })).toBeNull();
    expect(scopeToRequest({ ...emptyScope(), kind: 'dates' })).toBeNull();
    expect(scopeToRequest({ ...emptyScope(), kind: 'dates', from: '2025-01-01', to: '2024-01-01' })).toBeNull();
    expect(scopeToRequest({ ...emptyScope(), kind: 'dates', from: 'yesterday' })).toBeNull();
  });

  it('names a package after its selection', () => {
    const today = new Date('2026-09-23T10:00:00.000Z');
    expect(defaultPackageName(emptyScope(), today)).toBe('Library 2026-09-23');
    expect(defaultPackageName({ ...emptyScope(), kind: 'dates', from: '2024-01-01', to: '2024-12-31' }, today)).toBe(
      'Photos 2024-01-01 to 2024-12-31',
    );
  });

  it('dates a package by the day where the person is, not by UTC (FL-2096)', () => {
    vi.stubEnv('TZ', 'America/Edmonton');
    const evening = new Date('2026-12-14T03:00:00.000Z');
    expect(defaultPackageName({ ...emptyScope(), kind: 'albums' }, evening)).toBe('Albums 2026-12-13');
    vi.stubEnv('TZ', 'Pacific/Auckland');
    expect(defaultPackageName(emptyScope(), new Date('2026-12-13T20:00:00.000Z'))).toBe('Library 2026-12-14');
    vi.unstubAllEnvs();
  });

  it.each([
    ['Whole library', 'library'],
    ['Library items matching: albumIds', 'albums'],
    ['Library items matching: isFavorite', 'favorites'],
    ['Library items matching: localDateTime', 'dates'],
    ['Library items matching: personIds', 'search'],
    ['Library items matching: albumIds, isFavorite', 'search'],
    ['12 chosen items', 'selection'],
  ])('says “%s” in plain words (FL-2096)', (description, kind) => {
    expect(scopeLabelKey(description)).toBe(`frameleaf_preservation_scope_${kind}`);
  });

  it('leaves a description it does not know as it is', () => {
    expect(scopeLabelKey('Search')).toBeNull();
  });
});

describe('search scope (FL-74 “select an authorized query”)', () => {
  const catalog = { ...emptyPaletteCatalog(), people: [{ id: 'p1', name: 'Jamie' }], years: [{ value: '2024' }] };

  it('compiles the search palette’s operators against the account’s own vocabulary', () => {
    const scope = searchScope('person:Jamie is:favorite', catalog);
    expect(scope.filter).toMatchObject({ personIds: { all: ['p1'] }, isFavorite: { eq: true } });
    expect(scope.tokens.map((token) => token.key)).toEqual(['person', 'is']);
    expect(scope.text).toBe('');
    expect(scopeToRequest({ ...emptyScope(), kind: 'search', searchFilter: scope.filter })).toEqual({
      filter: scope.filter,
    });
  });

  it('searches free text in every text field, recognized text included, as Search’s “All text” does', () => {
    const scope = searchScope('  lake   louise ', catalog);
    expect(scope.text).toBe('lake louise');
    expect(scope.filter?.or).toEqual([
      { originalFileName: { like: 'lake louise' } },
      { description: { like: 'lake louise' } },
      { ocr: { matches: 'lake louise' } },
      { originalPath: { like: 'lake louise' } },
    ]);
  });

  it('keeps an operator it cannot resolve as text instead of widening the search', () => {
    const scope = searchScope('person:Nobody', catalog);
    expect(scope.tokens).toEqual([]);
    expect(scope.text).toBe('person:Nobody');
    expect(scope.filter?.personIds).toBeUndefined();
  });

  it('asks nothing of an empty search', () => {
    const scope = searchScope(' '.repeat(3), catalog);
    expect(scope.filter).toBeNull();
    expect(scopeToRequest({ ...emptyScope(), kind: 'search', searchFilter: scope.filter })).toBeNull();
  });

  it('says when text was cut to what a search takes', () => {
    const scope = searchScope('a'.repeat(600), catalog);
    expect(scope.truncated).toBe(true);
    expect(scope.text).toHaveLength(500);
  });

  it('names a package after a search or a selection', () => {
    const today = new Date('2026-09-23T10:00:00.000Z');
    expect(defaultPackageName({ ...emptyScope(), kind: 'search' }, today)).toBe('Search 2026-09-23');
    expect(defaultPackageName({ ...emptyScope(), kind: 'selection' }, today)).toBe('Selection 2026-09-23');
  });
});

describe('selection scope (FL-74 “Export for preservation…”)', () => {
  it('sends the viewer’s own items and counts the ones known to be someone else’s', () => {
    const assets = [
      { id: 'mine', ownerId: 'me' },
      { id: 'partner', ownerId: 'partner' },
      { id: 'shared', ownerId: 'friend' },
    ];
    expect(selectionForPreservation(['mine', 'partner', 'offscreen', 'mine', 'shared'], assets, 'me')).toEqual({
      assetIds: ['mine', 'offscreen'],
      leftOut: 2,
    });
  });

  it('asks for exactly the chosen items, and nothing for an empty or oversized selection', () => {
    expect(scopeToRequest({ ...emptyScope(), kind: 'selection', assetIds: ['a', 'b'] })).toEqual({
      assetIds: ['a', 'b'],
    });
    expect(scopeToRequest({ ...emptyScope(), kind: 'selection' })).toBeNull();
    const tooMany = Array.from({ length: PRESERVATION_MAX_SELECTED + 1 }, (_, index) => String(index));
    expect(scopeToRequest({ ...emptyScope(), kind: 'selection', assetIds: tooMany })).toBeNull();
  });

  it('counts the items the server did not include without naming them', () => {
    expect(selectionShortfall(10, { items: 7, lockedItems: 1 })).toBe(2);
    expect(selectionShortfall(3, { items: 3, lockedItems: 0 })).toBe(0);
    expect(selectionShortfall(1, { items: 2, lockedItems: 0 })).toBe(0);
  });
});

describe('job state', () => {
  it('polls while a job runs, slower while it is paused, and not at all when everything is done', () => {
    expect(isOperationActive(operation(MediaOperationStatus.Rendering))).toBe(true);
    expect(isOperationActive(null)).toBe(false);
    expect(pollDelay([operation(MediaOperationStatus.Rendering), null])).toBe(2500);
    expect(pollDelay([operation(MediaOperationStatus.Paused)])).toBe(10_000);
    expect(pollDelay([operation(MediaOperationStatus.Completed), undefined])).toBeNull();
  });

  it('never calls a written package verified until a verification says so', () => {
    expect(packageState(packageOf()).key).toBe('frameleaf_preservation_state_unverified');
    expect(
      packageState(packageOf({ verification: { status: PreservationVerificationStatus.Verified } as never })).key,
    ).toBe('frameleaf_preservation_state_verified');
    expect(
      packageState(packageOf({ verification: { status: PreservationVerificationStatus.Problems } as never })),
    ).toEqual({ key: 'frameleaf_preservation_state_problems', tone: 'danger' });
  });

  it('shows the running job before the files', () => {
    expect(packageState(packageOf({ operation: operation(MediaOperationStatus.Rendering) })).key).toBe(
      'frameleaf_preservation_state_running_preservation_export',
    );
    expect(packageState(packageOf({ operation: operation(MediaOperationStatus.Paused) })).key).toBe(
      'frameleaf_preservation_state_paused',
    );
    expect(packageState(packageOf({ status: PreservationPackageStatus.Incomplete })).tone).toBe('warning');
  });

  it('reopens a restoration where it was left', () => {
    expect(restoreStep(null)).toBe(0);
    expect(restoreStep({ status: PreservationRestoreStatus.Reviewing })).toBe(1);
    expect(restoreStep({ status: PreservationRestoreStatus.Ready })).toBe(2);
    expect(restoreStep({ status: PreservationRestoreStatus.Completed })).toBe(3);
    expect(restoreState({ status: PreservationRestoreStatus.Ready, operation: null }).key).toBe(
      'frameleaf_preservation_restore_state_ready',
    );
  });
});

describe('copy', () => {
  it('translates known reasons and findings, and says something honest about the rest', () => {
    expect(reasonKey('asset_in_trash')).toBe('frameleaf_preservation_reason_asset_in_trash');
    expect(reasonKey('package_version_unsupported')).toBe('frameleaf_preservation_reason_package_version_unsupported');
    expect(reasonKey('something_new')).toBe('frameleaf_preservation_reason_other');
    expect(reasonKey(null)).toBeNull();
    expect(findingKey('generated_description_provenance')).toBe(
      'frameleaf_preservation_finding_generated_description_provenance',
    );
    expect(findingKey('unheard_of')).toBe('frameleaf_preservation_finding_other');
    expect(supportLevelKey(PreservationSupportLevel.ProvenanceOnly)).toBe(
      'frameleaf_preservation_support_provenance_only',
    );
  });

  it('groups what a restoration brings back by how it does', () => {
    const groups = groupSupport([
      { category: PreservationSupportCategory.Originals, level: PreservationSupportLevel.Restored },
      { category: PreservationSupportCategory.GeneratedMoments, level: PreservationSupportLevel.ProvenanceOnly },
      { category: PreservationSupportCategory.MomentNotes, level: PreservationSupportLevel.RestoredWhenEmpty },
    ]);
    expect(groups.map((group) => group.level)).toEqual([
      PreservationSupportLevel.Restored,
      PreservationSupportLevel.RestoredWhenEmpty,
      PreservationSupportLevel.ProvenanceOnly,
    ]);
  });

  it('compares free space with the package size only when both are known', () => {
    expect(hasRoomFor('100', '200')).toBe(true);
    expect(hasRoomFor('300', '200')).toBe(false);
    expect(hasRoomFor('100', null)).toBeNull();
  });
});
