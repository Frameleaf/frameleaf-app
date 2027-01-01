/**
 * Computers and Work (FL-2542, prototype `server3.mjs`): which lane each kind of work sits on, whether another
 * lane can take it, and what to save when it moves. A lane is a computer, Frameleaf Cloud, or one of the choices
 * that name no single computer. The saved records are still read by `work-routes.ts`; this adds the one chosen
 * Frameleaf Desktop and writes a move as placements, which the server saves together or not at all (FL-2538).
 */
import {
  DesktopAffinityMode,
  MlDestinationKind,
  MlPlacementCloudMode,
  MlProcessingSource,
  MlWorkload,
  WorkerInventorySource,
  WorkerWorkReason,
  type MlDesktopChoiceDto,
  type MlPlacementDto,
} from '@frameleaf/sdk';
import { isIndexWork, isRoutedWorkload } from '$lib/frameleaf/cloud-ml';
import { CLOUD_KEY, SERVER_KEY, type Computer } from '$lib/frameleaf/computers';
import { canRouteTo } from '$lib/frameleaf/ml-destinations';
import { staysHome, type WorkKind } from '$lib/frameleaf/work-places';
import {
  ASK,
  choicesFor,
  CLOUD,
  currentChoice,
  DESKTOPS,
  FOLLOW,
  followerChoice,
  FOLLOWERS,
  NONE,
  ROW_WORKLOAD,
  routeWrites,
  SAME,
  type Follower,
  type RouteChoice,
  type RouteFacts,
} from '$lib/frameleaf/work-routes';

/** The lanes that are not one computer, in the order they are drawn. */
export const SHARED_LANES = [FOLLOW, DESKTOPS, ASK, NONE] as const;
/** A lane's key. Computers are prefixed, so one named "ask" is still a computer. */
export type LaneKey = string;
const COMPUTER = 'computer:';
export const laneOfComputer = ({ key }: Pick<Computer, 'key'>): LaneKey =>
  key === CLOUD_KEY ? CLOUD : `${COMPUTER}${key}`;
export const SERVER_LANE = laneOfComputer({ key: SERVER_KEY });

export type MapFacts = RouteFacts & {
  /** As `householdComputers` gives them. */
  computers: readonly Computer[];
  /** The Frameleaf Desktop each kind of work was given to. */
  desktopChoices?: readonly MlDesktopChoiceDto[];
  /** Where Locked-content detection runs: the server keeps it apart from the routes. */
  lockedAffinity: DesktopAffinityMode;
  /** Studio exports can be made on this server or a connected computer; undefined when unread. */
  canExport?: boolean;
};

/** Why a lane can't take some work: the server's own reasons, and the ones that follow from the kind of work. */
export type WhyNot = `${WorkerWorkReason}` | 'fixed' | 'stays-home' | 'not-set-up' | 'needs-consent' | 'no-choice';
export type Verdict = { why: WhyNot } | { why: null; waits: boolean };
const no = (why: WhyNot): Verdict => ({ why });
const YES: Verdict = { why: null, waits: false };

const LOCKED_LANE: Record<DesktopAffinityMode, LaneKey> = {
  [DesktopAffinityMode.ServerOnly]: SERVER_LANE,
  [DesktopAffinityMode.DesktopGpuOnlyWait]: DESKTOPS,
  [DesktopAffinityMode.PreferDesktopWithServerFallback]: FOLLOW,
  // Locked content never leaves home and is never asked about, so the server treats these as the usual order.
  [DesktopAffinityMode.Cloud]: FOLLOW,
  [DesktopAffinityMode.AskEachTime]: FOLLOW,
};

const aiEntries = (computer: Computer) =>
  computer.entries.filter(({ source }) => source === WorkerInventorySource.MlDestination);

const exportLane = ({ computers, canExport }: MapFacts) => {
  const maker =
    computers.find(({ key, entries }) => key !== SERVER_KEY && entries.some((entry) => entry.renderKinds.length > 0)) ??
    computers.find(({ entries }) => entries.some((entry) => entry.renderKinds.length > 0));
  return maker ? laneOfComputer(maker) : canExport === false ? NONE : SERVER_LANE;
};

/** The lane a kind of work sits on now. */
export const laneOf = (kind: WorkKind, facts: MapFacts): LaneKey => {
  if (kind === 'render') {
    return exportLane(facts);
  }
  if (kind === 'locked') {
    return LOCKED_LANE[facts.lockedAffinity];
  }
  const choice = currentChoice(kind, facts);
  if (choice === DESKTOPS) {
    const id = chosenDesktopId(ROW_WORKLOAD[kind], facts);
    const computer = facts.computers.find(({ desktops }) => desktops.some((desktop) => desktop.id === id));
    return computer ? laneOfComputer(computer) : DESKTOPS;
  }
  if ([CLOUD, ASK, FOLLOW, NONE].includes(choice)) {
    return choice;
  }
  const computer = facts.computers.find((one) => aiEntries(one).some(({ id }) => id === choice));
  if (computer) {
    return laneOfComputer(computer);
  }
  // The inventory could not be read: this server is still known by its own record.
  return facts.destinations.find(({ id }) => id === choice)?.kind === MlDestinationKind.Local ? SERVER_LANE : NONE;
};

