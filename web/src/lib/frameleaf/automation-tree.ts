import type { WorkflowSourceDto } from '@frameleaf/sdk';
import {
  draftNodes,
  isDraftBlock,
  withDraftTree,
  type WorkflowDraft,
  type WorkflowDraftBlock,
  type WorkflowDraftNode,
  type WorkflowDraftPath,
  type WorkflowDraftStep,
} from '$lib/frameleaf/workflows';

/**
 * Pure tree helpers for the FL-1975 Advanced Automations editor (`If / otherwise` and `Choose a path`).
 * Every mutation returns a new tree without mutating the input draft.
 */

/** Max nesting depth allowed by the UI (each nested block adds 4 JSON levels; server limit is 24). */
export const MAX_TREE_UI_DEPTH = 4;

let fallbackCounter = 0;

/** A unique local id for a new block or path; the server keeps non-empty unique ids verbatim. */
export const createNodeId = (): string =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `local-${Date.now()}-${++fallbackCounter}`;

export const createPath = (source?: WorkflowSourceDto | null): WorkflowDraftPath => ({
  id: createNodeId(),
  name: null,
  source: source === undefined ? { filter: {} } : source,
  steps: [],
  extra: {},
});

/** A new `split` ("If / otherwise") block: one conditional path plus an Otherwise path. */
export const createSplitBlock = (): WorkflowDraftBlock => ({
  id: createNodeId(),
  kind: 'split',
  name: null,
  paths: [createPath({ filter: {} }), createPath(null)],
  extra: {},
});

/** A new `switch` ("Choose a path") block: two conditional paths plus an optional Otherwise path. */
export const createSwitchBlock = (): WorkflowDraftBlock => ({
  id: createNodeId(),
  kind: 'switch',
  name: null,
  paths: [createPath({ filter: {} }), createPath({ filter: {} }), createPath(null)],
  extra: {},
});

/** Maps every action step in `nodes` to its flat DFS pre-order index, matching server `workflowIssues`. */
export function buildActionIndexMap(nodes: readonly WorkflowDraftNode[]): Map<WorkflowDraftStep, number> {
  const map = new Map<WorkflowDraftStep, number>();
  let index = 0;
  const walk = (list: readonly WorkflowDraftNode[]) => {
    for (const node of list) {
      if (isDraftBlock(node)) {
        for (const path of node.paths) {
          walk(path.steps);
        }
      } else {
        map.set(node, index++);
      }
    }
  };
  walk(nodes);
  return map;
}

/** Moves one element in an array without mutating the original. */
export function moveListItem<T>(items: readonly T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= items.length || to >= items.length) {
    return [...items];
  }
  const next = [...items];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

/** Whether a `switch` block ends with a fallback Otherwise path (`source === null`). */
export const hasOtherwisePath = (block: WorkflowDraftBlock): boolean =>
  block.kind === 'switch' && block.paths.length > 0 && block.paths.at(-1)?.source === null;

/** Inserts a new conditional path into a `switch` block (before its trailing Otherwise path, if any). */
export function addSwitchPath(block: WorkflowDraftBlock): WorkflowDraftBlock {
  const path = createPath({ filter: {} });
  if (hasOtherwisePath(block)) {
    return { ...block, paths: [...block.paths.slice(0, -1), path, block.paths.at(-1)!] };
  }
  return { ...block, paths: [...block.paths, path] };
}

/** Removes a path from a `switch` block while preserving the minimum of 2 paths. */
export function removeSwitchPath(block: WorkflowDraftBlock, pathIndex: number): WorkflowDraftBlock {
  if (block.paths.length <= 2 || pathIndex < 0 || pathIndex >= block.paths.length) {
    return block;
  }
  return { ...block, paths: block.paths.filter((_, index) => index !== pathIndex) };
}

/** Reorders a conditional path within a `switch` block (never moving past a trailing Otherwise path). */
export function moveSwitchPath(block: WorkflowDraftBlock, from: number, to: number): WorkflowDraftBlock {
  const maxConditional = hasOtherwisePath(block) ? block.paths.length - 2 : block.paths.length - 1;
  if (from < 0 || to < 0 || from > maxConditional || to > maxConditional) {
    return block;
  }
  return { ...block, paths: moveListItem(block.paths, from, to) };
}

