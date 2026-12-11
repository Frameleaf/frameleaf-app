/**
 * FL-981: where each card and line of the family tree goes. A pure function of the tree the server sends, so it
 * can be measured and tested without a browser: generations are rows, partners sit side by side, and lines run
 * from parents down to their children.
 *
 * It is one pass per row a few times over (order the row, then nudge it under its parents and over its children),
 * so the time grows with the number of people, not its square.
 */

export type FamilyTreeLayoutNode = { id: string; generation: number };
export type FamilyTreeLayoutEdge = { type: string; from: string; to: string; role?: string };

export type FamilyTreeLayoutOptions = {
  cardWidth: number;
  cardHeight: number;
  /** Between the two cards of a couple. */
  partnerGap: number;
  /** Between one couple or single person and the next. */
  unitGap: number;
  /** Between one generation's cards and the next generation's. */
  rowGap: number;
  /** How far down a card the line between partners is drawn: the middle of the face. */
  partnerLineY: number;
  /** Room kept left of the cards, for generation names drawn inside the tree. */
  labelWidth: number;
  /** Room kept above each row for its generation name (a phone puts the name there). */
  labelHeight: number;
};

/**
 * The desktop measurements of the FL-816 mock (`.fa-tree` in the prototype's family-archive.css). The generation
 * names are drawn beside the tree, at the edge of the page, so no room is kept for them here.
 */
export const FAMILY_TREE_DESKTOP: FamilyTreeLayoutOptions = {
  cardWidth: 136,
  cardHeight: 158,
  partnerGap: 24,
  unitGap: 48,
  rowGap: 64,
  partnerLineY: 52,
  labelWidth: 0,
  labelHeight: 0,
};

/** The phone measurements of the same mock: narrower cards, the generation name above its row. */
export const FAMILY_TREE_PHONE: FamilyTreeLayoutOptions = {
  cardWidth: 104,
  cardHeight: 150,
  partnerGap: 12,
  unitGap: 16,
  rowGap: 48,
  partnerLineY: 48,
  labelWidth: 0,
  labelHeight: 28,
};

export type FamilyTreeCard = {
  id: string;
  generation: number;
  /** The row, counted from the top, and the place in it, counted from the left. */
  row: number;
  column: number;
  x: number;
  y: number;
};

export type FamilyTreeRow = {
  generation: number;
  /** Top of the row's cards. */
  y: number;
  /** Where the generation's name goes. */
  labelX: number;
  labelY: number;
  /** The cards, left to right. */
  ids: string[];
};

export type FamilyTreeLine = { kind: 'partner' | 'descent'; d: string };

export type FamilyTreeLayout = {
  cards: FamilyTreeCard[];
  rows: FamilyTreeRow[];
  lines: FamilyTreeLine[];
  width: number;
  height: number;
};

type Unit = { ids: string[]; x: number; width: number; wish: number };

const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
const round = (value: number) => Math.round(value * 10) / 10;