const chosenDesktopId = (workload: MlWorkload, { desktopChoices }: MapFacts) =>
  desktopChoices?.find((choice) => choice.workload === workload)?.desktopId ?? undefined;

const SOURCE: Partial<Record<string, MlProcessingSource>> = {
  [MlDestinationKind.Local]: MlProcessingSource.Local,
  [MlDestinationKind.Lan]: MlProcessingSource.Desktops,
  [MlDestinationKind.FrameleafCloud]: MlProcessingSource.Cloud,
};
/** A computer that is asleep, or still getting its model, can be chosen: the work waits for it. */
const PASSING: ReadonlySet<WorkerWorkReason> = new Set([
  WorkerWorkReason.NotAnswering,
  WorkerWorkReason.HeldBack,
  WorkerWorkReason.NoModel,
]);
/** The reason worth saying when a computer is connected twice and neither way can take the work. */
const TELLING: readonly WorkerWorkReason[] = [
  WorkerWorkReason.OwnPhotosOnly,
  WorkerWorkReason.ProGpuPackNeeded,
  WorkerWorkReason.TurnedOff,
  WorkerWorkReason.Refused,
];

type Place = Pick<MlPlacementDto, 'sources' | 'destinationId' | 'desktopId'>;
type Offer = { verdict: Verdict; place?: Place };

/** Whether one computer can take a workload, and how it is named in a placement. */
const offerOf = (computer: Computer, workload: MlWorkload, facts: MapFacts): Offer => {
  const offers: { reason: WorkerWorkReason | null; place: Place }[] = [];
  for (const entry of aiEntries(computer)) {
    const source = SOURCE[entry.kind];
    const verdict = entry.canTake?.find((one) => one.workload === workload);
    const allowed = facts.destinations.find(({ id }) => id === entry.id)?.workloads.includes(workload);
    if (source && verdict) {
      // the server only routes to an address that is allowed this work, answering or not
      const reason =
        allowed || !verdict.reason || !PASSING.has(verdict.reason) ? verdict.reason : WorkerWorkReason.TurnedOff;
      offers.push({ reason, place: { sources: [source], destinationId: entry.id } });
    }
  }
  for (const desktop of computer.desktops) {
    const verdict = desktop.canTake?.find((one) => one.workload === workload);
    if (verdict) {
      const passing = !verdict.reason || PASSING.has(verdict.reason);
      const reason = passing && !desktop.household ? WorkerWorkReason.OwnPhotosOnly : verdict.reason;
      offers.push({ reason, place: { sources: [MlProcessingSource.Desktops], desktopId: desktop.id } });
    }
  }
  const ready = offers.find(({ reason }) => !reason);
  const waiting = offers.find(({ reason }) => reason && PASSING.has(reason));
  const offer = ready ?? waiting;
  return offer
    ? { verdict: { why: null, waits: !ready }, place: offer.place }
    : {
        verdict: no(
          TELLING.find((reason) => offers.some((one) => one.reason === reason)) ?? WorkerWorkReason.NotSupported,
        ),
      };
};

const computerOf = (lane: LaneKey, { computers }: MapFacts) =>
  computers.find((computer) => laneOfComputer(computer) === lane);

const cloudVerdict = (kind: WorkKind, facts: MapFacts): Verdict => {
  if (isIndexWork(kind)) {
    return choicesFor(kind as 'search' | 'faces', facts).includes(CLOUD)
      ? YES
      : no(facts.cloudOn ? 'needs-consent' : 'not-set-up');
  }
  return staysHome(kind) ? no('stays-home') : facts.cloudOn ? YES : no('not-set-up');
};

/** Whether a lane can take a kind of work now. */
export const canTake = (kind: WorkKind, lane: LaneKey, facts: MapFacts): Verdict => {
  if (lane === laneOf(kind, facts)) {
    return YES;
  }
  if (kind === 'render') {
    return no('fixed');
  }
  if (kind === 'locked') {
    return lane === CLOUD
      ? no('stays-home')
      : Object.values(LOCKED_LANE).includes(lane) && (lane !== DESKTOPS || !!facts.desktopHelpers)
        ? YES
        : no('no-choice');
  }
  if (lane === CLOUD) {
    return cloudVerdict(kind, facts);
  }
  const computer = computerOf(lane, facts);
  if (computer) {
    return offerOf(computer, ROW_WORKLOAD[kind], facts).verdict;
  }
  if (lane === NONE) {
    return YES;
  }
  return choicesFor(kind, facts).includes(lane) ? YES : no('no-choice');
};

