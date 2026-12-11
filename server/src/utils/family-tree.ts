import type { PersonRelationshipEdge } from 'src/utils/person-relationship.js';

/**
 * FL-981: which of an owner's people the family tree shows, and in which row. Kept free of the database: the
 * relationships are read once and walked here, so a tree never costs a query per person.
 */

/** How many generations above and below the person the tree starts from are shown unless asked otherwise. */
export const FAMILY_TREE_DEFAULT_GENERATIONS = 4;
/** The most generations each way a tree can be asked for. */
export const FAMILY_TREE_MAX_GENERATIONS = 10;
/** The most people one tree holds; the nearest relatives are kept. */
export const FAMILY_TREE_MAX_PEOPLE = 500;

/**
 * A line of the tree. `parent`: `from` is the parent of `to`, and `role` says which parent (mother, father or
 * parent). `partner` and `sibling` have no direction.
 */
export type FamilyTreeEdge = { type: string; from: string; to: string; role?: string };

export type FamilyTreeWalk = {
  /** Everyone in the tree with their generation: 0 is the root's, -1 their parents', 1 their children's. */
  generations: Map<string, number>;
  /** The relationships between the people in the tree. */
  edges: FamilyTreeEdge[];
  /** Relatives were left out because they are further away than the tree goes. */
  truncated: boolean;
};

export type FamilyTreeWalkOptions = {
  /** Generations each way from the root. */
  generations?: number;
  maxPeople?: number;
  /** Who may be in the tree; someone refused is left out along with everyone only reachable through them. */
  include?: (personId: string) => boolean;
};

const TREE_KINDS = new Set(['parent', 'partner', 'sibling']);

/**
 * Walks outward from `rootId`, nearest relatives first. A parent is one generation up, a child one down, a partner
 * or sibling in the same one. Each person is placed once, by the shortest path to them, so data that contradicts
 * itself (a loop, a partner who is also a grandchild) can neither repeat a person nor run on.
 */
export const walkFamilyTree = (
  edges: PersonRelationshipEdge[],
  rootId: string,
  options: FamilyTreeWalkOptions = {},
): FamilyTreeWalk => {
  const limit = Math.max(
    0,
    Math.min(options.generations ?? FAMILY_TREE_DEFAULT_GENERATIONS, FAMILY_TREE_MAX_GENERATIONS),
  );
  const maxPeople = Math.max(1, Math.min(options.maxPeople ?? FAMILY_TREE_MAX_PEOPLE, FAMILY_TREE_MAX_PEOPLE));
  const include = options.include ?? (() => true);

  const known = edges.filter((edge) => TREE_KINDS.has(edge.kind) && edge.personGroupId !== edge.relatedPersonGroupId);
  const neighbours = new Map<string, Array<{ id: string; step: number }>>();
  const link = (from: string, id: string, step: number) => {
    const list = neighbours.get(from);
    if (list) {
      list.push({ id, step });
    } else {
      neighbours.set(from, [{ id, step }]);
    }
  };
  for (const edge of known) {
    const step = edge.kind === 'parent' ? 1 : 0;
    link(edge.personGroupId, edge.relatedPersonGroupId, step);
    link(edge.relatedPersonGroupId, edge.personGroupId, -step);
  }

  const generations = new Map<string, number>([[rootId, 0]]);
  const queue = [rootId];
  let truncated = false;
  for (let index = 0; index < queue.length; index++) {
    const id = queue[index];
    const generation = generations.get(id) ?? 0;
    for (const neighbour of neighbours.get(id) ?? []) {
      if (generations.has(neighbour.id) || !include(neighbour.id)) {
        continue;
      }
      const next = generation + neighbour.step;
      if (Math.abs(next) > limit || generations.size >= maxPeople) {
        truncated = true;
        continue;
      }
      generations.set(neighbour.id, next);
      queue.push(neighbour.id);
    }
  }

  const seen = new Set<string>();
  const kept: FamilyTreeEdge[] = [];
  for (const edge of known) {
    const { personGroupId: from, relatedPersonGroupId: to } = edge;
    const pair = from < to ? `${from}:${to}` : `${to}:${from}`;
    if (!generations.has(from) || !generations.has(to) || seen.has(pair)) {
      continue;
    }
    seen.add(pair);
    kept.push(
      edge.kind === 'parent'
        ? { type: 'parent', from, to, role: edge.parentRole ?? 'parent' }
        : { type: edge.kind, from, to },
    );
  }
  return { generations, edges: kept, truncated };
};

/**
 * The people with the most relationships, most first: where a tree starts when nobody was asked for and the owner
 * has not said which person they are. Ties go to the smaller id, so the answer does not change between requests.
 */
export const mostRelatedPeople = (edges: PersonRelationshipEdge[], count = 1): string[] => {
  const totals = new Map<string, number>();
  for (const edge of edges) {
    if (!TREE_KINDS.has(edge.kind) || edge.personGroupId === edge.relatedPersonGroupId) {
      continue;
    }
    totals.set(edge.personGroupId, (totals.get(edge.personGroupId) ?? 0) + 1);
    totals.set(edge.relatedPersonGroupId, (totals.get(edge.relatedPersonGroupId) ?? 0) + 1);
  }
  return [...totals]
    .toSorted((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, count)
    .map(([id]) => id);
};