export function layoutFamilyTree(
  nodes: FamilyTreeLayoutNode[],
  edges: FamilyTreeLayoutEdge[],
  options: FamilyTreeLayoutOptions = FAMILY_TREE_DESKTOP,
): FamilyTreeLayout {
  const { cardWidth, cardHeight, partnerGap, unitGap, rowGap, partnerLineY, labelWidth, labelHeight } = options;
  if (nodes.length === 0) {
    return { cards: [], rows: [], lines: [], width: 0, height: 0 };
  }

  const generationOf = new Map<string, number>();
  for (const node of nodes) {
    if (!generationOf.has(node.id)) {
      generationOf.set(node.id, node.generation);
    }
  }
  const inputOrder = new Map<string, number>();
  for (const id of generationOf.keys()) {
    inputOrder.set(id, inputOrder.size);
  }

  // who is whose parent, partner and sibling, among the people in the tree
  const parentsOf = new Map<string, string[]>();
  const childrenOf = new Map<string, string[]>();
  const partnerOf = new Map<string, string>();
  const siblingsOf = new Map<string, string[]>();
  const push = (map: Map<string, string[]>, key: string, value: string) => {
    const list = map.get(key);
    if (list) {
      list.push(value);
    } else {
      map.set(key, [value]);
    }
  };
  for (const edge of edges) {
    const from = generationOf.get(edge.from);
    const to = generationOf.get(edge.to);
    if (from === undefined || to === undefined || edge.from === edge.to) {
      continue;
    }
    if (edge.type === 'parent') {
      // a line only ever runs down the page
      if (from < to && !(parentsOf.get(edge.to) ?? []).includes(edge.from)) {
        push(parentsOf, edge.to, edge.from);
        push(childrenOf, edge.from, edge.to);
      }
    } else if (edge.type === 'partner') {
      // side by side only within a generation, and each person beside one partner
      if (from === to && !partnerOf.has(edge.from) && !partnerOf.has(edge.to)) {
        partnerOf.set(edge.from, edge.to);
        partnerOf.set(edge.to, edge.from);
      }
    } else if (edge.type === 'sibling' && from === to) {
      push(siblingsOf, edge.from, edge.to);
      push(siblingsOf, edge.to, edge.from);
    }
  }

  const generations = [...new Set(generationOf.values())].toSorted((a, b) => a - b);
  const rowOf = new Map(generations.map((generation, index) => [generation, index]));
  const members: string[][] = generations.map(() => []);
  for (const [id, generation] of generationOf) {
    members[rowOf.get(generation) ?? 0].push(id);
  }

  const centre = new Map<string, number>();
  const unitWidth = (count: number) => count * cardWidth + (count - 1) * partnerGap;

  const place = (row: Unit[]) => {
    for (const unit of row) {
      for (const [index, id] of unit.ids.entries()) {
        centre.set(id, unit.x + index * (cardWidth + partnerGap) + cardWidth / 2);
      }
    }
  };

  // Order each row, top down: a person goes under their parents; someone with none in the tree goes beside
  // their partner or sibling, or else keeps the order they arrived in.
  const rows: Unit[][] = [];
  for (const ids of members) {
    const key = new Map<string, number>();
    const parentKey = (id: string) => {
      const placed = (parentsOf.get(id) ?? []).flatMap((parent) => centre.get(parent) ?? []);
      return placed.length > 0 ? mean(placed) : undefined;
    };
    for (const id of ids) {
      const own = parentKey(id);
      if (own !== undefined) {
        key.set(id, own);
      }
    }
    for (const id of ids) {
      if (key.has(id)) {
        continue;
      }
      const beside = (siblingsOf.get(id) ?? []).flatMap((sibling) => key.get(sibling) ?? []);
      if (beside.length > 0) {
        key.set(id, mean(beside) + 0.001);
      }
    }
    const seen = new Set<string>();
    const units: Array<{ ids: string[]; key: number | undefined; order: number }> = [];
    for (const id of ids) {
      if (seen.has(id)) {
        continue;
      }
      const partner = partnerOf.get(id);
      const pair = partner && !seen.has(partner) ? [id, partner] : [id];
      for (const member of pair) {
        seen.add(member);
      }
      const keys = pair.flatMap((member) => key.get(member) ?? []);
      // the one of a couple whose family is further left stands on the left
      if (pair.length === 2 && (key.get(pair[1]) ?? Infinity) < (key.get(pair[0]) ?? Infinity)) {
        pair.reverse();
      }
      units.push({
        ids: pair,
        key: keys.length > 0 ? mean(keys) : undefined,
        order: Math.min(...pair.map((member) => inputOrder.get(member) ?? 0)),
      });
    }
    const keyed = units.filter((unit) => unit.key !== undefined);
    const loose = units.filter((unit) => unit.key === undefined);
    keyed.sort((a, b) => (a.key ?? 0) - (b.key ?? 0) || a.order - b.order);
    loose.sort((a, b) => a.order - b.order);
    const ordered = [...keyed, ...loose];

    let x = 0;
    const row: Unit[] = [];
    for (const unit of ordered) {
      const width = unitWidth(unit.ids.length);
      row.push({ ids: unit.ids, x, width, wish: x });
      x += width + unitGap;
    }
    rows.push(row);
    place(row);
  }

  /**
   * Moves each unit toward where it wants to be without changing the order or letting two overlap: once pushing
   * right from the left end, once pushing left from the right end, and the middle of the two.
   */
  const settle = (row: Unit[]) => {
    const fromLeft: number[] = [];
    let edge = -Infinity;
    for (const unit of row) {
      const x = Math.max(unit.wish, edge);
      fromLeft.push(x);
      edge = x + unit.width + unitGap;
    }
    edge = Infinity;
    for (let index = row.length - 1; index >= 0; index--) {
      const unit = row[index];
      const x = Math.min(unit.wish, edge - unit.width);
      unit.x = (fromLeft[index] + x) / 2;
      edge = x - unitGap;
    }
    place(row);
  };

  const wishFrom = (row: Unit[], relatives: Map<string, string[]>) => {
    for (const unit of row) {
      const centres = unit.ids.flatMap((id) => (relatives.get(id) ?? []).flatMap((other) => centre.get(other) ?? []));
      unit.wish = centres.length > 0 ? mean(centres) - unit.width / 2 : unit.x;
    }
    settle(row);
  };
  for (let pass = 0; pass < 2; pass++) {
    // children under the middle of their parents, from the top down
    for (let index = 1; index < rows.length; index++) {
      wishFrom(rows[index], parentsOf);
    }
    // then parents over the middle of their children, from the bottom row up: the last word, as the mock draws it
    for (let index = rows.length - 2; index >= 0; index--) {
      wishFrom(rows[index], childrenOf);
    }
  }

  const left = Math.min(...rows.map((row) => row[0].x));
  const cards: FamilyTreeCard[] = [];
  const cardOf = new Map<string, FamilyTreeCard>();
  const laidOut: FamilyTreeRow[] = [];
  let width = 0;
  for (const [rowIndex, row] of rows.entries()) {
    const y = labelHeight + rowIndex * (cardHeight + rowGap + labelHeight);
    const ids: string[] = [];
    for (const unit of row) {
      for (const [index, id] of unit.ids.entries()) {
        const card = {
          id,
          generation: generations[rowIndex],
          row: rowIndex,
          column: ids.length,
          x: round(unit.x - left + labelWidth + index * (cardWidth + partnerGap)),
          y,
        };
        ids.push(id);
        cards.push(card);
        cardOf.set(id, card);
        width = Math.max(width, card.x + cardWidth);
      }
    }
    laidOut.push({
      generation: generations[rowIndex],
      y,
      labelX: 0,
      labelY: labelHeight > 0 ? y - labelHeight : y + cardHeight / 2,
      ids,
    });
  }
  const height = rows.length * (cardHeight + labelHeight) + (rows.length - 1) * rowGap;

  const lines: FamilyTreeLine[] = [];
  const beside = (a: FamilyTreeCard, b: FamilyTreeCard) => a.row === b.row && Math.abs(a.column - b.column) === 1;
  const couples = new Set<string>();
  for (const [id, partner] of partnerOf) {
    const [a, b] = [cardOf.get(id), cardOf.get(partner)];
    if (!a || !b || a.x > b.x || !beside(a, b)) {
      continue;
    }
    couples.add(`${a.id}+${b.id}`);
    lines.push({ kind: 'partner', d: `M${a.x + cardWidth} ${a.y + partnerLineY}H${b.x}` });
  }

  // One set of lines per set of parents: down from between a couple (or from under a parent), along, and down
  // to each child.
  const families = new Map<string, { parents: FamilyTreeCard[]; children: FamilyTreeCard[] }>();
  for (const card of cards) {
    const parents = (parentsOf.get(card.id) ?? [])
      .flatMap((parent) => cardOf.get(parent) ?? [])
      .toSorted((a, b) => a.row - b.row || a.x - b.x);
    if (parents.length === 0) {
      continue;
    }
    const key = parents.map((parent) => parent.id).join('+');
    const family = families.get(key);
    if (family) {
      family.children.push(card);
    } else {
      families.set(key, { parents, children: [card] });
    }
  }
  // families that share the space between two rows each get their own height in it, so their lines stay apart
  const inGap = new Map<number, number>();
  for (const { children } of families.values()) {
    for (const row of new Set(children.map((child) => child.row))) {
      inGap.set(row, (inGap.get(row) ?? 0) + 1);
    }
  }
  const usedInGap = new Map<number, number>();
  const spread = Math.min(8, rowGap / 4);
  for (const { parents, children } of families.values()) {
    const origins: Array<{ x: number; y: number }> = [];
    const [first, second] = parents;
    if (parents.length === 2 && couples.has(`${first.id}+${second.id}`)) {
      origins.push({ x: (first.x + cardWidth + second.x) / 2, y: first.y + partnerLineY });
    } else {
      for (const parent of parents) {
        origins.push({ x: parent.x + cardWidth / 2, y: parent.y + cardHeight });
      }
    }
    const byRow = new Map<number, FamilyTreeCard[]>();
    for (const child of children) {
      const list = byRow.get(child.row);
      if (list) {
        list.push(child);
      } else {
        byRow.set(child.row, [child]);
      }
    }
    for (const [row, siblings] of byRow) {
      const count = inGap.get(row) ?? 1;
      const used = usedInGap.get(row) ?? 0;
      usedInGap.set(row, used + 1);
      const top = siblings[0].y;
      const room = rowGap / 2 - 6;
      const offset = Math.max(-room, Math.min(room, (used - (count - 1) / 2) * spread));
      const bus = round(top - labelHeight - rowGap / 2 + offset);
      let d = '';
      for (const origin of origins) {
        d += `M${round(origin.x)} ${origin.y}V${bus}`;
      }
      const xs = [...origins.map((origin) => origin.x), ...siblings.map((child) => child.x + cardWidth / 2)];
      d += `M${round(Math.min(...xs))} ${bus}H${round(Math.max(...xs))}`;
      for (const child of siblings) {
        d += `M${round(child.x + cardWidth / 2)} ${bus}V${top}`;
      }
      lines.push({ kind: 'descent', d });
    }
  }

  return { cards, rows: laidOut, lines, width: round(width), height };
}