/** What a workload is saved as on a lane, or undefined where it can't go there. */
const placeOn = (lane: LaneKey, workload: MlWorkload, facts: MapFacts): Place | undefined => {
  switch (lane) {
    case FOLLOW: {
      return { sources: null };
    }
    case NONE: {
      return { sources: [] };
    }
    case DESKTOPS: {
      return { sources: [MlProcessingSource.Desktops] };
    }
    case CLOUD: {
      const destination = facts.destinations.find(
        (one) => one.kind === MlDestinationKind.FrameleafCloud && canRouteTo(one, workload),
      );
      return destination && { sources: [MlProcessingSource.Cloud], destinationId: destination.id };
    }
    default: {
      const computer = computerOf(lane, facts);
      return computer && offerOf(computer, workload, facts).place;
    }
  }
};

const followsAlong = (follower: Follower, facts: MapFacts) => {
  const { workload, follows } = FOLLOWERS[follower];
  return (
    followerChoice(follower, facts) === SAME &&
    chosenDesktopId(workload, facts) === chosenDesktopId(ROW_WORKLOAD[follows], facts)
  );
};

/** What moving a kind of work saves: `affinity` for Locked-content detection, placements for the rest. */
export type Move = { affinity: DesktopAffinityMode } | { placements: MlPlacementDto[] };
export const moveTo = (kind: WorkKind, lane: LaneKey, facts: MapFacts): Move | undefined => {
  const from = laneOf(kind, facts);
  if (kind === 'render' || lane === from || canTake(kind, lane, facts).why) {
    return undefined;
  }
  if (kind === 'locked') {
    const mode = Object.values(DesktopAffinityMode).find((one) => LOCKED_LANE[one] === lane);
    return mode && { affinity: mode };
  }
  const workload = ROW_WORKLOAD[kind];
  // Asked each time, its place at home stays as it was; from the cloud or nowhere it follows the order.
  const at = lane === ASK ? ([CLOUD, NONE].includes(from) ? FOLLOW : from) : lane;
  // The server refuses captions on a Frameleaf Cloud route, so Studio AI goes there by the cloud choice alone.
  const place =
    lane === CLOUD && !isIndexWork(kind)
      ? ((kind === 'studio' ? undefined : placeOn(lane, workload, facts)) ?? { sources: null })
      : placeOn(at, workload, facts);
  if (!place) {
    return undefined;
  }
  const mode =
    lane === CLOUD ? MlPlacementCloudMode.Cloud : lane === ASK ? MlPlacementCloudMode.Both : MlPlacementCloudMode.Local;
  const placements: MlPlacementDto[] = [{ workload, ...place, ...(isRoutedWorkload(kind) && { cloud: mode }) }];
  for (const follower of Object.keys(FOLLOWERS) as Follower[]) {
    if (FOLLOWERS[follower].follows === kind && lane !== ASK && followsAlong(follower, facts)) {
      const own = placeOn(lane, FOLLOWERS[follower].workload, facts);
      // a follower only goes where it is allowed to run; otherwise it stays where it was
      if (own) {
        placements.push({ workload: FOLLOWERS[follower].workload, ...own });
      }
    }
  }
  return { placements };
};

/** What giving a follower (Individual pets, Creative restoration) its own place saves. */
export const placeFollower = (follower: Follower, choice: RouteChoice, facts: MapFacts): MlPlacementDto[] => {
  const { workload, follows } = FOLLOWERS[follower];
  const desktopId = choice === SAME ? chosenDesktopId(ROW_WORKLOAD[follows], facts) : undefined;
  if (desktopId) {
    return [{ workload, sources: [MlProcessingSource.Desktops], desktopId }];
  }
  const writes = routeWrites({}, { [follower]: choice }, facts);
  return [
    ...writes.follow.map((one) => ({ workload: one, sources: null })),
    ...writes.desktops.map((one) => ({ workload: one, sources: [MlProcessingSource.Desktops] })),
    ...writes.routes.map(({ workload: one, destinationId }) => {
      const source = SOURCE[facts.destinations.find(({ id }) => id === destinationId)?.kind ?? ''];
      return destinationId && source
        ? { workload: one, sources: [source], destinationId }
        : { workload: one, sources: [] };
    }),
  ];
};

/** Search and faces read the library again when they move to or from Frameleaf Cloud: agreed to first. */
export const askFirst = (kind: WorkKind, from: LaneKey, to: LaneKey) =>
  isIndexWork(kind) && (from === CLOUD) !== (to === CLOUD) && to !== NONE;
