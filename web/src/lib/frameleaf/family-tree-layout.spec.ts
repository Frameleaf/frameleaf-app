import { describe, expect, it } from 'vitest';
import {
  FAMILY_TREE_DESKTOP,
  FAMILY_TREE_PHONE,
  familyTreeNeighbour,
  familyTreeRelations,
  layoutFamilyTree,
  type FamilyTreeLayout,
  type FamilyTreeLayoutEdge,
  type FamilyTreeLayoutNode,
  type FamilyTreeLayoutOptions,
} from '$lib/frameleaf/family-tree-layout';

const parent = (from: string, to: string, role = 'parent'): FamilyTreeLayoutEdge => ({
  type: 'parent',
  from,
  to,
  role,
});
const partner = (from: string, to: string): FamilyTreeLayoutEdge => ({ type: 'partner', from, to });
const sibling = (from: string, to: string): FamilyTreeLayoutEdge => ({ type: 'sibling', from, to });

/** The FL-816 mock's family, in the order the server sends it (nearest to Taylor first). */
const sample = {
  nodes: [
    { id: 'taylor', generation: 0 },
    { id: 'margaret', generation: -1 },
    { id: 'robert', generation: -1 },
    { id: 'jamie', generation: 0 },
    { id: 'emma', generation: 1 },
    { id: 'alex', generation: 0 },
  ],
  edges: [
    parent('margaret', 'taylor', 'mother'),
    parent('robert', 'taylor', 'father'),
    parent('margaret', 'alex', 'mother'),
    parent('robert', 'alex', 'father'),
    partner('margaret', 'robert'),
    partner('jamie', 'taylor'),
    parent('taylor', 'emma', 'father'),
    parent('jamie', 'emma'),
    sibling('alex', 'taylor'),
  ],
};

/** Generations of couples with two children each, until there are `count` people. */
const family = (count: number) => {
  const nodes: FamilyTreeLayoutNode[] = [
    { id: 'g0-0', generation: 0 },
    { id: 'g0-0p', generation: 0 },
  ];
  const edges: FamilyTreeLayoutEdge[] = [partner('g0-0', 'g0-0p')];
  let couples = ['g0-0'];
  for (let generation = 1; nodes.length < count; generation++) {
    const next: string[] = [];
    for (const [index, id] of couples.entries()) {
      for (const child of [0, 1]) {
        if (nodes.length >= count) {
          break;
        }
        const childId = `g${generation}-${index * 2 + child}`;
        nodes.push({ id: childId, generation });
        edges.push(parent(id, childId, 'mother'), parent(`${id}p`, childId, 'father'));
        if (nodes.length < count) {
          nodes.push({ id: `${childId}p`, generation });
          edges.push(partner(childId, `${childId}p`));
        }
        next.push(childId);
      }
    }
    couples = next;
  }
  return { nodes, edges };
};

const at = (layout: FamilyTreeLayout, id: string) => {
  const card = layout.cards.find((candidate) => candidate.id === id);
  if (!card) {
    throw new Error(`${id} is not in the layout`);
  }
  return card;
};

const expectNoOverlap = (layout: FamilyTreeLayout, options: FamilyTreeLayoutOptions) => {
  for (const row of layout.rows) {
    const xs = row.ids.map((id) => at(layout, id).x);
    for (let index = 1; index < xs.length; index++) {
      // at least a card and the smaller of the two gaps apart, allowing for rounding
      expect(xs[index] - xs[index - 1]).toBeGreaterThanOrEqual(
        options.cardWidth + Math.min(options.partnerGap, options.unitGap) - 0.2,
      );
    }
  }
  for (const card of layout.cards) {
    expect(card.x).toBeGreaterThanOrEqual(options.labelWidth);
    expect(card.x + options.cardWidth).toBeLessThanOrEqual(layout.width + 0.2);
    expect(card.y + options.cardHeight).toBeLessThanOrEqual(layout.height);
  }
};

const byText = (a: string, b: string) => a.localeCompare(b);

