import {
  CloudRouteMode,
  DesktopAffinityMode,
  MlDestinationKind,
  MlProcessingSource,
  MlWorkload,
  WorkerInventorySource,
  WorkerWorkReason,
  type MlDestinationResponseDto,
  type WorkerDesktopHelperDto,
  type WorkerInventoryEntryDto,
} from '@frameleaf/sdk';
import { describe, expect, it } from 'vitest';
import type { Computer } from '$lib/frameleaf/computers';
import { askFirst, canTake, laneOf, moveTo, SERVER_LANE, type MapFacts } from '$lib/frameleaf/work-map';
import { ASK, CLOUD, DESKTOPS, FOLLOW, NONE } from '$lib/frameleaf/work-routes';

const LIBRARY = [MlWorkload.Face, MlWorkload.Clip, MlWorkload.Ocr, MlWorkload.Enrichment, MlWorkload.PetRecognition];
const takes = (able: MlWorkload[], reason = WorkerWorkReason.NotSupported) =>
  Object.values(MlWorkload).map((workload) => ({ workload, reason: able.includes(workload) ? null : reason }));
const destination = (id: string, kind: MlDestinationKind, workloads: MlWorkload[]) =>
  ({ id, name: id, kind, enabled: true, workloads, consentAt: null }) as unknown as MlDestinationResponseDto;
const entry = (id: string, kind: MlDestinationKind, workloads: MlWorkload[]) =>
  ({
    id,
    kind,
    source: WorkerInventorySource.MlDestination,
    renderKinds: [],
    canTake: takes(workloads),
  }) as unknown as WorkerInventoryEntryDto;
const computer = (key: string, overrides: Partial<Computer>): Computer => ({
  key,
  name: key,
  place: 'home',
  state: 'ready',
  entries: [],
  desktops: [],
  ...overrides,
});
const desktop = (overrides: Partial<WorkerDesktopHelperDto> = {}) =>
  ({
    id: 'mac',
    name: 'Studio Mac',
    household: true,
    canTake: takes([...LIBRARY, MlWorkload.Upscale], WorkerWorkReason.ProGpuPackNeeded),
    ...overrides,
  }) as WorkerDesktopHelperDto;

const facts = (overrides: Partial<MapFacts> = {}, mac = desktop()): MapFacts => ({
  destinations: [
    destination('srv', MlDestinationKind.Local, LIBRARY),
    destination('office', MlDestinationKind.Lan, [MlWorkload.Face, MlWorkload.Enrichment]),
  ],
  routes: LIBRARY.map((workload) => ({ workload, destinationId: 'srv', followsOrder: false })),
  ownOrders: [],
  desktopHelpers: 1,
  cloudRouting: {},
  cloudOn: true,
  lockedAffinity: DesktopAffinityMode.ServerOnly,
  computers: [
    computer('server', { place: 'server', entries: [entry('srv', MlDestinationKind.Local, LIBRARY)] }),
    computer('office', { entries: [entry('office', MlDestinationKind.Lan, [MlWorkload.Face, MlWorkload.Enrichment])] }),
    computer('studio mac', { desktops: [mac] }),
  ],
  ...overrides,
});
const OFFICE = 'computer:office';
const MAC = 'computer:studio mac';

describe('where work sits', () => {
  it('sits on the computer it is routed to, the one desktop it was given to, or any of them', () => {
    expect(laneOf('search', facts())).toBe(SERVER_LANE);
    const own = { ownOrders: [{ workload: MlWorkload.Clip, sources: [MlProcessingSource.Desktops] }] };
    expect(laneOf('search', facts(own))).toBe(DESKTOPS);
    const chosen = { ...own, desktopChoices: [{ workload: MlWorkload.Clip, desktopId: 'mac' }] };
    expect(laneOf('search', facts(chosen))).toBe(MAC);
  });

  it('reads the cloud choice, work that is off, and Locked-content detection', () => {
    expect(laneOf('descriptions', facts({ cloudRouting: { descriptions: CloudRouteMode.Both } }))).toBe(ASK);
    expect(laneOf('upscale', facts())).toBe(NONE);
    expect(laneOf('locked', facts({ lockedAffinity: DesktopAffinityMode.DesktopGpuOnlyWait }))).toBe(DESKTOPS);
  });
});

describe('what a computer can take', () => {
  it('says why not', () => {
    expect(canTake('search', OFFICE, facts())).toEqual({ why: 'not-supported' });
    expect(canTake('restoration', MAC, facts())).toEqual({ why: 'pro-gpu-pack-needed' });
    expect(canTake('search', MAC, facts({}, desktop({ household: false })))).toEqual({ why: 'own-photos-only' });
    expect(canTake('ocr', CLOUD, facts())).toEqual({ why: 'stays-home' });
    expect(canTake('descriptions', CLOUD, facts({ cloudOn: false }))).toEqual({ why: 'not-set-up' });
    expect(canTake('render', OFFICE, facts())).toEqual({ why: 'fixed' });
  });

  it('takes work that will wait while it is asleep, unless it only does its owner’s photos', () => {
    const asleep = { canTake: takes([], WorkerWorkReason.NotAnswering) };
    expect(canTake('search', MAC, facts({}, desktop(asleep)))).toEqual({ why: null, waits: true });
    expect(canTake('search', MAC, facts({}, desktop({ ...asleep, household: false })))).toEqual({
      why: 'own-photos-only',
    });
  });
});

describe('moving work', () => {
  it('names the one computer, and takes pets along with faces where they can go', () => {
    expect(moveTo('faces', MAC, facts())).toEqual({
      placements: [
        { workload: MlWorkload.Face, sources: ['desktops'], desktopId: 'mac' },
        { workload: MlWorkload.PetRecognition, sources: ['desktops'], desktopId: 'mac' },
      ],
    });
    // Office PC does faces but not pets: they stay where they were
    expect(moveTo('faces', OFFICE, facts())).toEqual({
      placements: [{ workload: MlWorkload.Face, sources: ['desktops'], destinationId: 'office' }],
    });
  });

  it('saves the cloud choice with the place', () => {
    expect(moveTo('descriptions', CLOUD, facts())).toEqual({
      placements: [{ workload: MlWorkload.Enrichment, sources: null, cloud: 'cloud' }],
    });
    // asked each time: its place at home stays as it was
    expect(moveTo('descriptions', ASK, facts())).toEqual({
      placements: [{ workload: MlWorkload.Enrichment, sources: ['local'], destinationId: 'srv', cloud: 'both' }],
    });
    expect(moveTo('descriptions', NONE, facts())).toEqual({
      placements: [{ workload: MlWorkload.Enrichment, sources: [], cloud: 'local' }],
    });
  });

  it('moves Locked-content detection by its own setting, and nothing where it can’t go', () => {
    expect(moveTo('locked', FOLLOW, facts())).toEqual({
      affinity: DesktopAffinityMode.PreferDesktopWithServerFallback,
    });
    expect(moveTo('search', OFFICE, facts())).toBeUndefined();
    expect(moveTo('search', SERVER_LANE, facts())).toBeUndefined();
  });

  it('asks first when the library would be read again', () => {
    expect(askFirst('search', SERVER_LANE, CLOUD)).toBe(true);
    expect(askFirst('search', SERVER_LANE, MAC)).toBe(false);
    expect(askFirst('descriptions', SERVER_LANE, CLOUD)).toBe(false);
  });
});
