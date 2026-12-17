import {
  CloudRouteMode,
  MlDestinationKind,
  MlProcessingSource,
  MlRouteOrigin,
  MlWorkload,
  type MlDestinationResponseDto,
  type MlWorkloadRouteDto,
} from '@frameleaf/sdk';
import { describe, expect, it } from 'vitest';
import {
  ASK,
  choicesFor,
  CLOUD,
  currentChoice,
  DESKTOPS,
  FOLLOW,
  followerChoice,
  followerChoices,
  hasWrites,
  homePlaces,
  NONE,
  routeWrites,
  SAME,
  type RouteFacts,
} from '$lib/frameleaf/work-routes';

const destination = (overrides: Partial<MlDestinationResponseDto>): MlDestinationResponseDto =>
  ({
    id: 'srv',
    name: 'This server',
    kind: MlDestinationKind.Local,
    enabled: true,
    workloads: [],
    ...overrides,
  }) as MlDestinationResponseDto;

const LIBRARY = [MlWorkload.Face, MlWorkload.Clip, MlWorkload.Ocr, MlWorkload.Enrichment, MlWorkload.PetRecognition];
const server = destination({ workloads: LIBRARY });
const office = destination({
  id: 'office',
  name: 'Office PC',
  kind: MlDestinationKind.Lan,
  workloads: [
    MlWorkload.Enrichment,
    MlWorkload.Face,
    MlWorkload.PetRecognition,
    MlWorkload.Upscale,
    MlWorkload.RestorationFaithful,
    MlWorkload.RestorationCreative,
  ],
});
const cloud = destination({ id: 'fc', name: 'Frameleaf Cloud', kind: MlDestinationKind.FrameleafCloud });

const routes = (values: Partial<Record<MlWorkload, string | null>>): MlWorkloadRouteDto[] =>
  Object.entries(values).map(([workload, destinationId]) => ({ workload, destinationId })) as MlWorkloadRouteDto[];

const facts = (overrides: Partial<RouteFacts> = {}): RouteFacts => ({
  destinations: [server],
  routes: routes({
    [MlWorkload.Face]: 'srv',
    [MlWorkload.Clip]: 'srv',
    [MlWorkload.Ocr]: 'srv',
    [MlWorkload.Enrichment]: 'srv',
    [MlWorkload.PetRecognition]: 'srv',
  }),
  cloudRouting: {},
  cloudOn: false,
  ...overrides,
});

describe('reading one choice from the two records', () => {
  it('a row runs on the computer the home record names, or nowhere', () => {
    expect(currentChoice('faces', facts())).toBe('srv');
    expect(currentChoice('upscale', facts())).toBe(NONE);
  });

  it('"Both" in the cloud record is Ask me each time, "Cloud only" is Frameleaf Cloud', () => {
    const shared = facts({
      cloudOn: true,
      cloudRouting: { descriptions: CloudRouteMode.Both, upscale: CloudRouteMode.Cloud },
    });
    expect(currentChoice('descriptions', shared)).toBe(ASK);
    expect(currentChoice('upscale', shared)).toBe(CLOUD);
  });

  it('does not show a cloud choice the server would refuse: cloud processing off means the home record stands', () => {
    const off = facts({ cloudOn: false, cloudRouting: { descriptions: CloudRouteMode.Cloud } });
    expect(currentChoice('descriptions', off)).toBe('srv');
  });

  it('does not call work set to Frameleaf Cloud "nowhere" while Cloud is off', () => {
    const parked = facts({
      destinations: [server, cloud],
      routes: [{ workload: MlWorkload.Enrichment, destinationId: 'fc', followsOrder: false }] as MlWorkloadRouteDto[],
      cloudOn: false,
      cloudRouting: { descriptions: CloudRouteMode.Cloud },
    });
    expect(currentChoice('descriptions', parked)).toBe(FOLLOW);

    // an older server keeps no order, so it names the place the work can run
    expect(currentChoice('descriptions', { ...parked, routes: routes({ [MlWorkload.Enrichment]: 'fc' }) })).toBe('srv');
  });

  it('never reads Frameleaf Cloud out of the home record', () => {
    const odd = facts({
      destinations: [server, cloud],
      routes: routes({ [MlWorkload.Upscale]: 'fc' }),
      cloudOn: true,
      cloudRouting: { upscale: CloudRouteMode.Local },
    });
    // The two records disagree; the row says nowhere rather than a place work would be refused.
    expect(currentChoice('upscale', odd)).toBe(NONE);
  });
});

