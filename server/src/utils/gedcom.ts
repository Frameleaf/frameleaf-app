/**
 * FL-985: reading and writing family tree files (GEDCOM 5.5.1), kept free of the database.
 *
 * Reading is best-effort across the apps that write these files: only names, sex, birth and death dates and
 * the family links are taken; sources, notes and media are passed over. A file that is not a family tree
 * file at all, or whose lines cannot be read, is refused with the line number.
 */

export type GedcomDate = {
  /** `YYYY-MM-DD`, only when the file gives a whole date. */
  date?: string;
  year?: number;
};

export type GedcomIndividual = {
  /** The file's own id for the person, without the `@`s. */
  id: string;
  name: string;
  sex?: 'M' | 'F';
  birth?: GedcomDate;
  death?: GedcomDate;
};

export type GedcomFamily = {
  id: string;
  /** The individuals named HUSB and WIFE, in that order. Either may be missing. */
  partners: string[];
  children: string[];
};

export type GedcomTree = { individuals: GedcomIndividual[]; families: GedcomFamily[] };

/** A relationship between two individuals of a file, in the shape FL-842 stores them. */
export type GedcomRelationship = {
  /** For `parent`: the parent. */
  from: string;
  to: string;
  kind: 'parent' | 'partner' | 'sibling';
  parentRole: 'mother' | 'father' | 'parent' | null;
};

/** The file could not be read as a family tree. `line` is 1-based; 0 when it is about the whole file. */
export class GedcomError extends Error {
  constructor(
    message: string,
    readonly line: number,
  ) {
    super(message);
  }
}

/** More than any family tree a person keeps; a bigger file is refused rather than held in memory. */
export const GEDCOM_MAX_BYTES = 20 * 1024 * 1024;
export const GEDCOM_MAX_INDIVIDUALS = 50_000;

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

/** The bytes as text. Family tree apps write UTF-8 or UTF-16 with a mark; older ones a one-byte set. */
export const decodeGedcom = (bytes: Uint8Array): string => {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes);
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    // ANSEL and ANSI files: plain letters read correctly, accented ones only roughly
    return new TextDecoder('latin1').decode(bytes);
  }
};

/**
 * A GEDCOM date value. Whole dates keep their day; "ABT 1950", "BET 1940 AND 1950", "JAN 1950" and the like
 * keep the (first) year only. Dates in other calendars than the Gregorian one are passed over.
 */
