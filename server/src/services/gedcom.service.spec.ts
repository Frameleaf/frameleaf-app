import { BadRequestException, NotFoundException } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { GedcomService } from 'src/services/gedcom.service.js';
import { parseGedcom } from 'src/utils/gedcom.js';
import { AuthFactory } from 'test/factories/auth.factory.js';
import { type ServiceMocks, newTestService } from 'test/utils.js';

const FIXTURES_DIR = resolve(import.meta.dirname, '../../test/fixtures/gedcom');

const make200IndividualGedcom = (): string => {
  const lines = [
    '0 HEAD',
    '1 SOUR Generator',
    '1 SUBM @SUBM1@',
    '1 GEDC',
    '2 VERS 5.5.1',
    '2 FORM LINEAGE-LINKED',
    '1 CHAR UTF-8',
    '0 @SUBM1@ SUBM',
    '1 NAME Generator',
  ];
  for (let i = 1; i <= 200; i++) {
    lines.push(
      `0 @I${i}@ INDI`,
      `1 NAME Person${i} /Family${Math.ceil(i / 4)}/`,
      `1 SEX ${i % 2 === 0 ? 'F' : 'M'}`,
      '1 BIRT',
      `2 DATE ${1900 + (i % 100)}`,
    );
  }
  // 50 families: each links 2 partners and 2 children
  for (let f = 0; f < 50; f++) {
    const base = f * 4 + 1;
    lines.push(
      `0 @F${f + 1}@ FAM`,
      `1 HUSB @I${base}@`,
      `1 WIFE @I${base + 1}@`,
      `1 CHIL @I${base + 2}@`,
      `1 CHIL @I${base + 3}@`,
    );
  }
  lines.push('0 TRLR');
  return `${lines.join('\r\n')}\r\n`;
};