describe('what a row offers', () => {
  it('lists real places only, this server first, and skips a computer that is switched off', () => {
    const two = facts({
      destinations: [office, server, destination({ id: 'den', enabled: false, workloads: LIBRARY })],
    });
    expect(homePlaces(MlWorkload.Enrichment, two).map(({ id }) => id)).toEqual(['srv', 'office']);
    expect(choicesFor('descriptions', two)).toEqual(['srv', 'office', NONE]);
  });

  it('has nothing to choose only when no place can do the work', () => {
    expect(choicesFor('upscale', facts())).toEqual([]);
  });

  it('still offers the one place that already does the work, so the chooser stays', () => {
    expect(choicesFor('faces', facts())).toEqual(['srv', NONE]);
  });

  it('lets a row that is off be turned on when one place can do it', () => {
    expect(choicesFor('faces', facts({ routes: [] }))).toEqual(['srv', NONE]);
  });

  it('offers Frameleaf Cloud only for work that may leave home, and asking only with a place at home', () => {
    const linked = facts({ destinations: [server, office], cloudOn: true });
    expect(choicesFor('descriptions', linked)).toEqual(['srv', 'office', ASK, CLOUD, NONE]);
    expect(choicesFor('faces', linked)).toEqual(['srv', 'office', NONE]);
    expect(choicesFor('interpolation', linked)).toEqual([CLOUD, NONE]);
  });
});

describe('search and faces run in one place (FL-455)', () => {
  const indexCloud = destination({
    id: 'fc',
    name: 'Frameleaf Cloud',
    kind: MlDestinationKind.FrameleafCloud,
    workloads: [MlWorkload.Clip, MlWorkload.Face],
    consent: { required: true, acknowledgedAt: '2026-10-01T00:00:00Z', version: '1', requiredVersion: '1' },
  } as Partial<MlDestinationResponseDto>);
  const offered = (overrides: Partial<RouteFacts> = {}) =>
    facts({ destinations: [server, office, indexCloud], cloudOn: true, ...overrides });

  it('offers Frameleaf Cloud as a place of its own, never Ask me each time', () => {
    expect(choicesFor('search', offered())).toEqual(['srv', CLOUD, NONE]);
    expect(choicesFor('faces', offered())).toEqual(['srv', 'office', CLOUD, NONE]);
    for (const kind of ['search', 'faces'] as const) {
      expect(choicesFor(kind, offered())).not.toContain(ASK);
    }
  });

  it('does not offer Frameleaf Cloud before its consent is recorded', () => {
    const unconsented = { ...indexCloud, consent: { ...indexCloud.consent, acknowledgedAt: null } };
    expect(choicesFor('search', offered({ destinations: [server, unconsented] }))).toEqual(['srv', NONE]);
  });

  it('reads Frameleaf Cloud from the destination route, as Workload destinations shows it', () => {
    const onCloud = offered({ routes: routes({ [MlWorkload.Clip]: 'fc', [MlWorkload.Face]: 'srv' }) });
    expect(currentChoice('search', onCloud)).toBe(CLOUD);
    expect(currentChoice('faces', onCloud)).toBe('srv');
  });

  it('saves Frameleaf Cloud as the destination route and never writes a cloud routing mode', () => {
    expect(routeWrites({ search: CLOUD }, {}, offered())).toEqual({
      routes: [{ workload: MlWorkload.Clip, destinationId: 'fc' }],
      cloud: {},
      follow: [],
      desktops: [],
    });
    expect(routeWrites({ search: ASK }, {}, offered()).cloud).toEqual({});
  });

  it('moves back home, or off, by replacing the cloud route', () => {
    const onCloud = offered({ routes: routes({ [MlWorkload.Clip]: 'fc' }) });
    expect(routeWrites({ search: 'srv' }, {}, onCloud).routes).toEqual([
      { workload: MlWorkload.Clip, destinationId: 'srv' },
    ]);
    expect(routeWrites({ search: NONE }, {}, onCloud).routes).toEqual([
      { workload: MlWorkload.Clip, destinationId: null },
    ]);
  });
});