export const parseGedcomDate = (value: string | undefined): GedcomDate | undefined => {
  if (!value || /@#D(?!GREGORIAN)/i.test(value)) {
    return;
  }
  const text = value
    .replace(/@#DGREGORIAN@/i, '')
    .trim()
    .toUpperCase();
  const whole = /^(\d{1,2}) ([A-Z]{3}) (\d{3,4})$/.exec(text);
  if (whole) {
    const [day, month, year] = [Number(whole[1]), MONTHS.indexOf(whole[2]) + 1, Number(whole[3])];
    const date = new Date(Date.UTC(year, month - 1, day));
    if (month > 0 && date.getUTCMonth() === month - 1 && date.getUTCDate() === day) {
      return { date: date.toISOString().slice(0, 10), year };
    }
  }
  const year = /(?:^|[^\d])(\d{3,4})(?:$|[^\d])/.exec(text);
  return year ? { year: Number(year[1]) } : undefined;
};

/** "Margaret /Taylor/" as it is said: "Margaret Taylor". */
const displayName = (value: string) => value.replaceAll('/', ' ').replaceAll(/\s+/g, ' ').trim();

type Line = { level: number; id?: string; tag: string; value: string; number: number };

const LINE = /^\s*(\d{1,2})\s+(?:@([^@\s][^@]*)@\s+)?([A-Za-z0-9_]+)(?: (.*))?$/;
const pointer = (value: string) => /^@([^@]+)@/.exec(value.trim())?.[1];

/** Read a family tree file. Throws `GedcomError` with the line that could not be read. */
export const parseGedcom = (text: string): GedcomTree => {
  const lines: Line[] = [];
  const rows = text.replace(/^﻿/, '').split(/\r\n|\r|\n/);
  for (const [index, row] of rows.entries()) {
    if (row.trim() === '') {
      continue;
    }
    const match = LINE.exec(row);
    const previous = lines.at(-1);
    if (!match || Number(match[1]) > (previous ? previous.level + 1 : 0)) {
      throw new GedcomError(`Line ${index + 1} is not a family tree line`, index + 1);
    }
    lines.push({
      level: Number(match[1]),
      id: match[2],
      tag: match[3].toUpperCase(),
      value: match[4] ?? '',
      number: index + 1,
    });
  }
  if (lines.length === 0 || lines[0].tag !== 'HEAD') {
    throw new GedcomError('This is not a family tree file', lines[0]?.number ?? 0);
  }

  const individuals = new Map<string, GedcomIndividual>();
  const families = new Map<string, GedcomFamily>();
  let individual: GedcomIndividual | undefined;
  let family: GedcomFamily | undefined;
  let named = false;
  let event: 'birth' | 'death' | undefined;

  for (const line of lines) {
    if (line.level === 0) {
      individual = family = event = undefined;
      named = false;
      if (line.tag === 'INDI' && line.id) {
        if (individuals.size >= GEDCOM_MAX_INDIVIDUALS) {
          throw new GedcomError(`This file holds more than ${GEDCOM_MAX_INDIVIDUALS} people`, line.number);
        }
        individual = { id: line.id, name: '' };
        individuals.set(line.id, individual);
      } else if (line.tag === 'FAM' && line.id) {
        family = { id: line.id, partners: [], children: [] };
        families.set(line.id, family);
      }
      continue;
    }
    if (line.level === 1) {
      event = undefined;
    }
    if (individual) {
      if (line.level === 1 && line.tag === 'NAME' && !named) {
        // the first NAME is the one the person goes by; later ones are maiden and other names
        individual.name = displayName(line.value);
        named = true;
      } else if (line.level === 1 && line.tag === 'SEX') {
        const sex = line.value.trim().toUpperCase();
        individual.sex = sex === 'M' || sex === 'F' ? sex : undefined;
      } else if (line.level === 1 && (line.tag === 'BIRT' || line.tag === 'DEAT')) {
        event = line.tag === 'BIRT' ? 'birth' : 'death';
      } else if (line.level === 2 && line.tag === 'DATE' && event && !individual[event]) {
        individual[event] = parseGedcomDate(line.value);
      }
    } else if (family && line.level === 1) {
      const id = pointer(line.value);
      if (id && (line.tag === 'HUSB' || line.tag === 'WIFE') && !family.partners.includes(id)) {
        family.partners.push(id);
      } else if (id && line.tag === 'CHIL' && !family.children.includes(id)) {
        family.children.push(id);
      }
    }
  }

  return {
    individuals: [...individuals.values()],
    // a family that names someone the file does not hold keeps the people it does hold
    families: [...families.values()].map((item) => ({
      id: item.id,
      partners: item.partners.filter((id) => individuals.has(id)),
      children: item.children.filter((id) => individuals.has(id)),
    })),
  };
};

/**
 * The relationships a file's families stand for, one per pair. Children of a family with no parents named are
 * joined as siblings; with a parent named, being siblings follows from the shared parent.
 */
export const gedcomRelationships = (tree: GedcomTree): GedcomRelationship[] => {
  const sex = new Map(tree.individuals.map((item) => [item.id, item.sex]));
  const seen = new Set<string>();
  const relationships: GedcomRelationship[] = [];
  const add = (relationship: GedcomRelationship) => {
    const key = [relationship.from, relationship.to].toSorted().join('\n');
    if (relationship.from !== relationship.to && !seen.has(key)) {
      seen.add(key);
      relationships.push(relationship);
    }
  };
  for (const family of tree.families) {
    for (const parent of family.partners) {
      const role = sex.get(parent) === 'F' ? 'mother' : sex.get(parent) === 'M' ? 'father' : 'parent';
      for (const child of family.children) {
        add({ from: parent, to: child, kind: 'parent', parentRole: role });
      }
    }
    if (family.partners.length === 2) {
      add({ from: family.partners[0], to: family.partners[1], kind: 'partner', parentRole: null });
    }
    if (family.partners.length === 0) {
      for (let index = 1; index < family.children.length; index++) {
        add({ from: family.children[0], to: family.children[index], kind: 'sibling', parentRole: null });
      }
    }
  }
  return relationships;
};

export type GedcomExportPerson = { id: string; name: string; birth?: GedcomDate; death?: GedcomDate };

const gedcomDate = (value: GedcomDate | undefined) => {
  if (value?.date) {
    const [year, month, day] = value.date.split('-').map(Number);
    return `${day} ${MONTHS[month - 1]} ${year}`;
  }
  return value?.year ? String(value.year) : undefined;
};

/** One line's worth of text: a line break or a stray `@` in a name would start a new record. */
const clean = (value: string) =>
  value
    .replaceAll(/[\r\n]+/g, ' ')
    .replaceAll('@', '@@')
    .trim()
    .slice(0, 120);

const gedcomName = (name: string) => {
  const words = clean(name).split(' ').filter(Boolean);
  return words.length > 1 ? `${words.slice(0, -1).join(' ')} /${words.at(-1)}/` : (words[0] ?? '');
};

/**
 * Write people and their relationships as a GEDCOM 5.5.1 file (UTF-8). It holds names, dates of birth and
 * death and the family links, and nothing about photos.
 */
export const writeGedcom = (
  people: GedcomExportPerson[],
  relationships: GedcomRelationship[],
  options: { date?: Date } = {},
): string => {
  const known = new Set(people.map((person) => person.id));
  const edges = relationships.filter((edge) => known.has(edge.from) && known.has(edge.to));
  const sex = new Map<string, 'M' | 'F'>();
  const parentsOf = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.kind !== 'parent') {
      continue;
    }
    if (edge.parentRole === 'mother' || edge.parentRole === 'father') {
      sex.set(edge.from, edge.parentRole === 'mother' ? 'F' : 'M');
    }
    parentsOf.set(edge.to, [...(parentsOf.get(edge.to) ?? []), edge.from].slice(0, 2));
  }

  // one family per set of parents, per couple with no children, and per group of siblings with no parents
  const families = new Map<string, { partners: string[]; children: string[] }>();
  const familyOf = (partners: string[]) => {
    const key = partners.toSorted().join('\n');
    const family = families.get(key) ?? { partners, children: [] };
    families.set(key, family);
    return family;
  };
  for (const [child, parents] of parentsOf) {
    familyOf(parents).children.push(child);
  }
  for (const edge of edges) {
    if (edge.kind === 'partner') {
      familyOf([edge.from, edge.to]);
    }
  }
  const siblingGroup = new Map<string, { partners: string[]; children: string[] }>();
  for (const edge of edges) {
    if (edge.kind !== 'sibling' || parentsOf.has(edge.from) || parentsOf.has(edge.to)) {
      continue;
    }
    const group = siblingGroup.get(edge.from) ?? siblingGroup.get(edge.to) ?? { partners: [], children: [] };
    for (const id of [edge.from, edge.to]) {
      if (!group.children.includes(id)) {
        group.children.push(id);
      }
      siblingGroup.set(id, group);
    }
    families.set(`siblings\n${group.children[0]}`, group);
  }

  const ref = new Map(people.map((person, index) => [person.id, `@I${index + 1}@`]));
  const familyList = [...new Set(families.values())];
  const familiesOf = (id: string, as: 'partners' | 'children') =>
    familyList.flatMap((family, index) => (family[as].includes(id) ? [`@F${index + 1}@`] : []));

  const now = options.date ?? new Date();
  const out = [
    '0 HEAD',
    '1 SOUR Frameleaf',
    `1 DATE ${now.getUTCDate()} ${MONTHS[now.getUTCMonth()]} ${now.getUTCFullYear()}`,
    '1 SUBM @SUBM@',
    '1 GEDC',
    '2 VERS 5.5.1',
    '2 FORM LINEAGE-LINKED',
    '1 CHAR UTF-8',
    '0 @SUBM@ SUBM',
    '1 NAME Frameleaf',
  ];
  for (const person of people) {
    out.push(`0 ${ref.get(person.id)} INDI`, `1 NAME ${gedcomName(person.name)}`);
    if (sex.has(person.id)) {
      out.push(`1 SEX ${sex.get(person.id)}`);
    }
    for (const [tag, value] of [
      ['BIRT', gedcomDate(person.birth)],
      ['DEAT', gedcomDate(person.death)],
    ]) {
      if (value) {
        out.push(`1 ${tag}`, `2 DATE ${value}`);
      }
    }
    out.push(
      ...familiesOf(person.id, 'children').map((family) => `1 FAMC ${family}`),
      ...familiesOf(person.id, 'partners').map((family) => `1 FAMS ${family}`),
    );
  }
  for (const [index, family] of familyList.entries()) {
    out.push(`0 @F${index + 1}@ FAM`);
    // a family has one HUSB and one WIFE line: a known mother is the WIFE, anyone else takes the free line
    const wife = family.partners.find((id) => sex.get(id) === 'F') ?? family.partners[1];
    const husband = family.partners.find((id) => id !== wife);
    if (husband) {
      out.push(`1 HUSB ${ref.get(husband)}`);
    }
    if (wife) {
      out.push(`1 WIFE ${ref.get(wife)}`);
    }
    out.push(...family.children.map((child) => `1 CHIL ${ref.get(child)}`));
  }
  out.push('0 TRLR');
  return out.join('\r\n') + '\r\n';
};

