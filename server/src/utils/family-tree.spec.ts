import {
  FAMILY_TREE_MAX_GENERATIONS,
  FAMILY_TREE_MAX_PEOPLE,
  mostRelatedPeople,
  walkFamilyTree,
} from 'src/utils/family-tree.js';
import { type PersonRelationshipEdge, relationshipEdge } from 'src/utils/person-relationship.js';

const parent = (parentId: string, childId: string, parentRole = 'parent'): PersonRelationshipEdge => ({
  personGroupId: parentId,
  relatedPersonGroupId: childId,
  kind: 'parent',
  parentRole,
});
const partner = (a: string, b: string) => relationshipEdge(a, b, 'partner');
const sibling = (a: string, b: string) => relationshipEdge(a, b, 'sibling');

/** The FL-816 mock's family: Margaret and Robert, their children Taylor and Alex, Taylor's partner Jamie, Emma. */
const sample = [
  parent('margaret', 'taylor', 'mother'),
  parent('robert', 'taylor', 'father'),
  parent('margaret', 'alex', 'mother'),
  parent('robert', 'alex', 'father'),
  partner('margaret', 'robert'),
  partner('taylor', 'jamie'),
  parent('taylor', 'emma', 'father'),
  parent('jamie', 'emma'),
  sibling('taylor', 'alex'),
];

/**
 * Five generations of couples, 40 people: one couple, then each couple's two children and their partners.
 * `g<generation>-<n>` are the descendants and `g<generation>-<n>p` the people who married in.
 */
const fortyPeople = () => {
  const edges: PersonRelationshipEdge[] = [partner('g0-0', 'g0-0p')];
  const people = new Set(['g0-0', 'g0-0p']);
  let couples = ['g0-0'];
  for (let generation = 1; people.size < 40; generation++) {
    const next: string[] = [];
    for (const [index, id] of couples.entries()) {
      for (const child of [0, 1]) {
        if (people.size >= 40) {
          break;
        }
        const childId = `g${generation}-${index * 2 + child}`;
        edges.push(parent(id, childId, 'mother'), parent(`${id}p`, childId, 'father'));
        people.add(childId);
        if (people.size < 40) {
          edges.push(partner(childId, `${childId}p`));
          people.add(`${childId}p`);
        }
        next.push(childId);
      }
    }
    couples = next;
  }
  return { edges, people };
};