describe('finer choices', () => {
  it('a follower is "same" while it runs where its row does', () => {
    expect(followerChoice('pets', facts())).toBe(SAME);
    const split = facts({
      destinations: [server, office],
      routes: routes({ [MlWorkload.Face]: 'srv', [MlWorkload.PetRecognition]: 'office' }),
    });
    expect(followerChoice('pets', split)).toBe('office');
    expect(followerChoices('pets', split)).toEqual([SAME, 'srv', 'office', NONE]);
  });
});

describe('saving a choice writes both records', () => {
  const linked = facts({ destinations: [server, office], cloudOn: true });

  it('writes nothing when nothing changed', () => {
    expect(hasWrites(routeWrites({}, {}, linked))).toBe(false);
    expect(hasWrites(routeWrites({ faces: 'srv' }, {}, linked))).toBe(false);
  });

  it('moves a row to a computer at home, and its follower with it', () => {
    expect(routeWrites({ faces: 'office' }, {}, linked)).toEqual({
      routes: [
        { workload: MlWorkload.Face, destinationId: 'office' },
        { workload: MlWorkload.PetRecognition, destinationId: 'office' },
      ],
      cloud: {},
      follow: [],
      desktops: [],
    });
  });

  it('leaves a follower that has its own place where it is', () => {
    const split = facts({
      destinations: [server, office],
      routes: routes({ [MlWorkload.Face]: 'srv', [MlWorkload.PetRecognition]: 'office' }),
    });
    expect(routeWrites({ faces: NONE }, {}, split).routes).toEqual([
      { workload: MlWorkload.Face, destinationId: null },
    ]);
  });

  it('does not send a follower to a computer that is not allowed to run it', () => {
    const noPets = facts({
      destinations: [server, destination({ id: 'office', kind: MlDestinationKind.Lan, workloads: [MlWorkload.Face] })],
    });
    expect(routeWrites({ faces: 'office' }, {}, noPets).routes).toEqual([
      { workload: MlWorkload.Face, destinationId: 'office' },
    ]);
  });

  describe('Frameleaf Cloud means Cloud only', () => {
    const fc = destination({
      id: 'fc',
      name: 'Frameleaf Cloud',
      kind: MlDestinationKind.FrameleafCloud,
      workloads: [
        MlWorkload.Enrichment,
        MlWorkload.Upscale,
        MlWorkload.RestorationFaithful,
        MlWorkload.RestorationCreative,
        MlWorkload.StudioAi,
      ],
      consent: { required: true, acknowledgedAt: '2026-10-01T00:00:00Z', version: '1', requiredVersion: '1' },
    } as Partial<MlDestinationResponseDto>);
    const ready = (overrides: Partial<RouteFacts> = {}) =>
      facts({ destinations: [server, office, fc], cloudOn: true, ...overrides });

    it('routes the work there even when a computer at home could run it', () => {
      expect(routeWrites({ descriptions: CLOUD }, {}, ready())).toEqual({
        routes: [{ workload: MlWorkload.Enrichment, destinationId: 'fc' }],
        cloud: { descriptions: CloudRouteMode.Cloud },
        follow: [],
        desktops: [],
      });
    });

    it('takes creative restoration with it while that runs where restoration does', () => {
      expect(routeWrites({ restoration: CLOUD }, {}, ready()).routes).toEqual([
        { workload: MlWorkload.RestorationFaithful, destinationId: 'fc' },
        { workload: MlWorkload.RestorationCreative, destinationId: 'fc' },
      ]);
    });

    it('does not turn Pets off when Faces is on Frameleaf Cloud and Pets is the same', () => {
      const facesOnCloud = destination({
        id: 'fc',
        kind: MlDestinationKind.FrameleafCloud,
        workloads: [MlWorkload.Face],
        consent: { required: true, acknowledgedAt: '2026-10-01T00:00:00Z', version: '1', requiredVersion: '1' },
      } as Partial<MlDestinationResponseDto>);
      const onCloud = facts({
        destinations: [server, facesOnCloud],
        routes: routes({ [MlWorkload.Face]: 'fc', [MlWorkload.PetRecognition]: 'srv' }),
        cloudOn: true,
      });

      expect(routeWrites({ faces: CLOUD }, { pets: SAME }, onCloud).routes).toEqual([]);
    });

    it('pins a follower that follows the order to Cloud with its row, even if it runs there already', () => {
      const following = ready({
        routes: [
          { workload: MlWorkload.RestorationFaithful, destinationId: 'fc', followsOrder: false },
          { workload: MlWorkload.RestorationCreative, destinationId: 'fc', followsOrder: true },
        ] as MlWorkloadRouteDto[],
        cloudRouting: { restoration: CloudRouteMode.Cloud },
      });

      expect(routeWrites({ restoration: CLOUD }, { creative: SAME }, following).routes).toEqual([
        { workload: MlWorkload.RestorationCreative, destinationId: 'fc' },
      ]);
    });

    it('leaves Studio AI unrouted, because its captions cannot run there', () => {
      expect(routeWrites({ studio: CLOUD }, {}, ready()).routes).toEqual([]);
    });

    it('offers Frameleaf Cloud once, beside computers that could run it', () => {
      expect(choicesFor('descriptions', ready()).filter((choice) => choice === CLOUD)).toHaveLength(1);
    });

    it('Ask, a computer and Nowhere each undo the Cloud-only route', () => {
      const pinned = ready({
        routes: routes({ [MlWorkload.Enrichment]: 'fc' }),
        cloudRouting: { descriptions: CloudRouteMode.Cloud },
      });
      expect(routeWrites({ descriptions: ASK }, {}, pinned).follow).toEqual([MlWorkload.Enrichment]);
      expect(routeWrites({ descriptions: 'office' }, {}, pinned).routes).toEqual([
        { workload: MlWorkload.Enrichment, destinationId: 'office' },
      ]);
      expect(routeWrites({ descriptions: NONE }, {}, pinned).routes).toEqual([
        { workload: MlWorkload.Enrichment, destinationId: null },
      ]);
    });
  });

  it('Ask and Frameleaf Cloud change the cloud record and keep the place at home', () => {
    expect(routeWrites({ descriptions: ASK, upscale: CLOUD }, {}, linked)).toEqual({
      routes: [],
      cloud: { descriptions: CloudRouteMode.Both, upscale: CloudRouteMode.Cloud },
      follow: [],
      desktops: [],
    });
  });

  it('choosing a computer for work that was on Frameleaf Cloud sets the cloud record back to home', () => {
    const onCloud = facts({
      destinations: [server, office],
      cloudOn: true,
      cloudRouting: { descriptions: CloudRouteMode.Cloud },
    });
    expect(routeWrites({ descriptions: 'office' }, {}, onCloud)).toEqual({
      routes: [{ workload: MlWorkload.Enrichment, destinationId: 'office' }],
      cloud: { descriptions: CloudRouteMode.Local },
      follow: [],
      desktops: [],
    });
  });

  it('"Nowhere" clears the home record and the cloud permission together', () => {
    const asking = facts({
      destinations: [server, office],
      cloudOn: true,
      cloudRouting: { descriptions: CloudRouteMode.Both },
    });
    expect(routeWrites({ descriptions: NONE }, {}, asking)).toEqual({
      routes: [{ workload: MlWorkload.Enrichment, destinationId: null }],
      cloud: { descriptions: CloudRouteMode.Local },
      follow: [],
      desktops: [],
    });
  });

  it('gives a follower its own place when asked', () => {
    expect(routeWrites({}, { creative: 'office' }, linked).routes).toEqual([
      { workload: MlWorkload.RestorationCreative, destinationId: 'office' },
    ]);
  });
});