describe(GedcomService.name, () => {
  let sut: GedcomService;
  let mocks: ServiceMocks;

  const owner = AuthFactory.create();
  const pMargaret = '11111111-1111-4111-8111-111111111111';
  const pRobert = '22222222-2222-4222-8222-222222222222';
  const pTaylor = '33333333-3333-4333-8333-333333333333';
  const tEdith = '44444444-4444-4444-8444-444444444444';

  beforeEach(() => {
    ({ sut, mocks } = newTestService(GedcomService));
    mocks.access.person.checkOwnerAccess.mockImplementation((_userId, ids) => Promise.resolve(ids));
    mocks.person.getTreePeople.mockResolvedValue([]);
    mocks.person.getAllFamilyRelationships.mockResolvedValue([]);
    mocks.person.getAllPeopleForGedcom.mockResolvedValue([]);
    mocks.person.getOwnPeople.mockResolvedValue([]);
    mocks.person.createFamilyRelationships.mockImplementation((_ownerId, edges) => Promise.resolve(edges.length));
  });

  describe('exportGedcom', () => {
    it('exports a valid GEDCOM 5.5.1 UTF-8 tree with INDI, BIRT/DEAT, FAMC/FAMS, and filename-only OBJE', async () => {
      mocks.person.getAllPeopleForGedcom.mockResolvedValue([
        {
          personGroupId: pMargaret,
          name: 'Margaret Morgan',
          birthDate: new Date('1942-03-12T00:00:00Z'),
          thumbnailPath: '/upload/thumbs/user-1/margaret-face.jpeg',
          isHidden: false,
          updatedAt: new Date('2026-01-01T00:00:00Z'),
          deathDate: new Date('2020-01-01T00:00:00Z'),
          birthDatePrecision: null,
          deathDatePrecision: 'year',
        },
        {
          personGroupId: pTaylor,
          name: 'Taylor Morgan',
          birthDate: new Date('1968-05-14T00:00:00Z'),
          thumbnailPath: '',
          isHidden: false,
          updatedAt: new Date('2026-01-01T00:00:00Z'),
          deathDate: null,
          birthDatePrecision: null,
          deathDatePrecision: null,
        },
      ]);
      mocks.person.getTreePeople.mockResolvedValue([
        {
          id: tEdith,
          ownerId: owner.user.id,
          name: 'Edith Hale',
          birthDate: new Date('1915-01-01T00:00:00Z'),
          birthDatePrecision: 'year',
          deathDate: new Date('1998-01-01T00:00:00Z'),
          deathDatePrecision: 'year',
          gedcomId: '@I6@',
          updatedAt: new Date('2026-01-01T00:00:00Z'),
        },
      ]);
      mocks.person.getAllFamilyRelationships.mockResolvedValue([
        {
          personGroupId: pMargaret,
          treePersonId: null,
          relatedPersonGroupId: pTaylor,
          relatedTreePersonId: null,
          kind: 'parent',
          parentRole: 'mother',
        },
        {
          personGroupId: null,
          treePersonId: tEdith,
          relatedPersonGroupId: pMargaret,
          relatedTreePersonId: null,
          kind: 'parent',
          parentRole: 'mother',
        },
      ]);

      const result = await sut.exportGedcom(owner);
      expect(result.fileName).toBe('family-tree.ged');
      expect(result.content).toContain('0 HEAD');
      expect(result.content).toContain('2 VERS 5.5.1');
      expect(result.content).toContain('1 CHAR UTF-8');
      expect(result.content).toContain('1 SUBM @SUBM1@');
      expect(result.content).toContain('1 NAME Margaret /Morgan/');
      expect(result.content).toContain('2 DATE 12 MAR 1942');
      expect(result.content).toContain('2 DATE 2020');
      expect(result.content).toContain('2 FILE margaret-face.jpeg');
      expect(result.content).toContain('3 FORM jpeg');
      expect(result.content).not.toContain('/upload/thumbs/');
      expect(result.content).toContain('0 TRLR');

      // Round-trip validation: exported GEDCOM parses cleanly without errors
      const reparsed = parseGedcom(result.content);
      expect(reparsed.individuals).toHaveLength(3);
      expect(reparsed.relationships).toHaveLength(2);
    });
  });

  describe('previewImport', () => {
    it('proposes high and low confidence matches by name and birth date from the fixture file', async () => {
      const buffer = readFileSync(resolve(FIXTURES_DIR, 'family-tree.ged'));
      mocks.person.getAllPeopleForGedcom.mockResolvedValue([
        {
          personGroupId: pMargaret,
          name: 'Margaret',
          birthDate: new Date('1942-03-12T00:00:00Z'),
          thumbnailPath: '/thumbs/margaret.jpg',
          isHidden: false,
          updatedAt: new Date('2026-01-01T00:00:00Z'),
          deathDate: null,
          birthDatePrecision: null,
          deathDatePrecision: null,
        },
        {
          personGroupId: pRobert,
          name: 'Robert',
          birthDate: new Date('1939-01-01T00:00:00Z'),
          thumbnailPath: '/thumbs/robert.jpg',
          isHidden: false,
          updatedAt: new Date('2026-01-01T00:00:00Z'),
          deathDate: null,
          birthDatePrecision: 'year',
          deathDatePrecision: null,
        },
      ]);

      const preview = await sut.previewImport(owner, { originalname: 'family-tree.ged', buffer });
      expect(preview.fileName).toBe('family-tree.ged');
      expect(preview.peopleCount).toBe(6);
      expect(preview.relationshipCount).toBe(7);

      const margaret = preview.individuals.find((i) => i.gedcomId === '@I1@');
      expect(margaret?.suggestedPersonId).toBe(pMargaret);
      expect(margaret?.matchConfidence).toBe('high');

      const bob = preview.individuals.find((i) => i.gedcomId === '@I2@');
      expect(bob?.suggestedPersonId).toBe(pRobert);
      expect(bob?.matchConfidence).toBe('low');

      const edith = preview.individuals.find((i) => i.gedcomId === '@I6@');
      expect(edith?.suggestedPersonId).toBeNull();
      expect(edith?.matchConfidence).toBe('none');
    });

    it('fails malformed files with the exact line number', async () => {
      const buffer = readFileSync(resolve(FIXTURES_DIR, 'malformed.ged'));
      await expect(sut.previewImport(owner, { originalname: 'malformed.ged', buffer })).rejects.toThrow(
        BadRequestException,
      );
      try {
        await sut.previewImport(owner, { originalname: 'malformed.ged', buffer });
      } catch (error) {
        expect(error).toBeInstanceOf(BadRequestException);
        const response = (error as BadRequestException).getResponse() as { message: string; line: number };
        expect(response.line).toBe(8);
        expect(response.message).toContain('Line 8');
      }
    });
  });

  describe('applyImport', () => {
    it('imports a 200-individual file, proposes matches, and applies only confirmed rows', async () => {
      const buffer = Buffer.from(make200IndividualGedcom(), 'utf8');
      mocks.person.getAllPeopleForGedcom.mockResolvedValue([
        {
          personGroupId: pTaylor,
          name: 'Person1 Family1',
          birthDate: new Date('1901-01-01T00:00:00Z'),
          thumbnailPath: '',
          isHidden: false,
          updatedAt: new Date('2026-01-01T00:00:00Z'),
          deathDate: null,
          birthDatePrecision: 'year',
          deathDatePrecision: null,
        },
      ]);
      mocks.person.getOwnPeople.mockResolvedValue([{ personGroupId: pTaylor } as never]);

      let treeSeq = 0;
      mocks.person.upsertTreePerson.mockImplementation(() =>
        Promise.resolve({
          id: `00000000-0000-4000-8000-${String(++treeSeq).padStart(12, '0')}`,
          created: true,
        }),
      );

      const preview = await sut.previewImport(owner, { originalname: 'large-200.ged', buffer });
      expect(preview.peopleCount).toBe(200);
      expect(preview.individuals[0].suggestedPersonId).toBe(pTaylor);

      // Confirm only the first 4 individuals (Family 1), skip the other 196
      const decisions = preview.individuals.map((indi, idx) => {
        if (idx === 0) {
          return { gedcomId: indi.gedcomId, action: 'match' as const, personId: pTaylor };
        }
        if (idx < 4) {
          return { gedcomId: indi.gedcomId, action: 'create' as const };
        }
        return { gedcomId: indi.gedcomId, action: 'skip' as const };
      });

      const applied = await sut.applyImport(owner, preview.importId, { decisions });
      expect(applied.matchedCount).toBe(1);
      expect(applied.createdTreePeopleCount).toBe(3);
      expect(applied.skippedCount).toBe(196);
      // Family 1 has 1 partner edge + 4 parent-child edges = 5 relationships
      expect(applied.relationshipsAddedCount).toBe(5);
      expect(mocks.person.upsertTreePerson).toHaveBeenCalledTimes(3);

      // Session is consumed after apply
      await expect(sut.applyImport(owner, preview.importId, { decisions })).rejects.toThrow(NotFoundException);
    });

    it('re-importing the same file reuses existing tree people by gedcomId without duplicating', async () => {
      const buffer = readFileSync(resolve(FIXTURES_DIR, 'family-tree.ged'));
      const store = new Map<string, string>();
      mocks.person.upsertTreePerson.mockImplementation((_ownerId, data) => {
        const key = data.gedcomId ?? data.name;
        const existing = store.get(key);
        if (existing) {
          return Promise.resolve({ id: existing, created: false });
        }
        const id = `55555555-5555-4555-8555-${String(store.size + 1).padStart(12, '0')}`;
        store.set(key, id);
        return Promise.resolve({ id, created: true });
      });

      // First import
      const firstPreview = await sut.previewImport(owner, { originalname: 'family-tree.ged', buffer });
      const firstApplied = await sut.applyImport(owner, firstPreview.importId, {
        decisions: firstPreview.individuals.map((i) => ({ gedcomId: i.gedcomId, action: 'create' as const })),
      });
      expect(firstApplied.createdTreePeopleCount).toBe(6);
      expect(firstApplied.reusedTreePeopleCount).toBe(0);

      // Second import of the same file
      mocks.person.getTreePeople.mockResolvedValue(
        [...store].map(([gedcomId, id]) => ({
          id,
          ownerId: owner.user.id,
          name: gedcomId,
          birthDate: null,
          birthDatePrecision: null,
          deathDate: null,
          deathDatePrecision: null,
          gedcomId,
          updatedAt: new Date('2026-01-01T00:00:00Z'),
        })),
      );
      const secondPreview = await sut.previewImport(owner, { originalname: 'family-tree.ged', buffer });
      expect(secondPreview.individuals.every((i) => i.existingTreePersonId !== null)).toBe(true);

      const secondApplied = await sut.applyImport(owner, secondPreview.importId, {
        decisions: secondPreview.individuals.map((i) => ({ gedcomId: i.gedcomId, action: 'create' as const })),
      });
      expect(secondApplied.createdTreePeopleCount).toBe(0);
      expect(secondApplied.reusedTreePeopleCount).toBe(6);
      expect(store.size).toBe(6);
    });
  });
});
