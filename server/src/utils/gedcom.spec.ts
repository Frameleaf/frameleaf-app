import {
  decodeGedcom,
  GedcomError,
  gedcomRelationships,
  parseGedcom,
  parseGedcomDate,
  proposeGedcomMatches,
  writeGedcom,
} from 'src/utils/gedcom.js';
import { describe, expect, it } from 'vitest';

const FILE = [
  '0 HEAD',
  '1 SOUR Example Tree App',
  '1 GEDC',
  '2 VERS 5.5.1',
  '1 CHAR UTF-8',
  '0 @I1@ INDI',
  '1 NAME Margaret /Taylor/',
  '2 GIVN Margaret',
  '1 NAME Maggie /Hill/',
  '1 SEX F',
  '1 BIRT',
  '2 DATE 3 MAR 1921',
  '2 PLAC Somewhere',
  '1 DEAT',
  '2 DATE ABT 1998',
  '1 NOTE A note that is',
  '2 CONT passed over',
  '1 FAMS @F1@',
  '0 @I2@ INDI',
  '1 NAME Robert /Taylor/',
  '1 SEX M',
  '1 BIRT',
  '2 DATE 1919',
  '0 @I3@ INDI',
  '1 NAME Zoë /Taylor/',
  '1 FAMC @F1@',
  '0 @I4@ INDI',
  '1 NAME Alex /Taylor/',
  '0 @F1@ FAM',
  '1 HUSB @I2@',
  '1 WIFE @I1@',
  '1 CHIL @I3@',
  '1 CHIL @I4@',
  '1 CHIL @I99@',
  '0 @F2@ FAM',
  '1 CHIL @I3@',
  '1 CHIL @I4@',
  '0 TRLR',
].join('\r\n');