describe('following the processing order (FL-456)', () => {
  const following = (overrides: Partial<RouteFacts> = {}) =>
    facts({
      destinations: [server, office],
      routes: [
        { workload: MlWorkload.Face, destinationId: 'srv', followsOrder: true },
        { workload: MlWorkload.PetRecognition, destinationId: 'srv', followsOrder: true },
        { workload: MlWorkload.Enrichment, destinationId: 'office', followsOrder: false },
      ] as MlWorkloadRouteDto[],
      ...overrides,
    });

  it('a row that follows the order says so, whatever place it runs on now', () => {
    expect(currentChoice('faces', following())).toBe(FOLLOW);
    expect(currentChoice('descriptions', following())).toBe('office');
  });

  it('offers the order first, then each place, then nowhere', () => {
    expect(choicesFor('faces', following())).toEqual([FOLLOW, 'srv', 'office', NONE]);
    // an older server keeps no order, so it is not offered
    expect(choicesFor('faces', facts({ destinations: [server, office] }))).toEqual(['srv', 'office', NONE]);
  });

  it('picking the place a following row runs on now pins it there, with its follower', () => {
    expect(routeWrites({ faces: 'srv' }, {}, following())).toEqual({
      routes: [
        { workload: MlWorkload.Face, destinationId: 'srv' },
        { workload: MlWorkload.PetRecognition, destinationId: 'srv' },
      ],
      cloud: {},
      follow: [],
      desktops: [],
    });
  });

  it('a pinned row follows the order again, and nothing is written while nothing changes', () => {
    expect(routeWrites({ descriptions: FOLLOW }, {}, following())).toEqual({
      routes: [],
      cloud: {},
      follow: [MlWorkload.Enrichment],
      desktops: [],
    });
    expect(hasWrites(routeWrites({ faces: FOLLOW }, {}, following()))).toBe(false);
    expect(hasWrites(routeWrites({}, {}, following()))).toBe(false);
  });

  it('a follower set to "same" follows the order with its row', () => {
    const pinned = following({
      routes: [
        { workload: MlWorkload.Face, destinationId: 'srv', followsOrder: false },
        { workload: MlWorkload.PetRecognition, destinationId: 'srv', followsOrder: false },
      ] as MlWorkloadRouteDto[],
    });
    expect(routeWrites({ faces: FOLLOW }, {}, pinned).follow).toEqual([MlWorkload.Face, MlWorkload.PetRecognition]);
  });
});