/** Adds or removes the optional trailing Otherwise path on a `switch` block. */
export function toggleSwitchOtherwise(block: WorkflowDraftBlock): WorkflowDraftBlock {
  if (block.kind !== 'switch') {
    return block;
  }
  if (hasOtherwisePath(block)) {
    if (block.paths.length <= 2) {
      return block;
    }
    return { ...block, paths: block.paths.slice(0, -1) };
  }
  return { ...block, paths: [...block.paths, createPath(null)] };
}

const collectActionIds = (nodes: readonly WorkflowDraftNode[], ids: Set<string>) => {
  for (const node of nodes) {
    if (isDraftBlock(node)) {
      for (const path of node.paths) {
        collectActionIds(path.steps, ids);
      }
    } else if (node.id) {
      ids.add(node.id);
    }
  }
};

const pairSubmittedActionIds = (
  sent: readonly WorkflowDraftNode[],
  fresh: readonly WorkflowDraftNode[],
  byRef: Map<WorkflowDraftStep, string>,
) => {
  for (const [index, sentNode] of sent.entries()) {
    const freshNode = fresh[index];
    if (!freshNode) {
      break;
    }
    if (isDraftBlock(sentNode) && isDraftBlock(freshNode) && sentNode.kind === freshNode.kind) {
      for (const [pathIndex, sentPath] of sentNode.paths.entries()) {
        const freshPath = freshNode.paths[pathIndex];
        if (!freshPath) {
          break;
        }
        pairSubmittedActionIds(sentPath.steps, freshPath.steps, byRef);
      }
    } else if (
      !isDraftBlock(sentNode) &&
      !isDraftBlock(freshNode) &&
      !sentNode.id &&
      freshNode.id &&
      freshNode.method === sentNode.method
    ) {
      byRef.set(sentNode, freshNode.id);
    }
  }
};

const reconcileNodesByRef = (
  current: readonly WorkflowDraftNode[],
  byRef: Map<WorkflowDraftStep, string>,
  usedIds: Set<string>,
): WorkflowDraftNode[] =>
  current.map((node) => {
    if (isDraftBlock(node)) {
      return {
        ...node,
        paths: node.paths.map((path) => ({
          ...path,
          steps: reconcileNodesByRef(path.steps, byRef, usedIds),
        })),
      };
    }
    if (!node.id) {
      const assigned = byRef.get(node);
      if (assigned && !usedIds.has(assigned)) {
        usedIds.add(assigned);
        return { ...node, id: assigned };
      }
    }
    return node;
  });

const reconcileNodes = (
  current: readonly WorkflowDraftNode[],
  fresh: readonly WorkflowDraftNode[],
  usedIds: Set<string>,
): WorkflowDraftNode[] =>
  current.map((node, index) => {
    const match = fresh[index];
    if (!match) {
      return node;
    }
    if (isDraftBlock(node) && isDraftBlock(match) && node.kind === match.kind) {
      return {
        ...node,
        id: node.id ?? match.id,
        paths: node.paths.map((path, pathIndex) => {
          const freshPath = match.paths[pathIndex];
          return freshPath
            ? { ...path, id: path.id ?? freshPath.id, steps: reconcileNodes(path.steps, freshPath.steps, usedIds) }
            : path;
        }),
      };
    }
    if (
      !isDraftBlock(node) &&
      !isDraftBlock(match) &&
      !node.id &&
      match.id &&
      match.method === node.method &&
      !usedIds.has(match.id)
    ) {
      usedIds.add(match.id);
      return { ...node, id: match.id };
    }
    return node;
  });

/** Reconciles server-assigned ids when the user edited the draft while a save was in flight. */
export function reconcileSavedDraftIds(
  current: WorkflowDraft,
  fresh: WorkflowDraft,
  sent?: WorkflowDraft,
): WorkflowDraft {
  const usedIds = new Set<string>();
  collectActionIds(draftNodes(current), usedIds);
  if (sent) {
    const byRef = new Map<WorkflowDraftStep, string>();
    pairSubmittedActionIds(draftNodes(sent), draftNodes(fresh), byRef);
    return withDraftTree(current, reconcileNodesByRef(draftNodes(current), byRef, usedIds));
  }
  return withDraftTree(current, reconcileNodes(draftNodes(current), draftNodes(fresh), usedIds));
}
