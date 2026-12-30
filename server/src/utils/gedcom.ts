import { basename, extname } from 'node:path';

/**
 * FL-985: GEDCOM 5.5.1 (UTF-8) parser, match proposer, and exporter for family trees.
 * Kept free of database dependencies so it can be unit-tested directly and reused cleanly.
 */

export class GedcomParseError extends Error {
  constructor(
    public readonly line: number,
    detail: string,
  ) {
    super(`Line ${line}: ${detail}`);
    this.name = 'GedcomParseError';
  }
}

export type GedcomDatePrecision = 'month' | 'year' | 'about' | null;

export type GedcomParsedDate = {
  date: string;
  precision: GedcomDatePrecision;
};

export type GedcomIndividual = {
  gedcomId: string;
  name: string;
  sex: 'M' | 'F' | 'X' | 'U' | null;
  birthDate: string | null;
  birthDatePrecision: GedcomDatePrecision;
  deathDate: string | null;
  deathDatePrecision: GedcomDatePrecision;
};

export type GedcomRelationship = {
  fromGedcomId: string;
  toGedcomId: string;
  kind: 'parent' | 'partner' | 'sibling';
  parentRole: 'mother' | 'father' | 'parent' | null;
};

export type GedcomParsedFile = {
  individuals: GedcomIndividual[];
  relationships: GedcomRelationship[];
};

const GEDCOM_MONTHS: Record<string, number> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

const MONTH_NAMES = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'] as const;

const pad2 = (n: number) => String(n).padStart(2, '0');
const pad4 = (n: number) => String(n).padStart(4, '0');

const isValidCalendarDate = (year: number, month: number, day: number): boolean => {
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
};

/** Parses common GEDCOM 5.5.1 date forms (DD MMM YYYY, MMM YYYY, YYYY, ABT/EST/CAL/BEF/AFT, or ISO). */
export const parseGedcomDate = (raw: string | null | undefined): GedcomParsedDate | null => {
  if (!raw) {
    return null;
  }
  let text = raw.trim().toUpperCase().replaceAll(/\s+/g, ' ');
  if (!text) {
    return null;
  }

  let approximate = false;
  const qualifier = /^(ABT|ABOUT|CAL|EST|BEF|AFT|CIRCA|CA\.?)\s+(.+)$/.exec(text);
  if (qualifier) {
    approximate = true;
    text = qualifier[2].trim();
  }

  // Handle BET ... AND ... or FROM ... TO ... by taking the first date as approximate
  const rangeMatch = /^(?:BET|FROM)\s+(.+?)\s+(?:AND|TO)\s+.+$/.exec(text);
  if (rangeMatch) {
    approximate = true;
    text = rangeMatch[1].trim();
  }

  // Exact ISO date YYYY-MM-DD
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (iso) {
    const y = Number(iso[1]);
    const m = Number(iso[2]);
    const d = Number(iso[3]);
    if (isValidCalendarDate(y, m, d)) {
      return { date: `${pad4(y)}-${pad2(m)}-${pad2(d)}`, precision: approximate ? 'about' : null };
    }
    return null;
  }

  // DD MMM YYYY
  const dmy = /^(\d{1,2})\s+([A-Z]{3})\s+(\d{1,4})$/.exec(text);
  if (dmy) {
    const d = Number(dmy[1]);
    const m = GEDCOM_MONTHS[dmy[2]];
    const y = Number(dmy[3]);
    if (m && isValidCalendarDate(y, m, d)) {
      return { date: `${pad4(y)}-${pad2(m)}-${pad2(d)}`, precision: approximate ? 'about' : null };
    }
    return null;
  }

  // MMM YYYY
  const my = /^([A-Z]{3})\s+(\d{1,4})$/.exec(text);
  if (my) {
    const m = GEDCOM_MONTHS[my[1]];
    const y = Number(my[2]);
    if (m && y >= 1 && y <= 9999) {
      return { date: `${pad4(y)}-${pad2(m)}-01`, precision: approximate ? 'about' : 'month' };
    }
    return null;
  }

  // YYYY
  const yOnly = /^(\d{4})$/.exec(text);
  if (yOnly) {
    const y = Number(yOnly[1]);
    if (y >= 1 && y <= 9999) {
      return { date: `${pad4(y)}-01-01`, precision: approximate ? 'about' : 'year' };
    }
  }

  return null;
};