export type FamilyTreeDirection = 'left' | 'right' | 'up' | 'down' | 'first' | 'last';

/**
 * The card an arrow key moves to: left and right along the generation, up and down to the nearest card in the
 * next generation. Undefined at an edge, where the key does nothing.
 */
export function familyTreeNeighbour(
  layout: FamilyTreeLayout,
  id: string,
  direction: FamilyTreeDirection,
): string | undefined {
  const card = layout.cards.find((candidate) => candidate.id === id);
  if (!card) {
    return;
  }
  const row = layout.rows[card.row];
  switch (direction) {
    case 'left': {
      return row.ids[card.column - 1];
    }
    case 'right': {
      return row.ids[card.column + 1];
    }
    case 'first': {
      return card.column === 0 ? undefined : row.ids[0];
    }
    case 'last': {
      return card.column === row.ids.length - 1 ? undefined : row.ids.at(-1);
    }
    default: {
      const target = card.row + (direction === 'up' ? -1 : 1);
      let nearest: FamilyTreeCard | undefined;
      for (const candidate of layout.cards) {
        if (candidate.row === target && (!nearest || Math.abs(candidate.x - card.x) < Math.abs(nearest.x - card.x))) {
          nearest = candidate;
        }
      }
      return nearest?.id;
    }
  }
}