describe('gedcom', () => {
  it('reads names, sex, dates and families, and passes over the rest', () => {
    const tree = parseGedcom(FILE);
    expect(tree.individuals).toEqual([
      { id: 'I1', name: 'Margaret Taylor', sex: 'F', birth: { date: '1921-03-03', year: 1921 }, death: { year: 1998 } },
      { id: 'I2', name: 'Robert Taylor', sex: 'M', birth: { year: 1919 } },
      { id: 'I3', name: 'Zoë Taylor' },
      { id: 'I4', name: 'Alex Taylor' },
    ]);
    // I99 is not in the file, so the family keeps the children it does hold
    expect(tree.families).toEqual([
      { id: 'F1', partners: ['I2', 'I1'], children: ['I3', 'I4'] },
      { id: 'F2', partners: [], children: ['I3', 'I4'] },
    ]);
  });

  it('turns families into one relationship per pair', () => {
    expect(gedcomRelationships(parseGedcom(FILE))).toEqual([
      { from: 'I2', to: 'I3', kind: 'parent', parentRole: 'father' },
      { from: 'I2', to: 'I4', kind: 'parent', parentRole: 'father' },
      { from: 'I1', to: 'I3', kind: 'parent', parentRole: 'mother' },
      { from: 'I1', to: 'I4', kind: 'parent', parentRole: 'mother' },
      { from: 'I2', to: 'I1', kind: 'partner', parentRole: null },
      { from: 'I3', to: 'I4', kind: 'sibling', parentRole: null },
    ]);
  });

  it.each([
    ['12 JAN 1950', { date: '1950-01-12', year: 1950 }],
    ['@#DGREGORIAN@ 1 feb 1900', { date: '1900-02-01', year: 1900 }],
    ['JAN 1950', { year: 1950 }],
    ['ABT 1950', { year: 1950 }],
    ['BET 1940 AND 1950', { year: 1940 }],
    ['31 FEB 1950', { year: 1950 }],
    ['@#DHEBREW@ 13 CSH 5760', undefined],
    ['unknown', undefined],
    [undefined, undefined],
  ])('reads the date %s', (value, expected) => {
    expect(parseGedcomDate(value)).toEqual(expected);
  });

  it('refuses a file that is not a family tree, with the line', () => {
    expect(() => parseGedcom('milk\neggs')).toThrow(GedcomError);
    expect(() => parseGedcom('0 @I1@ INDI\n1 NAME A')).toThrow('not a family tree file');
    try {
      parseGedcom('0 HEAD\n1 CHAR UTF-8\n\n0 @I1@ INDI\nNAME Broken');
      expect.unreachable();
    } catch (error) {
      expect((error as GedcomError).line).toBe(5);
    }
    // a line cannot sit two levels under the one before it
    expect(() => parseGedcom('0 HEAD\n2 VERS 5.5.1')).toThrow('Line 2');
  });

  it('decodes UTF-8, UTF-16 and older one-byte files', () => {
    expect(decodeGedcom(new TextEncoder().encode('0 HEAD Zoë'))).toBe('0 HEAD Zoë');
    expect(decodeGedcom(Uint8Array.from([0xff, 0xfe, 0x30, 0x00, 0x20, 0x00]))).toBe('0 ');
    expect(decodeGedcom(Uint8Array.from([0x5a, 0x6f, 0xeb]))).toBe('Zoë');
    expect(parseGedcom('﻿0 HEAD\n0 TRLR').individuals).toEqual([]);
  });

  it('writes a file that reads back to the same people and relationships', () => {
    const people = [
      { id: 'm', name: 'Margaret Taylor', birth: { date: '1921-03-03' }, death: { year: 1998 } },
      { id: 'r', name: 'Robert Taylor' },
      { id: 'z', name: 'Zoë' },
      { id: 'a', name: 'Alex @home\nTaylor' },
      { id: 'p', name: 'Pat Hill' },
      { id: 's', name: 'Sam Hill' },
    ];
    const relationships = [
      { from: 'm', to: 'z', kind: 'parent', parentRole: 'mother' },
      { from: 'r', to: 'z', kind: 'parent', parentRole: 'father' },
      { from: 'm', to: 'a', kind: 'parent', parentRole: 'mother' },
      { from: 'm', to: 'r', kind: 'partner', parentRole: null },
      { from: 'p', to: 's', kind: 'sibling', parentRole: null },
      { from: 'p', to: 'gone', kind: 'partner', parentRole: null },
    ] as const;
    const text = writeGedcom(people, [...relationships], { date: new Date(Date.UTC(2026, 11, 10)) });

    expect(text.startsWith('0 HEAD\r\n1 SOUR Frameleaf\r\n1 DATE 10 DEC 2026\r\n')).toBe(true);
    expect(text).toContain('2 VERS 5.5.1');
    expect(text).toContain(
      '1 NAME Margaret /Taylor/\r\n1 SEX F\r\n1 BIRT\r\n2 DATE 3 MAR 1921\r\n1 DEAT\r\n2 DATE 1998',
    );
    expect(text).toContain('1 NAME Zoë\r\n');
    expect(text).toContain('1 NAME Alex @@home /Taylor/');
    expect(text.endsWith('0 TRLR\r\n')).toBe(true);

    const tree = parseGedcom(text);
    expect(tree.individuals.map((item) => item.name)).toEqual([
      'Margaret Taylor',
      'Robert Taylor',
      'Zoë',
      'Alex @@home Taylor',
      'Pat Hill',
      'Sam Hill',
    ]);
    const key = (edge: { from: string; to: string; kind: string }) =>
      [edge.kind, ...[edge.from, edge.to].toSorted()].join(' ');
    expect(
      gedcomRelationships(tree)
        .map((edge) => key(edge))
        .toSorted(),
    ).toEqual(['parent I1 I3', 'parent I2 I3', 'parent I1 I4', 'partner I1 I2', 'sibling I5 I6'].toSorted());
    // the mother is the WIFE of the family, whatever order the relationship was stored in
    expect(text).toContain('1 HUSB @I2@\r\n1 WIFE @I1@\r\n1 CHIL @I3@');
  });

  it('proposes the people already here', () => {
    const individuals = [
      { id: 'I1', name: 'Margaret /Taylor/'.replaceAll('/', ''), birth: { date: '1921-03-03', year: 1921 } },
      { id: 'I2', name: 'ZOE  TAYLOR' },
      { id: 'I3', name: 'Bob Taylor', birth: { date: '1919-05-01', year: 1919 } },
      { id: 'I4', name: 'Robert Taylor', birth: { year: 1950 } },
      { id: 'I5', name: 'Margaret Taylor' },
      { id: 'I6', name: 'Nobody Here' },
    ];
    const people = [
      { id: 'margaret', name: 'Margaret Taylor', birthDate: '1921-03-03' },
      { id: 'zoe', name: 'Zoë Taylor', birthDate: null },
      { id: 'robert', name: 'Robert Taylor', birthDate: '1919-05-01T00:00:00.000Z' },
      { id: 'unnamed', name: '' },
    ];
    expect(Object.fromEntries(proposeGedcomMatches(individuals, people))).toEqual({
      I1: { personId: 'margaret', differentName: false },
      I2: { personId: 'zoe', differentName: false },
      // same day of birth and family name, another first name: offered, to be checked
      I3: { personId: 'robert', differentName: true },
      // I4 has Robert's name but another year of birth; I5 would be a second Margaret
    });
  });
});