/** Formats an ISO YYYY-MM-DD date and optional precision into a GEDCOM 5.5.1 DATE value. */
export const formatGedcomDate = (date: string | null | undefined, precision?: string | null): string | null => {
  if (!date) {
    return null;
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(date.trim());
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const monthName = MONTH_NAMES[month - 1];
  if (!monthName || !isValidCalendarDate(year, month, day)) {
    return null;
  }
  if (precision === 'year') {
    return `${pad4(year)}`;
  }
  if (precision === 'about') {
    return `ABT ${pad4(year)}`;
  }
  if (precision === 'month') {
    return `${monthName} ${pad4(year)}`;
  }
  return `${day} ${monthName} ${pad4(year)}`;
};

/** Cleans a GEDCOM NAME value like `Margaret /Morgan/` or `Margaret /Hale/ (née)` into display text. */
const cleanGedcomName = (raw: string): string =>
  raw
    .replaceAll('/', ' ')
    .replaceAll(/\s+/g, ' ')
    .trim();

/** Formats a display name into GEDCOM 5.5.1 `Given /Surname/` syntax. */
export const formatGedcomName = (name: string): string => {
  const cleaned = name.replaceAll('/', '').replaceAll(/\s+/g, ' ').trim();
  if (!cleaned) {
    return 'Unknown';
  }
  const parts = cleaned.split(' ');
  if (parts.length === 1) {
    return parts[0];
  }
  const surname = parts.pop();
  return `${parts.join(' ')} /${surname}/`;
};

type RawNode = {
  level: number;
  xref: string | null;
  tag: string;
  value: string;
  line: number;
  children: RawNode[];
};

const LINE_RE = /^(\d+)[ \t]+(?:(@[^@\s]+@)[ \t]+)?([A-Za-z0-9_]+)(?:[ \t](.*))?$/;

/**
 * Parses a GEDCOM 5.5.1 UTF-8 document into individuals and relationships.
 * Throws `GedcomParseError` with the 1-based line number on any syntax or structural error.
 */
export const parseGedcom = (input: string): GedcomParsedFile => {
  const text = input.startsWith('\uFEFF') ? input.slice(1) : input;
  const rawLines = text.split(/\r\n|\n|\r/);

  const roots: RawNode[] = [];
  const stack: RawNode[] = [];
  let prevLevel = -1;
  let sawAnyLine = false;

  for (let i = 0; i < rawLines.length; i++) {
    const lineNo = i + 1;
    const rawLine = rawLines[i];
    if (rawLine.trim() === '') {
      continue;
    }
    sawAnyLine = true;

    const match = LINE_RE.exec(rawLine.trimStart());
    if (!match) {
      throw new GedcomParseError(lineNo, 'Invalid GEDCOM line syntax');
    }
    const level = Number(match[1]);
    const xref = match[2] ?? null;
    const tag = match[3].toUpperCase();
    const value = (match[4] ?? '').trimEnd();

    if (!Number.isSafeInteger(level) || level < 0 || level > 99) {
      throw new GedcomParseError(lineNo, `Invalid GEDCOM level "${match[1]}"`);
    }
    if (prevLevel === -1 && level !== 0) {
      throw new GedcomParseError(lineNo, `Expected level 0 record at start of file, found level ${level}`);
    }
    if (level > prevLevel + 1) {
      throw new GedcomParseError(lineNo, `Unexpected level jump from ${prevLevel} to ${level}`);
    }
    if (xref && level !== 0) {
      throw new GedcomParseError(lineNo, `Cross-reference identifier ${xref} is only allowed on level 0 records`);
    }

    // Handle CONC / CONT continuations on the parent node
    if ((tag === 'CONC' || tag === 'CONT') && level > 0 && stack[level - 1]) {
      const parent = stack[level - 1];
      parent.value = tag === 'CONT' ? `${parent.value}\n${value}` : `${parent.value}${value}`;
      prevLevel = level;
      continue;
    }

    const node: RawNode = { level, xref, tag, value, line: lineNo, children: [] };
    if (level === 0) {
      roots.push(node);
      stack.length = 0;
      stack[0] = node;
    } else {
      const parent = stack[level - 1];
      if (!parent) {
        throw new GedcomParseError(lineNo, `Missing parent record for level ${level}`);
      }
      parent.children.push(node);
      stack.length = level;
      stack[level] = node;
    }
    prevLevel = level;
  }

  if (!sawAnyLine || roots.length === 0) {
    throw new GedcomParseError(1, 'File is empty');
  }
  if (roots[0].tag !== 'HEAD') {
    throw new GedcomParseError(roots[0].line, `Expected "0 HEAD" header record, found "0 ${roots[0].tag}"`);
  }

  const individuals: GedcomIndividual[] = [];
  const indiById = new Map<string, GedcomIndividual>();

  for (const record of roots) {
    if (record.tag !== 'INDI') {
      continue;
    }
    if (!record.xref) {
      throw new GedcomParseError(record.line, 'INDI record is missing a cross-reference identifier');
    }
    const nameNode = record.children.find((child) => child.tag === 'NAME');
    const sexNode = record.children.find((child) => child.tag === 'SEX');
    const birtNode = record.children.find((child) => child.tag === 'BIRT');
    const deatNode = record.children.find((child) => child.tag === 'DEAT');

    const birtDateRaw = birtNode?.children.find((child) => child.tag === 'DATE')?.value;
    const deatDateRaw = deatNode?.children.find((child) => child.tag === 'DATE')?.value;
    const birtParsed = parseGedcomDate(birtDateRaw);
    const deatParsed = parseGedcomDate(deatDateRaw);

    const rawSex = sexNode?.value.trim().toUpperCase();
    const sex: GedcomIndividual['sex'] =
      rawSex === 'M' || rawSex === 'F' || rawSex === 'X' || rawSex === 'U' ? rawSex : null;

    const individual: GedcomIndividual = {
      gedcomId: record.xref,
      name: cleanGedcomName(nameNode?.value ?? ''),
      sex,
      birthDate: birtParsed?.date ?? null,
      birthDatePrecision: birtParsed?.precision ?? null,
      deathDate: deatParsed?.date ?? null,
      deathDatePrecision: deatParsed?.precision ?? null,
    };

    if (!indiById.has(individual.gedcomId)) {
      indiById.set(individual.gedcomId, individual);
      individuals.push(individual);
    }
  }

  const relationships: GedcomRelationship[] = [];
  const seenPairs = new Set<string>();

  const addEdge = (edge: GedcomRelationship) => {
    if (edge.fromGedcomId === edge.toGedcomId) {
      return;
    }
    if (!indiById.has(edge.fromGedcomId) || !indiById.has(edge.toGedcomId)) {
      return;
    }
    const pairKey =
      edge.fromGedcomId < edge.toGedcomId
        ? `${edge.fromGedcomId}:${edge.toGedcomId}`
        : `${edge.toGedcomId}:${edge.fromGedcomId}`;
    if (seenPairs.has(pairKey)) {
      return;
    }
    seenPairs.add(pairKey);
    relationships.push(edge);
  };

  for (const record of roots) {
    if (record.tag !== 'FAM') {
      continue;
    }
    const husbIds = record.children.filter((child) => child.tag === 'HUSB').map((child) => child.value.trim());
    const wifeIds = record.children.filter((child) => child.tag === 'WIFE').map((child) => child.value.trim());
    const chilIds = record.children.filter((child) => child.tag === 'CHIL').map((child) => child.value.trim());

    const parents: Array<{ id: string; role: 'mother' | 'father' | 'parent' }> = [];
    for (const id of husbIds) {
      if (indiById.has(id)) {
        const sex = indiById.get(id)?.sex;
        parents.push({ id, role: sex === 'F' ? 'mother' : 'father' });
      }
    }
    for (const id of wifeIds) {
      if (indiById.has(id)) {
        const sex = indiById.get(id)?.sex;
        parents.push({ id, role: sex === 'M' ? 'father' : 'mother' });
      }
    }

    // Partner edges between parents in this family
    if (parents.length >= 2) {
      for (let a = 0; a < parents.length; a++) {
        for (let b = a + 1; b < parents.length; b++) {
          addEdge({
            fromGedcomId: parents[a].id,
            toGedcomId: parents[b].id,
            kind: 'partner',
            parentRole: null,
          });
        }
      }
    }

    // Parent -> child edges
    for (const childId of chilIds) {
      if (!indiById.has(childId)) {
        continue;
      }
      for (const parent of parents) {
        addEdge({
          fromGedcomId: parent.id,
          toGedcomId: childId,
          kind: 'parent',
          parentRole: parent.role,
        });
      }
    }

    // If a family has no listed parents but multiple children, link them as siblings
    if (parents.length === 0 && chilIds.length >= 2) {
      for (let a = 0; a < chilIds.length; a++) {
        for (let b = a + 1; b < chilIds.length; b++) {
          addEdge({
            fromGedcomId: chilIds[a],
            toGedcomId: chilIds[b],
            kind: 'sibling',
            parentRole: null,
          });
        }
      }
    }
  }

  return { individuals, relationships };
};

// ============================================================================
// Match Proposal (Name & Birth Date)
// ============================================================================

export type LibraryPersonCandidate = {
  personGroupId: string;
  name: string;
  birthDate: string | null;
  thumbnailPath: string;
  updatedAt: string;
};

export type ExistingTreePersonCandidate = {
  id: string;
  gedcomId: string | null;
  name: string;
};

export type ProposedGedcomMatch = {
  gedcomId: string;
  suggestedPersonId: string | null;
  matchConfidence: 'high' | 'low' | 'none';
  existingTreePersonId: string | null;
};

const NICKNAME_GROUPS: string[][] = [
  ['robert', 'bob', 'bobby', 'rob', 'robbie'],
  ['william', 'bill', 'billy', 'will', 'willy', 'liam'],
  ['margaret', 'maggie', 'meg', 'peggy', 'marge'],
  ['elizabeth', 'liz', 'lizzie', 'beth', 'betty', 'eliza'],
  ['james', 'jim', 'jimmy', 'jamie'],
  ['john', 'jack', 'johnny', 'jon'],
  ['richard', 'rick', 'dick', 'rich', 'richie'],
  ['michael', 'mike', 'mikey', 'mick'],
  ['thomas', 'tom', 'tommy'],
  ['charles', 'charlie', 'chuck'],
  ['joseph', 'joe', 'joey'],
  ['katherine', 'kate', 'katie', 'kathy', 'catherine', 'cathy'],
  ['alexandra', 'alex', 'lexi'],
  ['alexander', 'alex', 'alec'],
  ['edward', 'ed', 'eddie', 'ted', 'teddy'],
  ['susan', 'sue', 'suzie'],
  ['patricia', 'pat', 'patty', 'trish'],
  ['christopher', 'chris'],
  ['daniel', 'dan', 'danny'],
  ['nicholas', 'nick', 'nicky'],
  ['anthony', 'tony'],
  ['matthew', 'matt'],
  ['jennifer', 'jen', 'jenny'],
  ['benjamin', 'ben', 'benny'],
];

const NICKNAME_MAP = new Map<string, Set<string>>();
for (const group of NICKNAME_GROUPS) {
  const set = new Set(group);
  for (const name of group) {
    NICKNAME_MAP.set(name, set);
  }
}

const normalizeName = (value: string): string =>
  value
    .normalize('NFD')
    .replaceAll(/[\u0300-\u036F]/g, '')
    .replaceAll(/\([^)]*\)/g, ' ')
    .toLowerCase()
    .replaceAll(/[^a-z0-9\s]/g, ' ')
    .replaceAll(/\s+/g, ' ')
    .trim();