export type FamilyTreeRelation =
  | 'root'
  | 'mother'
  | 'father'
  | 'parent'
  | 'child'
  | 'partner'
  | 'sibling'
  | 'grandparent'
  | 'grandchild'
  | 'family';

/**
 * What each person is to the person the tree starts from, as far as the tree says it plainly: their parents (by
 * role), children, partner and siblings (recorded, or sharing a parent), then grandparents and grandchildren.
 * Everyone else is simply family.
 */
export function familyTreeRelations(
  rootId: string,
  nodes: FamilyTreeLayoutNode[],
  edges: FamilyTreeLayoutEdge[],
): Map<string, FamilyTreeRelation> {
  const relations = new Map<string, FamilyTreeRelation>();
  const known = new Set(nodes.map((node) => node.id));
  if (!known.has(rootId)) {
    return relations;
  }
  relations.set(rootId, 'root');
  const set = (id: string, relation: FamilyTreeRelation) => {
    if (known.has(id) && !relations.has(id)) {
      relations.set(id, relation);
    }
  };
  const parentEdges = edges.filter((edge) => edge.type === 'parent');
  const parents = parentEdges.filter((edge) => edge.to === rootId);
  const children = parentEdges.filter((edge) => edge.from === rootId);
  for (const edge of parents) {
    set(edge.from, edge.role === 'mother' || edge.role === 'father' ? edge.role : 'parent');
  }
  for (const edge of children) {
    set(edge.to, 'child');
  }
  for (const edge of edges) {
    if ((edge.type === 'partner' || edge.type === 'sibling') && (edge.from === rootId || edge.to === rootId)) {
      set(edge.from === rootId ? edge.to : edge.from, edge.type);
    }
  }
  const parentIds = new Set(parents.map((edge) => edge.from));
  const childIds = new Set(children.map((edge) => edge.to));
  for (const edge of parentEdges) {
    if (parentIds.has(edge.from)) {
      set(edge.to, 'sibling');
    }
  }
  for (const edge of parentEdges) {
    if (parentIds.has(edge.to)) {
      set(edge.from, 'grandparent');
    }
    if (childIds.has(edge.from)) {
      set(edge.to, 'grandchild');
    }
  }
  for (const node of nodes) {
    set(node.id, 'family');
  }
  return relations;
}