/** A name as it is compared: no case, accents or punctuation. */
export const gedcomNameKey = (name: string) =>
  name
    .normalize('NFKD')
    .replaceAll(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

export type GedcomMatchCandidate = { id: string; name: string; birthDate?: string | null };

/**
 * The person already here that an individual of the file most likely is: the same name (and not a different
 * year of birth), or the same day of birth with the same family name, which is offered with `differentName`
 * so it gets checked. Nobody is matched to two individuals.
 */
export const proposeGedcomMatches = (
  individuals: GedcomIndividual[],
  people: GedcomMatchCandidate[],
): Map<string, { personId: string; differentName: boolean }> => {
  const byName = new Map<string, GedcomMatchCandidate[]>();
  const byBirth = new Map<string, GedcomMatchCandidate[]>();
  for (const person of people) {
    const key = gedcomNameKey(person.name);
    if (key) {
      byName.set(key, [...(byName.get(key) ?? []), person]);
    }
    if (person.birthDate) {
      const day = person.birthDate.slice(0, 10);
      byBirth.set(day, [...(byBirth.get(day) ?? []), person]);
    }
  }
  const taken = new Set<string>();
  const matches = new Map<string, { personId: string; differentName: boolean }>();
  const yearOf = (person: GedcomMatchCandidate) =>
    person.birthDate ? Number(person.birthDate.slice(0, 4)) : undefined;
  const take = (individual: GedcomIndividual, person: GedcomMatchCandidate | undefined, differentName: boolean) => {
    if (person && !taken.has(person.id) && !matches.has(individual.id)) {
      taken.add(person.id);
      matches.set(individual.id, { personId: person.id, differentName });
    }
  };
  // same name first for everyone, so a "different name" guess never takes a person an exact match wants
  for (const individual of individuals) {
    const same = (byName.get(gedcomNameKey(individual.name)) ?? []).filter(
      (person) =>
        !taken.has(person.id) &&
        (!individual.birth?.year || !yearOf(person) || individual.birth.year === yearOf(person)),
    );
    take(
      individual,
      same.find((person) => individual.birth?.date && person.birthDate?.startsWith(individual.birth.date)) ?? same[0],
      false,
    );
  }
  for (const individual of individuals) {
    const familyName = gedcomNameKey(individual.name).split(' ').at(-1);
    if (matches.has(individual.id) || !individual.birth?.date || !familyName) {
      continue;
    }
    const sameDay = (byBirth.get(individual.birth.date) ?? []).filter(
      (person) => !taken.has(person.id) && gedcomNameKey(person.name).split(' ').at(-1) === familyName,
    );
    take(individual, sameDay.length === 1 ? sameDay[0] : undefined, true);
  }
  return matches;
};
