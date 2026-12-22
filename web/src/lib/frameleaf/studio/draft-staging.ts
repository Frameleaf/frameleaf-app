/**
 * Whether the host takes an editor draft (FL-88, FL-89).
 *
 * The project session keeps a draft through going offline, losing the lease and a conflict, and
 * sends it when the connection or the lease comes back; only the person's own choice (reload,
 * take over, save as copy) resolves a conflict. So a draft is refused only when this session may
 * not hold one at all: access is gone, the person only reviews, the project is still loading, or
 * the draft is not a document.
 */
import type { StudioDraftResult } from './host-contract';
import {
  isShelvedConflict,
  type StudioConflict,
  type StudioProjectAccess,
  type StudioProjectStatus,
  type StudioEditorStageOutcome,
} from './project-session';

export interface StudioDraftGate {
  accessLost: boolean;
  forbidden: boolean;
  authenticated: boolean;
  access: StudioProjectAccess | null;
  status: StudioProjectStatus;
  conflict?: StudioConflict | null;
}

export const decideStudioDraft = (
  gate: StudioDraftGate,
  graph: unknown,
): { stage: true } | { stage: false; result: StudioDraftResult } => {
  if (gate.accessLost || gate.forbidden || !gate.authenticated) {
    return { stage: false, result: { status: 'rejected', reason: 'forbidden' } };
  }
  if (!graph || typeof graph !== 'object' || Array.isArray(graph)) {
    return { stage: false, result: { status: 'rejected', reason: 'invalid' } };
  }
  const ownerRecovery = gate.access === 'owner' && !!gate.conflict && isShelvedConflict(gate.conflict);
  if (gate.access === 'reviewer' || (gate.status === 'review' && !ownerRecovery) || gate.status === 'loading') {
    return { stage: false, result: { status: 'rejected', reason: 'lease-lost' } };
  }
  return { stage: true };
};

/**
 * The editor keeps what it shows while the host holds edits the person has not decided about: a
 * conflict or a lost lease. A graph that arrives meanwhile (the head a take-over read) must not
 * replace those edits in the editor; Reload, Take over and Save as copy decide. With no draft
 * (after Reload) nothing is held, so the editor shows the head it will be judged against.
 */
export const studioDraftHeld = (status: StudioProjectStatus | undefined, hasDraft: boolean): boolean =>
  hasDraft && ['conflict', 'lease-lost', 'review'].includes(status ?? '');

/**
 * What the editor is told after the session judged its draft. `superseded` (FL-174): the draft was
 * built before a canonical command, undo, Reload or a restore put the host's own graph in place; it
 * is kept out so the host's change stands, and the editor reloads to show it. A draft the session
 * did not keep is refused as `lease-lost`, so the editor never believes an edit is kept when it is not.
 */
export const studioDraftResult = (outcome: StudioEditorStageOutcome, hasDraft: boolean): StudioDraftResult => {
  // FL-2233: the stored document came back; the editor's work is kept without a save.
  if (outcome === 'unchanged') {
    return { status: 'staged' };
  }
  if (outcome === 'superseded') {
    return { status: 'rejected', reason: 'superseded' };
  }
  if (outcome !== 'staged' || !hasDraft) {
    return { status: 'rejected', reason: 'lease-lost' };
  }
  return { status: 'staged' };
};