describe('layoutFamilyTree (FL-981)', () => {
  it('is empty for an empty tree', () => {
    expect(layoutFamilyTree([], [])).toEqual({ cards: [], rows: [], lines: [], width: 0, height: 0 });
  });

  it('lays the mock family out as the mock draws it', () => {
    const layout = layoutFamilyTree(sample.nodes, sample.edges);

    expect(layout.rows.map((row) => [row.generation, row.ids])).toEqual([
      [-1, ['margaret', 'robert']],
      [0, ['taylor', 'jamie', 'alex']],
      [1, ['emma']],
    ]);
    expectNoOverlap(layout, FAMILY_TREE_DESKTOP);

    const { cardWidth, cardHeight, partnerGap, unitGap, rowGap, partnerLineY, labelWidth } = FAMILY_TREE_DESKTOP;
    const [margaret, robert, taylor, jamie, alex, emma] = ['margaret', 'robert', 'taylor', 'jamie', 'alex', 'emma'].map(
      (id) => at(layout, id),
    );
    // partners side by side, the next person a wider gap away
    expect(robert.x - margaret.x).toBe(cardWidth + partnerGap);
    expect(jamie.x - taylor.x).toBe(cardWidth + partnerGap);
    expect(alex.x - jamie.x).toBe(cardWidth + unitGap);
    // generations are rows, a row gap apart
    expect([margaret.y, taylor.y, emma.y]).toEqual([0, cardHeight + rowGap, 2 * (cardHeight + rowGap)]);
    expect(layout.height).toBe(3 * cardHeight + 2 * rowGap);
    // the widest row starts after the room kept for the generation names
    expect(taylor.x).toBe(labelWidth);
    // parents are centred over their children, and a child under the middle of its parents
    const middle = (a: { x: number }, b: { x: number }) => (a.x + b.x + cardWidth) / 2;
    expect(middle(margaret, robert)).toBeCloseTo(middle(taylor, alex), 0);
    expect(emma.x + cardWidth / 2).toBeCloseTo(middle(taylor, jamie), 0);

    // a line between each couple, at the height of the faces
    const partners = layout.lines.filter((line) => line.kind === 'partner').map((line) => line.d);
    expect(partners.sort(byText)).toEqual(
      [
        `M${margaret.x + cardWidth} ${partnerLineY}H${robert.x}`,
        `M${taylor.x + cardWidth} ${taylor.y + partnerLineY}H${jamie.x}`,
      ].sort(byText),
    );
    // and one set of lines from each pair of parents down to their children
    const descents = layout.lines.filter((line) => line.kind === 'descent').map((line) => line.d);
    expect(descents).toHaveLength(2);
    const fromParents = descents.find((d) => d.startsWith(`M${middle(margaret, robert)} ${partnerLineY}V`));
    expect(fromParents).toContain(`V${taylor.y}`);
    expect(fromParents).toContain(`M${taylor.x + cardWidth / 2} `);
    expect(fromParents).toContain(`M${alex.x + cardWidth / 2} `);
    expect(fromParents).not.toContain(`M${jamie.x + cardWidth / 2} `);
  });

  it('gives every person one card, however the edges repeat or contradict', () => {
    const layout = layoutFamilyTree(
      [...sample.nodes, { id: 'taylor', generation: 3 }],
      [...sample.edges, partner('taylor', 'jamie'), parent('emma', 'margaret'), parent('nobody', 'taylor')],
    );
    expect(layout.cards.map((card) => card.id).sort(byText)).toEqual(sample.nodes.map((node) => node.id).sort(byText));
    // an upward "parent" is never drawn
    expect(layout.lines.filter((line) => line.kind === 'descent')).toHaveLength(2);
  });

  it('draws no line between partners who are not in the same generation', () => {
    const layout = layoutFamilyTree(
      [
        { id: 'a', generation: 0 },
        { id: 'b', generation: 1 },
      ],
      [partner('a', 'b')],
    );
    expect(layout.cards).toHaveLength(2);
    expect(layout.lines).toEqual([]);
  });

  it('puts a lone parent straight over an only child', () => {
    const layout = layoutFamilyTree(
      [
        { id: 'mum', generation: -1 },
        { id: 'me', generation: 0 },
      ],
      [parent('mum', 'me')],
    );
    expect(at(layout, 'mum').x).toBe(at(layout, 'me').x);
    const centre = at(layout, 'me').x + FAMILY_TREE_DESKTOP.cardWidth / 2;
    expect(layout.lines).toEqual([
      {
        kind: 'descent',
        d: `M${centre} ${FAMILY_TREE_DESKTOP.cardHeight}V${FAMILY_TREE_DESKTOP.cardHeight + 32}M${centre} ${FAMILY_TREE_DESKTOP.cardHeight + 32}H${centre}M${centre} ${FAMILY_TREE_DESKTOP.cardHeight + 32}V${at(layout, 'me').y}`,
      },
    ]);
  });

  it('keeps a recorded sibling beside their brother or sister when no parent is known', () => {
    const layout = layoutFamilyTree(
      [
        { id: 'p', generation: -1 },
        { id: 'q', generation: -1 },
        { id: 'a', generation: 0 },
        { id: 'z', generation: 0 },
        { id: 'b', generation: 0 },
        { id: 'c', generation: 0 },
      ],
      [parent('q', 'z'), parent('p', 'a'), parent('p', 'b'), sibling('c', 'a')],
    );
    expect(layout.rows[1].ids).toEqual(['a', 'b', 'c', 'z']);
  });

  it('puts the generation name above its row on a phone', () => {
    const layout = layoutFamilyTree(sample.nodes, sample.edges, FAMILY_TREE_PHONE);
    const { cardHeight, rowGap, labelHeight } = FAMILY_TREE_PHONE;
    expectNoOverlap(layout, FAMILY_TREE_PHONE);
    expect(layout.rows.map((row) => row.y)).toEqual([
      labelHeight,
      2 * labelHeight + cardHeight + rowGap,
      3 * labelHeight + 2 * (cardHeight + rowGap),
    ]);
    expect(layout.rows.map((row) => row.labelY)).toEqual(layout.rows.map((row) => row.y - labelHeight));
    expect(at(layout, 'taylor').x).toBe(0);
  });

  it('lays out 40 people in well under 300 ms, nobody overlapping', () => {
    const { nodes, edges } = family(40);
    expect(nodes).toHaveLength(40);
    layoutFamilyTree(nodes, edges);
    const started = performance.now();
    const layout = layoutFamilyTree(nodes, edges);
    const elapsed = performance.now() - started;

    expect(elapsed).toBeLessThan(150);
    expect(layout.cards).toHaveLength(40);
    expect(layout.rows.map((row) => row.ids.length)).toEqual([2, 4, 8, 16, 10]);
    expectNoOverlap(layout, FAMILY_TREE_DESKTOP);
    // every couple is side by side with a line between them
    expect(layout.lines.filter((line) => line.kind === 'partner')).toHaveLength(20);
    // and every pair of parents has one set of lines to their children
    expect(layout.lines.filter((line) => line.kind === 'descent')).toHaveLength(10);
    // children stay in their parents' order, so no family's lines cross another's
    expect(layout.rows[2].ids).toEqual(['g2-0', 'g2-0p', 'g2-1', 'g2-1p', 'g2-2', 'g2-2p', 'g2-3', 'g2-3p']);
  });

  it('stays quick for the largest tree the server sends', () => {
    const { nodes, edges } = family(500);
    const started = performance.now();
    const layout = layoutFamilyTree(nodes, edges);
    const elapsed = performance.now() - started;

    expect(elapsed).toBeLessThan(1000);
    expect(layout.cards).toHaveLength(500);
    expectNoOverlap(layout, FAMILY_TREE_DESKTOP);
  });
});

