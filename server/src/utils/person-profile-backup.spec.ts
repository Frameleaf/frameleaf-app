import { randomUUID } from 'node:crypto';
import { type BuddyMetadata, buddyLibraryForOwner, readBuddyMetadata } from 'src/utils/buddy-backup-metadata.js';
import { type CloudBackupManifest, cloudBackupPersonSchema, readManifestSection } from 'src/utils/cloud-backup.js';
import { backupPersonProfile, isBackupPersonProfile, restoredPersonProfile } from 'src/utils/person-profile-backup.js';
import { PreservationPeopleSchema } from 'src/utils/preservation.js';

/** What a backup reads back after it has been written out and read in again. */
const stored = <T>(value: T): unknown => JSON.parse(JSON.stringify(value));

describe('a person profile in backups (FL-1643)', () => {
  const row = {
    deathDate: new Date('2019-03-01T00:00:00.000Z'),
    notes: 'Loved the lake house.\nAlways brought plums.',
    birthDatePrecision: 'year',
    deathDatePrecision: 'month',
  };
  const profile = {
    deathDate: '2019-03-01',
    notes: 'Loved the lake house.\nAlways brought plums.',
    birthDatePrecision: 'year',
    deathDatePrecision: 'month',
  };
  const person = (ownerId: string, kept?: ReturnType<typeof backupPersonProfile>) => ({
    ownerId,
    name: 'Nana',
    birthDate: '1931-01-01',
    isHidden: false,
    isFavorite: true,
    ...(kept && { profile: kept }),
  });

  describe('what is written', () => {
    it('keeps the date of passing, the notes and how much of each date is known', () => {
      expect(backupPersonProfile(row)).toEqual(profile);
      expect(backupPersonProfile({ ...row, deathDate: '2019-03-01' })).toEqual(profile);
    });

    it('writes nothing for a person the owner kept nothing about', () => {
      expect(backupPersonProfile(undefined)).toBeUndefined();
      expect(backupPersonProfile({})).toBeUndefined();
      expect(
        backupPersonProfile({ deathDate: null, notes: null, birthDatePrecision: null, deathDatePrecision: null }),
      ).toBeUndefined();
      expect(backupPersonProfile({ deathDate: null, notes: '' })).toBeUndefined();
    });

    it('keeps a profile that holds only notes, or only a date', () => {
      expect(backupPersonProfile({ notes: 'Plums' })).toEqual({
        deathDate: null,
        notes: 'Plums',
        birthDatePrecision: null,
        deathDatePrecision: null,
      });
      expect(backupPersonProfile({ deathDate: '2001-12-31', notes: null })).toEqual({
        deathDate: '2001-12-31',
        notes: null,
        birthDatePrecision: null,
        deathDatePrecision: null,
      });
    });
  });

  describe('what is read back', () => {
    it.each([
      [{ ...profile, deathDate: '2019-02-30' }],
      [{ ...profile, deathDate: '2019-03-01T00:00:00.000Z' }],
      [{ ...profile, notes: 7 }],
      [{ ...profile, deathDatePrecision: 'decade' }],
      [{ deathDate: '2019-03-01' }],
      ['Loved the lake house'],
      [null],
      [[]],
    ])('refuses a profile it cannot put back (%j)', (value) => {
      expect(isBackupPersonProfile(value)).toBe(false);
      expect(restoredPersonProfile(value)).toBeUndefined();
    });

    it('puts back only the profile, whatever else a later version wrote beside it', () => {
      expect(restoredPersonProfile({ ...profile, somethingNewer: true })).toEqual(profile);
    });
  });

  describe('Cloud Backup', () => {
    it('round-trips a profile through the manifest people section', () => {
      const ownerId = randomUUID();
      const personId = randomUUID();
      const section = stored({ [personId]: person(ownerId, backupPersonProfile(row)) });

      const people = readManifestSection(section, cloudBackupPersonSchema);

      expect(people[personId].ownerId).toBe(ownerId);
      expect(restoredPersonProfile(people[personId].profile)).toEqual(profile);
    });

    it('still reads a backup made before profiles were kept', () => {
      const personId = randomUUID();
      const people = readManifestSection(stored({ [personId]: person(randomUUID()) }), cloudBackupPersonSchema);

      expect(people[personId].name).toBe('Nana');
      expect(restoredPersonProfile(people[personId].profile)).toBeUndefined();
    });

    it('brings the person back without a profile it cannot read', () => {
      const personId = randomUUID();
      const section = stored({ [personId]: { ...person(randomUUID()), profile: { ...profile, notes: 7 } } });

      const people = readManifestSection(section, cloudBackupPersonSchema);

      expect(people[personId].name).toBe('Nana');
      expect(people[personId].profile).toBeUndefined();
    });
  });

  describe('Buddy Backup', () => {
    const metadata = (peopleByOwner: BuddyMetadata['peopleByOwner']) =>
      stored({ version: 1, peopleByOwner, albums: {} } satisfies BuddyMetadata);

    it('round-trips a profile through the snapshot metadata', () => {
      const ownerId = randomUUID();
      const personId = randomUUID();

      const read = readBuddyMetadata(
        metadata({ [ownerId]: { [personId]: person(ownerId, backupPersonProfile(row)) } }),
      )!;

      expect(restoredPersonProfile(read.peopleByOwner[ownerId][personId].profile)).toEqual(profile);
    });

    it('still reads a snapshot made before profiles were kept', () => {
      const ownerId = randomUUID();
      const personId = randomUUID();

      const read = readBuddyMetadata(metadata({ [ownerId]: { [personId]: person(ownerId) } }))!;

      expect(read.peopleByOwner[ownerId][personId]).toEqual(person(ownerId));
    });

    it('refuses a snapshot whose profile is not one', () => {
      const ownerId = randomUUID();
      const broken = { ...person(ownerId), profile: { ...profile, deathDatePrecision: 'decade' } };

      expect(() => readBuddyMetadata(metadata({ [ownerId]: { [randomUUID()]: broken as never } }))).toThrow(
        'Invalid Buddy person record',
      );
      expect(() =>
        readBuddyMetadata(metadata({ [ownerId]: { [randomUUID()]: { ...person(ownerId), other: 1 } as never } })),
      ).toThrow('Invalid Buddy metadata fields');
    });

    it("gives each owner their own notes about a shared person, never a partner's", () => {
      const ownerId = randomUUID();
      const partnerId = randomUUID();
      const personId = randomUUID();
      const read = readBuddyMetadata(
        metadata({
          [ownerId]: { [personId]: person(ownerId, backupPersonProfile(row)) },
          [partnerId]: { [personId]: person(partnerId) },
        }),
      )!;
      const library = { assets: {}, albums: {}, people: {} } as unknown as CloudBackupManifest;

      const own = buddyLibraryForOwner({ library, metadata: read }, ownerId);
      const partner = buddyLibraryForOwner({ library, metadata: read }, partnerId);

      expect(restoredPersonProfile(own.people[personId].profile)).toEqual(profile);
      expect(partner.people[personId].ownerId).toBe(partnerId);
      expect(partner.people[personId].profile).toBeUndefined();
      expect(JSON.stringify(partner.people)).not.toContain('plums');
    });
  });

  describe('preservation packages', () => {
    const packaged = (kept?: ReturnType<typeof backupPersonProfile>) => ({
      id: randomUUID(),
      name: 'Nana',
      birthDate: '1931-01-01',
      isHidden: false,
      isFavorite: true,
      color: null,
      ...(kept && { profile: kept }),
    });

    it('round-trips a profile through people.json', () => {
      const [read] = PreservationPeopleSchema.parse(stored([packaged(backupPersonProfile(row))]));

      expect(restoredPersonProfile(read.profile)).toEqual(profile);
    });

    it('still reads a package made before profiles were kept', () => {
      const [read] = PreservationPeopleSchema.parse(stored([packaged()]));

      expect(read.profile).toBeUndefined();
    });

    it('refuses a package whose profile is not one', () => {
      const broken = { ...packaged(), profile: { ...profile, deathDate: 'last spring' } };

      expect(PreservationPeopleSchema.safeParse(stored([broken])).success).toBe(false);
    });
  });
});