describe('walkFamilyTree (FL-981)', () => {
  it('puts parents above, partners and siblings beside and children below', () => {
    const { generations, edges, truncated } = walkFamilyTree(sample, 'taylor');
    expect(Object.fromEntries(generations)).toEqual({
      taylor: 0,
      margaret: -1,
      robert: -1,
      jamie: 0,
      emma: 1,
      alex: 0,
    });
    expect(edges).toHaveLength(sample.length);
    expect(edges).toContainEqual({ type: 'parent', from: 'margaret', to: 'taylor', role: 'mother' });
    expect(edges).toContainEqual({ type: 'partner', from: 'jamie', to: 'taylor' });
    expect(edges).toContainEqual({ type: 'sibling', from: 'alex', to: 'taylor' });
    expect(truncated).toBe(false);
  });

  it('places partners in the same generation wherever the walk starts', () => {
    for (const root of ['taylor', 'emma', 'margaret', 'alex']) {
      const { generations } = walkFamilyTree(sample, root);
      expect(generations.get('taylor')).toBe(generations.get('jamie'));
      expect(generations.get('margaret')).toBe(generations.get('robert'));
      expect(generations.get(root)).toBe(0);
    }
  });

  it('places a sibling who shares no recorded parent in the same generation', () => {
    const { generations } = walkFamilyTree([sibling('a', 'b'), parent('b', 'c')], 'a');
    expect(Object.fromEntries(generations)).toEqual({ a: 0, b: 0, c: 1 });
  });

  it('walks a 40-person tree: everyone once, each couple in one generation', () => {
    const { edges, people } = fortyPeople();
    expect(people.size).toBe(40);
    const walk = walkFamilyTree(edges, 'g0-0', { generations: 10 });
    expect(walk.generations.size).toBe(40);
    expect(walk.edges).toHaveLength(edges.length);
    expect(walk.truncated).toBe(false);
    for (const id of people) {
      expect(walk.generations.get(id)).toBe(Number(id.slice(1, id.indexOf('-'))));
    }
    // from a grandchild, the same people, shifted
    const fromBelow = walkFamilyTree(edges, 'g2-0', { generations: 10 });
    expect(fromBelow.generations.size).toBe(40);
    expect(fromBelow.generations.get('g0-0')).toBe(-2);
    expect(fromBelow.generations.get('g0-0p')).toBe(-2);
  });

  it('lists a person reachable by two paths once', () => {
    // emma is reached through taylor and through jamie; alex through both parents and as a sibling
    const { generations, edges } = walkFamilyTree(sample, 'margaret');
    expect(generations.keys().toArray().toSorted()).toEqual(['alex', 'emma', 'jamie', 'margaret', 'robert', 'taylor']);
    expect(new Set(edges.map((edge) => [edge.from, edge.to].toSorted().join(':'))).size).toBe(edges.length);
  });

  it('never loops on data the rules would have refused', () => {
    const loop = [parent('a', 'b'), parent('b', 'c'), parent('c', 'a'), partner('a', 'c'), parent('a', 'a')];
    const { generations, edges } = walkFamilyTree(loop, 'a');
    // each person once, by the first path found: c is a's parent before it is b's child
    expect(Object.fromEntries(generations)).toEqual({ a: 0, b: 1, c: -1 });
    // one edge per pair, and nobody related to themselves
    expect(edges.map((edge) => `${edge.type}:${edge.from}:${edge.to}`)).toEqual([
      'parent:a:b',
      'parent:b:c',
      'parent:c:a',
    ]);
  });

  it('ignores the same pair recorded twice and kinds it does not know', () => {
    const { generations, edges } = walkFamilyTree(
      [
        parent('a', 'b'),
        parent('a', 'b'),
        { personGroupId: 'a', relatedPersonGroupId: 'z', kind: 'cousin', parentRole: null },
      ],
      'a',
    );
    expect(generations.keys().toArray()).toEqual(['a', 'b']);
    expect(edges).toHaveLength(1);
  });

  it('stops at the generation cap, each way, and says so', () => {
    const line = Array.from({ length: 30 }, (_, index) => parent(`p${index}`, `p${index + 1}`));
    const two = walkFamilyTree(line, 'p15', { generations: 2 });
    expect(two.generations.keys().toArray().toSorted()).toEqual(['p13', 'p14', 'p15', 'p16', 'p17']);
    expect(two.truncated).toBe(true);
    expect(two.edges).toHaveLength(4);

    const byDefault = walkFamilyTree(line, 'p15');
    expect(Math.min(...byDefault.generations.values())).toBe(-4);
    expect(Math.max(...byDefault.generations.values())).toBe(4);

    const most = walkFamilyTree(line, 'p15', { generations: 1000 });
    expect(Math.max(...most.generations.values())).toBe(FAMILY_TREE_MAX_GENERATIONS);

    expect(walkFamilyTree(line, 'p15', { generations: 0 }).generations.size).toBe(1);
  });

  it('does not count a partner or sibling against the generation cap', () => {
    const { generations } = walkFamilyTree([parent('a', 'b'), partner('b', 'c'), sibling('c', 'd')], 'a', {
      generations: 1,
    });
    expect(generations.size).toBe(4);
  });

  it('leaves out hidden people and everyone only reachable through them', () => {
    const hidden = new Set(['robert', 'jamie']);
    const { generations, edges, truncated } = walkFamilyTree(sample, 'taylor', {
      include: (id) => !hidden.has(id),
    });
    expect(generations.keys().toArray().toSorted()).toEqual(['alex', 'emma', 'margaret', 'taylor']);
    expect(edges.some((edge) => hidden.has(edge.from) || hidden.has(edge.to))).toBe(false);
    expect(truncated).toBe(false);

    // grandparents known only through a hidden parent go with them
    const chain = [parent('grandma', 'mum'), parent('mum', 'me')];
    expect(
      walkFamilyTree(chain, 'me', { include: (id) => id !== 'mum' })
        .generations.keys()
        .toArray(),
    ).toEqual(['me']);
  });

  it('keeps the nearest relatives when there are more people than a tree holds', () => {
    const children = Array.from({ length: FAMILY_TREE_MAX_PEOPLE + 50 }, (_, index) => parent('root', `c${index}`));
    const far = parent('c0', 'grandchild');
    const walk = walkFamilyTree([far, ...children], 'root');
    expect(walk.generations.size).toBe(FAMILY_TREE_MAX_PEOPLE);
    expect(walk.truncated).toBe(true);
    expect(walk.generations.has('grandchild')).toBe(false);
    expect(walkFamilyTree(sample, 'taylor', { maxPeople: 3 }).generations.size).toBe(3);
  });

  it('is only the root when they have no relationships', () => {
    const walk = walkFamilyTree(sample, 'stranger');
    expect([...walk.generations]).toEqual([['stranger', 0]]);
    expect(walk.edges).toEqual([]);
  });

  it('walks a large family quickly', () => {
    const edges: PersonRelationshipEdge[] = [];
    for (let index = 1; index < 20_000; index++) {
      edges.push(parent(`p${Math.floor((index - 1) / 3)}`, `p${index}`));
    }
    const started = performance.now();
    const walk = walkFamilyTree(edges, 'p0', { generations: 10 });
    expect(performance.now() - started).toBeLessThan(500);
    expect(walk.generations.size).toBe(FAMILY_TREE_MAX_PEOPLE);
  });
});

describe('mostRelatedPeople (FL-981)', () => {
  it('starts from whoever has the most relationships', () => {
    expect(mostRelatedPeople(sample)).toEqual(['taylor']);
    expect(mostRelatedPeople(sample, 3)).toEqual(['taylor', 'alex', 'margaret']);
  });

  it('breaks a tie the same way every time', () => {
    expect(mostRelatedPeople([partner('b', 'a'), partner('d', 'c')], 4)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('is nobody when there are no relationships', () => {
    expect(mostRelatedPeople([])).toEqual([]);
  });
});