describe('familyTreeNeighbour (FL-981)', () => {
  const layout = layoutFamilyTree(sample.nodes, sample.edges);

  it('moves along a generation and stops at its ends', () => {
    expect(familyTreeNeighbour(layout, 'taylor', 'right')).toBe('jamie');
    expect(familyTreeNeighbour(layout, 'jamie', 'right')).toBe('alex');
    expect(familyTreeNeighbour(layout, 'alex', 'right')).toBeUndefined();
    expect(familyTreeNeighbour(layout, 'jamie', 'left')).toBe('taylor');
    expect(familyTreeNeighbour(layout, 'taylor', 'left')).toBeUndefined();
    expect(familyTreeNeighbour(layout, 'alex', 'first')).toBe('taylor');
    expect(familyTreeNeighbour(layout, 'taylor', 'last')).toBe('alex');
    expect(familyTreeNeighbour(layout, 'taylor', 'first')).toBeUndefined();
  });

  it('moves to the nearest card in the generation above or below', () => {
    expect(familyTreeNeighbour(layout, 'taylor', 'up')).toBe('margaret');
    expect(familyTreeNeighbour(layout, 'alex', 'up')).toBe('robert');
    expect(familyTreeNeighbour(layout, 'jamie', 'down')).toBe('emma');
    // Emma is under the middle of her parents: the first of the two
    expect(familyTreeNeighbour(layout, 'emma', 'up')).toBe('taylor');
    expect(familyTreeNeighbour(layout, 'margaret', 'up')).toBeUndefined();
    expect(familyTreeNeighbour(layout, 'emma', 'down')).toBeUndefined();
    expect(familyTreeNeighbour(layout, 'nobody', 'down')).toBeUndefined();
  });
});

describe('familyTreeRelations (FL-981)', () => {
  it('names what each person is to the person the tree starts from', () => {
    const relations = familyTreeRelations('taylor', sample.nodes, sample.edges);
    expect(Object.fromEntries(relations)).toEqual({
      taylor: 'root',
      margaret: 'mother',
      robert: 'father',
      emma: 'child',
      jamie: 'partner',
      alex: 'sibling',
    });
  });

  it('knows a sibling by a shared parent, grandparents, grandchildren, and calls the rest family', () => {
    const nodes = ['me', 'mum', 'gran', 'sis', 'kid', 'grandkid', 'aunt', 'inlaw'].map((id) => ({ id, generation: 0 }));
    const relations = familyTreeRelations('me', nodes, [
      parent('mum', 'me', 'guardian'),
      parent('gran', 'mum'),
      parent('mum', 'sis'),
      parent('me', 'kid'),
      parent('kid', 'grandkid'),
      parent('gran', 'aunt'),
      partner('inlaw', 'kid'),
    ]);
    expect(Object.fromEntries(relations)).toEqual({
      me: 'root',
      mum: 'parent',
      gran: 'grandparent',
      sis: 'sibling',
      kid: 'child',
      grandkid: 'grandchild',
      aunt: 'family',
      inlaw: 'family',
    });
  });

  it('is empty when the root is not in the tree', () => {
    expect(familyTreeRelations('nobody', sample.nodes, sample.edges).size).toBe(0);
  });
});