describe('a Frameleaf Desktop computer as a place (FL-1762)', () => {
  const ready = facts({ ownOrders: [], desktopHelpers: 1 });
  const onDesktops = facts({
    desktopHelpers: 1,
    ownOrders: [{ workload: MlWorkload.Clip, sources: [MlProcessingSource.Desktops] }],
  });

  it('is offered for all Desktop GPU Expansion v3 workloads when a helper is connected', () => {
    const allV3 = facts({
      ownOrders: [],
      desktopHelpers: 1,
      destinations: [
        {
          ...server,
          workloads: [
            MlWorkload.Clip,
            MlWorkload.Face,
            MlWorkload.Ocr,
            MlWorkload.Enrichment,
            MlWorkload.PetRecognition,
            MlWorkload.Upscale,
            MlWorkload.RestorationFaithful,
            MlWorkload.StudioAi,
            MlWorkload.Interpolation,
          ],
        },
      ],
    });
    expect(choicesFor('search', allV3)).toContain(DESKTOPS);
    expect(choicesFor('faces', allV3)).toContain(DESKTOPS);
    expect(choicesFor('ocr', allV3)).toContain(DESKTOPS);
    expect(choicesFor('descriptions', allV3)).toContain(DESKTOPS);
    expect(choicesFor('upscale', allV3)).toContain(DESKTOPS);
    expect(choicesFor('restoration', allV3)).toContain(DESKTOPS);
    expect(choicesFor('studio', allV3)).toContain(DESKTOPS);
    expect(choicesFor('interpolation', allV3)).toContain(DESKTOPS);
  });

  it('is not offered without a helper, an order to save it in, or this server to take work through', () => {
    expect(choicesFor('search', facts({ ownOrders: [], desktopHelpers: 0 }))).not.toContain(DESKTOPS);
    expect(choicesFor('search', facts({ desktopHelpers: 1 }))).not.toContain(DESKTOPS);
    expect(choicesFor('search', facts({ ownOrders: [], desktopHelpers: 1, destinations: [office] }))).not.toContain(
      DESKTOPS,
    );
  });

  it('reads back, and stays on the row after its last helper is removed', () => {
    expect(currentChoice('search', onDesktops)).toBe(DESKTOPS);
    const gone = { ...onDesktops, desktopHelpers: 0 };
    expect(currentChoice('search', gone)).toBe(DESKTOPS);
    expect(choicesFor('search', gone)).toContain(DESKTOPS);
  });

  it('does not mistake a row pinned to a computer added by address for the desktops', () => {
    const pinned = facts({
      destinations: [server, office],
      ownOrders: [{ workload: MlWorkload.Face, sources: [MlProcessingSource.Desktops] }],
      routes: [
        { workload: MlWorkload.Face, destinationId: 'office', origin: MlRouteOrigin.Pinned },
      ] as MlWorkloadRouteDto[],
    });
    expect(currentChoice('faces', pinned)).toBe('office');
  });

  it('saves a move to the desktops, and nothing when it is already there', () => {
    expect(routeWrites({ search: DESKTOPS }, {}, ready)).toEqual({
      routes: [],
      cloud: {},
      follow: [],
      desktops: [MlWorkload.Clip],
    });
    expect(hasWrites(routeWrites({ search: DESKTOPS }, {}, onDesktops))).toBe(false);
  });

  it('moving back to this server pins it, though the route already names this server', () => {
    expect(routeWrites({ search: 'srv' }, {}, onDesktops).routes).toEqual([
      { workload: MlWorkload.Clip, destinationId: 'srv' },
    ]);
  });

  it('leaves pets where they are when faces move to the desktops', () => {
    const writes = routeWrites({ faces: DESKTOPS }, {}, ready);
    expect(writes.desktops).toEqual([MlWorkload.Face]);
    expect(writes.routes).toEqual([]);
  });

  it('offers Desktops for Pro GPU workloads (upscale, enhance, interpolation) even on a CPU-only NAS without local Pro GPU workloads', () => {
    const cpuNas = destination({
      id: 'srv',
      name: 'CPU NAS',
      kind: MlDestinationKind.Local,
      workloads: [MlWorkload.Clip],
    });
    const nasFacts = facts({
      destinations: [cpuNas],
      routes: routes({ [MlWorkload.Clip]: 'srv' }),
      ownOrders: [{ workload: MlWorkload.Upscale, sources: [MlProcessingSource.Local] }],
      desktopHelpers: 1,
    });

    expect(choicesFor('upscale', nasFacts)).toContain(DESKTOPS);
    expect(choicesFor('restoration', nasFacts)).toContain(DESKTOPS);
    expect(choicesFor('interpolation', nasFacts)).toContain(DESKTOPS);
    // Non-Pro-GPU workload without local capability still does not offer Desktops
    const noLocalSearch = facts({
      destinations: [destination({ id: 'srv', kind: MlDestinationKind.Local, workloads: [] })],
      routes: [],
      ownOrders: [],
      desktopHelpers: 1,
    });
    expect(choicesFor('search', noLocalSearch)).not.toContain(DESKTOPS);
  });
});