const yearOf = (isoDate: string | null | undefined): number | null => {
  if (!isoDate) {
    return null;
  }
  const match = /^(\d{4})/.exec(isoDate);
  return match ? Number(match[1]) : null;
};

const areNicknames = (a: string, b: string): boolean => {
  if (!a || !b) {
    return false;
  }
  const group = NICKNAME_MAP.get(a);
  return group ? group.has(b) : false;
};

/**
 * Proposes matches between parsed GEDCOM individuals and the owner's existing library people
 * (and existing tree people matched by `gedcomId`). Each library person is proposed at most once.
 */
export const proposeGedcomMatches = (
  individuals: GedcomIndividual[],
  libraryPeople: LibraryPersonCandidate[],
  existingTreePeople: ExistingTreePersonCandidate[],
): ProposedGedcomMatch[] => {
  const treeByGedcomId = new Map<string, ExistingTreePersonCandidate>();
  for (const tp of existingTreePeople) {
    if (tp.gedcomId) {
      treeByGedcomId.set(tp.gedcomId, tp);
    }
  }

  const normalizedLibrary = libraryPeople
    .map((person) => {
      const norm = normalizeName(person.name);
      const tokens = norm ? norm.split(' ') : [];
      return {
        person,
        norm,
        first: tokens[0] ?? '',
        last: tokens.length > 1 ? tokens[tokens.length - 1] : '',
        birthYear: yearOf(person.birthDate),
      };
    })
    .filter((entry) => entry.norm.length > 0);

  // Score all (individual, libraryPerson) pairs
  type CandidateScore = {
    indiIndex: number;
    personGroupId: string;
    score: number;
    confidence: 'high' | 'low';
  };
  const candidates: CandidateScore[] = [];

  for (let i = 0; i < individuals.length; i++) {
    const indi = individuals[i];
    if (treeByGedcomId.has(indi.gedcomId)) {
      continue;
    }
    const norm = normalizeName(indi.name);
    if (!norm) {
      continue;
    }
    const tokens = norm.split(' ');
    const first = tokens[0] ?? '';
    const last = tokens.length > 1 ? tokens[tokens.length - 1] : '';
    const birthYear = yearOf(indi.birthDate);

    for (const lib of normalizedLibrary) {
      // Reject clearly conflicting birth years (> 2 years apart)
      if (birthYear !== null && lib.birthYear !== null && Math.abs(birthYear - lib.birthYear) > 2) {
        continue;
      }
      const exactYear = birthYear !== null && lib.birthYear !== null && birthYear === lib.birthYear;
      const closeYear = birthYear !== null && lib.birthYear !== null && Math.abs(birthYear - lib.birthYear) <= 1;

      let score = 0;
      let confidence: 'high' | 'low' = 'low';

      if (norm === lib.norm) {
        score = exactYear ? 100 : 85;
        confidence = 'high';
      } else if (first && lib.first === first && (!lib.last || lib.last === last)) {
        // Library person named "Margaret" matching "Margaret Morgan"
        score = exactYear ? 92 : closeYear ? 80 : 72;
        confidence = 'high';
      } else if (first && lib.first && areNicknames(first, lib.first) && (!lib.last || lib.last === last)) {
        score = exactYear ? 68 : 55;
        confidence = 'low';
      } else if (exactYear && last && lib.last && last === lib.last) {
        score = 50;
        confidence = 'low';
      }

      if (score > 0) {
        candidates.push({ indiIndex: i, personGroupId: lib.person.personGroupId, score, confidence });
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.indiIndex - b.indiIndex);

  const claimedIndi = new Map<number, { personGroupId: string; confidence: 'high' | 'low' }>();
  const claimedPerson = new Set<string>();
  for (const cand of candidates) {
    if (claimedIndi.has(cand.indiIndex) || claimedPerson.has(cand.personGroupId)) {
      continue;
    }
    claimedIndi.set(cand.indiIndex, { personGroupId: cand.personGroupId, confidence: cand.confidence });
    claimedPerson.add(cand.personGroupId);
  }

  return individuals.map((indi, index) => {
    const existingTree = treeByGedcomId.get(indi.gedcomId);
    if (existingTree) {
      return {
        gedcomId: indi.gedcomId,
        suggestedPersonId: null,
        matchConfidence: 'none',
        existingTreePersonId: existingTree.id,
      };
    }
    const matched = claimedIndi.get(index);
    if (matched) {
      return {
        gedcomId: indi.gedcomId,
        suggestedPersonId: matched.personGroupId,
        matchConfidence: matched.confidence,
        existingTreePersonId: null,
      };
    }
    return {
      gedcomId: indi.gedcomId,
      suggestedPersonId: null,
      matchConfidence: 'none',
      existingTreePersonId: null,
    };
  });
};

// ============================================================================
// GEDCOM 5.5.1 Exporter
// ============================================================================

export type GedcomExportPerson = {
  id: string;
  name: string;
  birthDate: string | null;
  birthDatePrecision?: string | null;
  deathDate: string | null;
  deathDatePrecision?: string | null;
  thumbnailPath?: string | null;
  gedcomId?: string | null;
};

export type GedcomExportEdge = {
  fromId: string;
  toId: string;
  kind: string;
  parentRole: string | null;
};

export type GedcomExportInput = {
  submitterName?: string;
  people: GedcomExportPerson[];
  edges: GedcomExportEdge[];
  now?: Date;
};

const imageFormFromFile = (fileName: string): string => {
  const ext = extname(fileName).toLowerCase().replace(/^\./, '');
  if (ext === 'jpg' || ext === 'jpeg') {
    return 'jpeg';
  }
  if (ext === 'png' || ext === 'webp' || ext === 'gif' || ext === 'bmp' || ext === 'tif' || ext === 'tiff') {
    return ext === 'tif' ? 'tiff' : ext;
  }
  return 'jpeg';
};

const formatHeaderDate = (date: Date): string => {
  const day = date.getUTCDate();
  const month = MONTH_NAMES[date.getUTCMonth()];
  const year = date.getUTCFullYear();
  return `${day} ${month} ${year}`;
};

/**
 * Exports an owner's people (library + tree people) and relationships as a valid GEDCOM 5.5.1 UTF-8 file.
 */
export const exportGedcom = (input: GedcomExportInput): string => {
  const now = input.now ?? new Date();
  const submitter = (input.submitterName ?? '').trim() || 'Frameleaf';

  // Deterministic xref assignment for each person
  const personById = new Map<string, GedcomExportPerson>();
  const xrefOf = new Map<string, string>();
  const usedXrefs = new Set<string>(['@SUBM1@']);
  let nextIndi = 1;

  for (const person of input.people) {
    personById.set(person.id, person);
    let xref: string;
    if (person.gedcomId && /^@[A-Za-z0-9_-]+@$/.test(person.gedcomId) && !usedXrefs.has(person.gedcomId)) {
      xref = person.gedcomId;
    } else {
      do {
        xref = `@I${nextIndi++}@`;
      } while (usedXrefs.has(xref));
    }
    usedXrefs.add(xref);
    xrefOf.set(person.id, xref);
  }

  // Infer SEX from parentRole where available
  const sexOf = new Map<string, 'M' | 'F'>();
  for (const edge of input.edges) {
    if (edge.kind === 'parent') {
      if (edge.parentRole === 'mother' && !sexOf.has(edge.fromId)) {
        sexOf.set(edge.fromId, 'F');
      } else if (edge.parentRole === 'father' && !sexOf.has(edge.fromId)) {
        sexOf.set(edge.fromId, 'M');
      }
    }
  }

  // Build FAM records from partner, parent, and sibling edges
  type Family = {
    xref: string;
    husbId: string | null;
    wifeId: string | null;
    childIds: string[];
  };
  const families: Family[] = [];
  const familyByParentsKey = new Map<string, Family>();

  const parentsKey = (a: string | null, b: string | null): string => {
    const ids = [a, b].filter((v): v is string => !!v).sort();
    return ids.join(':');
  };

  const getOrCreateFamily = (parentA: string | null, parentB: string | null): Family => {
    const key = parentsKey(parentA, parentB);
    const existing = familyByParentsKey.get(key);
    if (existing) {
      return existing;
    }
    let husbId: string | null = null;
    let wifeId: string | null = null;
    const ids = [parentA, parentB].filter((v): v is string => !!v);
    if (ids.length === 1) {
      const only = ids[0];
      if (sexOf.get(only) === 'F') {
        wifeId = only;
      } else {
        husbId = only;
      }
    } else if (ids.length === 2) {
      const [first, second] = ids;
      if (sexOf.get(first) === 'F' && sexOf.get(second) !== 'F') {
        wifeId = first;
        husbId = second;
      } else if (sexOf.get(second) === 'M' && sexOf.get(first) !== 'M') {
        husbId = second;
        wifeId = first;
      } else {
        husbId = first;
        wifeId = second;
      }
    }
    const fam: Family = {
      xref: `@F${families.length + 1}@`,
      husbId,
      wifeId,
      childIds: [],
    };
    families.push(fam);
    familyByParentsKey.set(key, fam);
    return fam;
  };

  // 1. Partner edges create families first
  for (const edge of input.edges) {
    if (edge.kind === 'partner' && xrefOf.has(edge.fromId) && xrefOf.has(edge.toId)) {
      getOrCreateFamily(edge.fromId, edge.toId);
    }
  }

  // 2. Group each child's parents together
  const parentsOfChild = new Map<string, string[]>();
  for (const edge of input.edges) {
    if (edge.kind === 'parent' && xrefOf.has(edge.fromId) && xrefOf.has(edge.toId)) {
      const list = parentsOfChild.get(edge.toId) ?? [];
      if (!list.includes(edge.fromId)) {
        list.push(edge.fromId);
      }
      parentsOfChild.set(edge.toId, list);
    }
  }

  for (const [childId, parentIds] of parentsOfChild) {
    let fam: Family;
    if (parentIds.length >= 2) {
      fam = getOrCreateFamily(parentIds[0], parentIds[1]);
    } else {
      // If the sole parent is already in exactly one partner family, attach child there only if no other ambiguity;
      // otherwise create a single-parent family so we don't invent an unrecorded parent.
      fam = getOrCreateFamily(parentIds[0], null);
    }
    if (!fam.childIds.includes(childId)) {
      fam.childIds.push(childId);
    }
  }

  // 3. Explicit sibling edges where siblings don't already share a family
  for (const edge of input.edges) {
    if (edge.kind !== 'sibling' || !xrefOf.has(edge.fromId) || !xrefOf.has(edge.toId)) {
      continue;
    }
    const alreadyShared = families.some(
      (fam) => fam.childIds.includes(edge.fromId) && fam.childIds.includes(edge.toId),
    );
    if (alreadyShared) {
      continue;
    }
    const existingWithEither = families.find(
      (fam) =>
        fam.husbId === null &&
        fam.wifeId === null &&
        (fam.childIds.includes(edge.fromId) || fam.childIds.includes(edge.toId)),
    );
    if (existingWithEither) {
      if (!existingWithEither.childIds.includes(edge.fromId)) {
        existingWithEither.childIds.push(edge.fromId);
      }
      if (!existingWithEither.childIds.includes(edge.toId)) {
        existingWithEither.childIds.push(edge.toId);
      }
    } else {
      families.push({
        xref: `@F${families.length + 1}@`,
        husbId: null,
        wifeId: null,
        childIds: [edge.fromId, edge.toId],
      });
    }
  }

  // Build reverse lookup for FAMS / FAMC on each INDI
  const famsByPerson = new Map<string, string[]>();
  const famcByPerson = new Map<string, string[]>();
  const pushRef = (map: Map<string, string[]>, personId: string, famXref: string) => {
    const list = map.get(personId) ?? [];
    if (!list.includes(famXref)) {
      list.push(famXref);
    }
    map.set(personId, list);
  };

  for (const fam of families) {
    if (fam.husbId) {
      pushRef(famsByPerson, fam.husbId, fam.xref);
    }
    if (fam.wifeId) {
      pushRef(famsByPerson, fam.wifeId, fam.xref);
    }
    for (const childId of fam.childIds) {
      pushRef(famcByPerson, childId, fam.xref);
    }
  }

  const lines: string[] = [
    '0 HEAD',
    '1 SOUR Frameleaf',
    '2 NAME Frameleaf',
    '2 VERS 1.7.4',
    '1 DEST ANY',
    `1 DATE ${formatHeaderDate(now)}`,
    '1 SUBM @SUBM1@',
    '1 GEDC',
    '2 VERS 5.5.1',
    '2 FORM LINEAGE-LINKED',
    '1 CHAR UTF-8',
    '0 @SUBM1@ SUBM',
    `1 NAME ${submitter}`,
  ];

  for (const person of input.people) {
    const xref = xrefOf.get(person.id);
    if (!xref) {
      continue;
    }
    lines.push(`0 ${xref} INDI`, `1 NAME ${formatGedcomName(person.name)}`);

    const sex = sexOf.get(person.id);
    if (sex) {
      lines.push(`1 SEX ${sex}`);
    }

    const birth = formatGedcomDate(person.birthDate, person.birthDatePrecision);
    if (birth) {
      lines.push('1 BIRT', `2 DATE ${birth}`);
    }

    const death = formatGedcomDate(person.deathDate, person.deathDatePrecision);
    if (death) {
      lines.push('1 DEAT', `2 DATE ${death}`);
    }

    for (const famXref of famsByPerson.get(person.id) ?? []) {
      lines.push(`1 FAMS ${famXref}`);
    }
    for (const famXref of famcByPerson.get(person.id) ?? []) {
      lines.push(`1 FAMC ${famXref}`);
    }

    if (person.thumbnailPath) {
      const fileName = basename(person.thumbnailPath);
      if (fileName) {
        lines.push('1 OBJE', `2 FILE ${fileName}`, `3 FORM ${imageFormFromFile(fileName)}`);
      }
    }
  }

  for (const fam of families) {
    lines.push(`0 ${fam.xref} FAM`);
    if (fam.husbId) {
      const xref = xrefOf.get(fam.husbId);
      if (xref) {
        lines.push(`1 HUSB ${xref}`);
      }
    }
    if (fam.wifeId) {
      const xref = xrefOf.get(fam.wifeId);
      if (xref) {
        lines.push(`1 WIFE ${xref}`);
      }
    }
    for (const childId of fam.childIds) {
      const xref = xrefOf.get(childId);
      if (xref) {
        lines.push(`1 CHIL ${xref}`);
      }
    }
  }

  lines.push('0 TRLR');
  return `${lines.join('\r\n')}\r\n`;
};
