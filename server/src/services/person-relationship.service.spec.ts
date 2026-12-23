import { BadRequestException, NotFoundException } from '@nestjs/common';
import { BaseService } from 'src/services/base.service.js';
import { PartnerPeopleService } from 'src/services/partner-people.service.js';
import { PersonRelationshipService } from 'src/services/person-relationship.service.js';
import {
  type PersonRelationshipEdge,
  groupRelationships,
  mergedRelationships,
  refuseRelationship,
  relationshipEdge,
} from 'src/utils/person-relationship.js';
import { AuthFactory } from 'test/factories/auth.factory.js';
import { PersonFactory } from 'test/factories/person.factory.js';
import { newUuid } from 'test/small.factory.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const [a, b, c, d] = [
  '00000000-0000-4000-a000-00000000000a',
  '00000000-0000-4000-a000-00000000000b',
  '00000000-0000-4000-a000-00000000000c',
  '00000000-0000-4000-a000-00000000000d',
];
const parent = (parentId: string, childId: string, parentRole = 'parent'): PersonRelationshipEdge => ({
  personGroupId: parentId,
  relatedPersonGroupId: childId,
  kind: 'parent',
  parentRole,
});

describe('person relationship rules', () => {
  it('stores "b is a\'s mother" with the parent first, and "child" the other way round', () => {
    expect(relationshipEdge(a, b, 'mother')).toEqual(parent(b, a, 'mother'));
    expect(relationshipEdge(a, b, 'child')).toEqual(parent(a, b));
  });

  it('stores partners and siblings smaller id first, whichever way they are asked for', () => {
    expect(relationshipEdge(b, a, 'partner')).toEqual(relationshipEdge(a, b, 'partner'));
    expect(relationshipEdge(b, a, 'sibling').personGroupId).toBe(a);
  });

  it('shows a parent from both ends', () => {
    const edges = [parent(a, b, 'mother')];
    expect(groupRelationships(edges, a).children).toEqual([{ personId: b, parentRole: 'mother' }]);
    expect(groupRelationships(edges, b).parents).toEqual([{ personId: a, parentRole: 'mother' }]);
  });

  it('adds people who share a parent as siblings, once, and says they are inferred', () => {
    const edges = [parent(a, b), parent(a, c), relationshipEdge(b, d, 'sibling')];
    const groups = groupRelationships(edges, b);
    expect(groups.siblings.toSorted()).toEqual([c, d]);
    expect(groups.inferredSiblingIds).toEqual([c]);
  });

  it('does not repeat a recorded sibling who also shares a parent', () => {
    const groups = groupRelationships([parent(a, b), parent(a, c), relationshipEdge(b, c, 'sibling')], b);
    expect(groups.siblings).toEqual([c]);
    expect(groups.inferredSiblingIds).toEqual([]);
  });

  it('refuses a loop at any depth', () => {
    expect(refuseRelationship([parent(a, b), parent(b, c)], parent(c, a))).toBe('cycle');
    expect(refuseRelationship([parent(a, b)], parent(b, a))).toBe('inverse-parent');
  });

  it('refuses a second mother, a second father and a third parent', () => {
    expect(refuseRelationship([parent(a, c, 'mother')], parent(b, c, 'mother'))).toBe('mother-exists');
    expect(refuseRelationship([parent(a, c, 'father')], parent(b, c, 'father'))).toBe('father-exists');
    expect(refuseRelationship([parent(a, c, 'mother'), parent(b, c, 'father')], parent(d, c))).toBe('two-parents');
  });

  it('refuses a parent who is also a partner or sibling, and a duplicate', () => {
    expect(refuseRelationship([parent(a, b)], relationshipEdge(a, b, 'partner'))).toBe('other-relationship');
    expect(refuseRelationship([relationshipEdge(a, b, 'sibling')], parent(a, b))).toBe('other-relationship');
    expect(refuseRelationship([relationshipEdge(a, b, 'partner')], relationshipEdge(b, a, 'partner'))).toBe(
      'duplicate',
    );
  });

  describe('merge', () => {
    it('gives the person who stays the union of relationships', () => {
      expect(mergedRelationships([parent(c, a, 'mother'), parent(b, d)], a, b)).toEqual([parent(c, b, 'mother')]);
    });

    it('drops what would link the survivor to themselves or repeat what they have', () => {
      const edges = [parent(a, b), relationshipEdge(a, c, 'partner'), relationshipEdge(b, c, 'partner')];
      expect(mergedRelationships(edges, a, b)).toEqual([]);
    });

    it('drops what the rules refuse, such as a second mother', () => {
      expect(mergedRelationships([parent(c, a, 'mother'), parent(d, b, 'mother')], a, b)).toEqual([]);
    });
  });
});

describe(PersonRelationshipService.name, () => {
  let sut: PersonRelationshipService;
  let mocks: ServiceMocks;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(PersonRelationshipService));
  });

  const own = (auth: ReturnType<typeof AuthFactory.create>, ...names: string[]) => {
    const people = names.map((name) => PersonFactory.create({ ownerId: auth.user.id, name }));
    const ownIds = new Set(people.map((person) => person.personGroupId));
    mocks.access.person.checkOwnerAccess.mockImplementation((_userId, ids) =>
      Promise.resolve(new Set([...ids].filter((id) => ownIds.has(id)))),
    );
    mocks.person.getByGroupId.mockImplementation(({ personGroupId }) =>
      Promise.resolve(people.find((person) => person.personGroupId === personGroupId)),
    );
    mocks.person.getOwnPeople.mockImplementation((_owner, ids) =>
      Promise.resolve(people.filter((person) => ids.includes(person.personGroupId))),
    );
    return people;
  };

  it("answers 404 for someone else's person, on read and on edit", async () => {
    const auth = AuthFactory.create();
    mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set());
    await expect(sut.get(auth, newUuid())).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      sut.create(auth, newUuid(), { relatedPersonId: newUuid(), relation: 'sibling' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(sut.remove(auth, newUuid(), newUuid())).rejects.toBeInstanceOf(NotFoundException);
    expect(mocks.person.createRelationships).not.toHaveBeenCalled();
    expect(mocks.person.deleteRelationship).not.toHaveBeenCalled();
  });

  it("refuses a related person who is not the caller's", async () => {
    const auth = AuthFactory.create();
    const [alex] = own(auth, 'Alex');
    await expect(
      sut.create(auth, alex.personGroupId, { relatedPersonId: newUuid(), relation: 'sibling' }),
    ).rejects.toThrow('Both people must be your own people');
    expect(mocks.person.createRelationships).not.toHaveBeenCalled();
  });

  it('records a parent and returns the family', async () => {
    const auth = AuthFactory.create();
    const [alex, mum] = own(auth, 'Alex', 'Mum');
    const edge = parent(mum.personGroupId, alex.personGroupId, 'mother');
    mocks.person.getRelationships.mockResolvedValueOnce([]).mockResolvedValue([edge]);

    const family = await sut.create(auth, alex.personGroupId, {
      relatedPersonId: mum.personGroupId,
      relation: 'mother',
    });

    expect(mocks.person.createRelationships).toHaveBeenCalledWith(auth.user.id, [edge]);
    expect(family.parents).toEqual([
      { person: expect.objectContaining({ id: mum.personGroupId, name: 'Mum' }), parentRole: 'mother' },
    ]);
    expect(mocks.partnerOrigin.markPersonOverridden).toHaveBeenCalledWith(
      auth.user.id,
      [alex.personGroupId, mum.personGroupId],
      ['relationships'],
    );
  });

  it('refuses a loop in the words of the mock, changing nothing', async () => {
    const auth = AuthFactory.create();
    const [emma, margaret] = own(auth, 'Emma', 'Margaret');
    mocks.person.getRelationships.mockResolvedValue([parent(margaret.personGroupId, c), parent(c, emma.personGroupId)]);

    const error = await sut
      .create(auth, margaret.personGroupId, { relatedPersonId: emma.personGroupId, relation: 'parent' })
      .catch((error_) => error_);

    expect(error).toBeInstanceOf(BadRequestException);
    expect(error.getResponse()).toMatchObject({
      message: "Emma is descended from Margaret, so Emma can't also be Margaret's parent.",
      reason: 'cycle',
    });
    expect(mocks.person.createRelationships).not.toHaveBeenCalled();
  });

  it('leaves out a relative this session may not see', async () => {
    const auth = AuthFactory.create();
    const [alex, hidden] = own(auth, 'Alex', 'Hidden');
    mocks.person.getRelationships.mockResolvedValue([parent(hidden.personGroupId, alex.personGroupId)]);
    mocks.access.person.checkOwnerAccess
      .mockResolvedValueOnce(new Set([alex.personGroupId]))
      .mockResolvedValueOnce(new Set());

    await expect(sut.get(auth, alex.personGroupId)).resolves.toMatchObject({ parents: [] });
  });

  it('answers 404 when there is nothing to remove', async () => {
    const auth = AuthFactory.create();
    const [alex, sam] = own(auth, 'Alex', 'Sam');
    mocks.person.deleteRelationship.mockResolvedValue(false);
    await expect(sut.remove(auth, alex.personGroupId, sam.personGroupId)).rejects.toBeInstanceOf(NotFoundException);
  });

  describe('getFamilyTree (FL-981)', () => {
    /** The owner's people as the tree reads them; `own` makes them the caller's. */
    const family = (auth: ReturnType<typeof AuthFactory.create>, ...names: string[]) => {
      const people = own(auth, ...names);
      const rows = people.map((person) => ({
        personGroupId: person.personGroupId,
        name: person.name,
        birthDate: null as Date | string | null,
        thumbnailPath: '/thumbs/face.jpeg',
        isHidden: false,
        updatedAt: new Date('2026-12-01T00:00:00.000Z'),
        deathDate: null as Date | string | null,
        birthDatePrecision: null as string | null,
        deathDatePrecision: null as string | null,
      }));
      mocks.person.getFamilyTreePeople.mockImplementation((_owner, ids) =>
        Promise.resolve(rows.filter((row) => ids.includes(row.personGroupId)) as never),
      );
      return rows;
    };
    const ids = (tree: { nodes: Array<{ id: string }> }) => tree.nodes.map((node) => node.id);

    it('is empty when no relationships are recorded', async () => {
      const auth = AuthFactory.create();
      family(auth, 'Taylor');
      await expect(sut.getFamilyTree(auth, { generations: 4 })).resolves.toEqual({
        rootId: null,
        selfId: null,
        nodes: [],
        edges: [],
        truncated: false,
      });
      expect(mocks.person.getFamilyTreePeople).not.toHaveBeenCalled();
    });

    it('starts from the person linked to the account, with dates and generations', async () => {
      const auth = AuthFactory.create();
      const [taylor, mum, emma, jamie] = family(auth, 'Taylor', 'Margaret', 'Emma', 'Jamie');
      mum.birthDate = '1950-04-02';
      mum.deathDate = new Date('2020-01-01T00:00:00.000Z');
      mum.deathDatePrecision = 'year';
      emma.thumbnailPath = '';
      mocks.person.getSelfPersonId.mockResolvedValue(taylor.personGroupId);
      mocks.person.getRelationships.mockResolvedValue([
        parent(mum.personGroupId, taylor.personGroupId, 'mother'),
        parent(taylor.personGroupId, emma.personGroupId, 'father'),
        relationshipEdge(taylor.personGroupId, jamie.personGroupId, 'partner'),
      ]);

      const tree = await sut.getFamilyTree(auth, { generations: 4 });

      expect(tree.rootId).toBe(taylor.personGroupId);
      expect(tree.selfId).toBe(taylor.personGroupId);
      expect(tree.truncated).toBe(false);
      expect(tree.nodes[0]).toEqual({
        id: taylor.personGroupId,
        personId: taylor.personGroupId,
        name: 'Taylor',
        generation: 0,
        birthDate: null,
        birthDatePrecision: null,
        deathDate: null,
        deathDatePrecision: null,
        hasThumbnail: true,
        isHidden: false,
        updatedAt: '2026-12-01T00:00:00.000Z',
      });
      const byName = Object.fromEntries(tree.nodes.map((node) => [node.name, node]));
      expect(byName.Margaret).toMatchObject({
        generation: -1,
        birthDate: '1950-04-02',
        deathDate: '2020-01-01',
        deathDatePrecision: 'year',
      });
      expect(byName.Emma).toMatchObject({ generation: 1, hasThumbnail: false });
      expect(byName.Jamie.generation).toBe(0);
      expect(tree.edges).toContainEqual({
        type: 'parent',
        from: mum.personGroupId,
        to: taylor.personGroupId,
        role: 'mother',
      });
      expect(tree.edges).toHaveLength(3);
      // the whole tree in one read of the relationships and one of the people
      expect(mocks.person.getRelationships).toHaveBeenCalledTimes(1);
      expect(mocks.person.getFamilyTreePeople).toHaveBeenCalledTimes(1);
      expect(mocks.person.getOwnPeople).not.toHaveBeenCalled();
    });

    it('starts from the person asked for, and says where the caller is', async () => {
      const auth = AuthFactory.create();
      const [taylor, mum] = family(auth, 'Taylor', 'Margaret');
      mocks.person.getSelfPersonId.mockResolvedValue(taylor.personGroupId);
      mocks.person.getRelationships.mockResolvedValue([parent(mum.personGroupId, taylor.personGroupId, 'mother')]);

      const tree = await sut.getFamilyTree(auth, { rootId: mum.personGroupId, generations: 4 });

      expect(tree.rootId).toBe(mum.personGroupId);
      expect(tree.selfId).toBe(taylor.personGroupId);
      expect(tree.nodes.map((node) => [node.name, node.generation])).toEqual([
        ['Margaret', 0],
        ['Taylor', 1],
      ]);
    });

    it("answers 404 for a root that is not the caller's own", async () => {
      const auth = AuthFactory.create();
      family(auth, 'Taylor');
      await expect(sut.getFamilyTree(auth, { rootId: newUuid(), generations: 4 })).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(mocks.person.getRelationships).not.toHaveBeenCalled();
    });

    it('without a linked person, starts from whoever has the most relationships', async () => {
      const auth = AuthFactory.create();
      const [alex, mum, dad, sam] = family(auth, 'Alex', 'Mum', 'Dad', 'Sam');
      mocks.person.getRelationships.mockResolvedValue([
        parent(mum.personGroupId, alex.personGroupId, 'mother'),
        parent(dad.personGroupId, alex.personGroupId, 'father'),
        relationshipEdge(alex.personGroupId, sam.personGroupId, 'sibling'),
      ]);

      const tree = await sut.getFamilyTree(auth, { generations: 4 });

      expect(tree.rootId).toBe(alex.personGroupId);
      expect(tree.selfId).toBeNull();
      expect(ids(tree).toSorted()).toEqual([alex, mum, dad, sam].map((person) => person.personGroupId).toSorted());
    });

    it('falls back the same way when the linked person has no relationships', async () => {
      const auth = AuthFactory.create();
      const [me, mum, child] = family(auth, 'Me', 'Mum', 'Child');
      mocks.person.getSelfPersonId.mockResolvedValue(me.personGroupId);
      mocks.person.getRelationships.mockResolvedValue([parent(mum.personGroupId, child.personGroupId)]);

      const tree = await sut.getFamilyTree(auth, { generations: 4 });

      expect([mum.personGroupId, child.personGroupId]).toContain(tree.rootId);
      expect(tree.selfId).toBeNull();
      expect(tree.nodes).toHaveLength(2);
    });

    it('leaves hidden people out, with anyone only related through them, unless asked', async () => {
      const auth = AuthFactory.create();
      const [taylor, mum, grandma, emma] = family(auth, 'Taylor', 'Mum', 'Grandma', 'Emma');
      mum.isHidden = true;
      mocks.person.getSelfPersonId.mockResolvedValue(taylor.personGroupId);
      mocks.person.getRelationships.mockResolvedValue([
        parent(grandma.personGroupId, mum.personGroupId),
        parent(mum.personGroupId, taylor.personGroupId, 'mother'),
        parent(taylor.personGroupId, emma.personGroupId),
      ]);

      const tree = await sut.getFamilyTree(auth, { generations: 4 });
      expect(tree.nodes.map((node) => node.name).toSorted()).toEqual(['Emma', 'Taylor']);
      expect(tree.edges).toEqual([
        { type: 'parent', from: taylor.personGroupId, to: emma.personGroupId, role: 'parent' },
      ]);

      const all = await sut.getFamilyTree(auth, { generations: 4, withHidden: true });
      expect(all.nodes).toHaveLength(4);
      expect(all.nodes.find((node) => node.name === 'Mum')).toMatchObject({ isHidden: true, generation: -1 });
    });

    it('shows a hidden person their own tree when it is asked for', async () => {
      const auth = AuthFactory.create();
      const [taylor, mum] = family(auth, 'Taylor', 'Mum');
      mum.isHidden = true;
      mocks.person.getRelationships.mockResolvedValue([parent(mum.personGroupId, taylor.personGroupId, 'mother')]);

      const tree = await sut.getFamilyTree(auth, { rootId: mum.personGroupId, generations: 4 });
      expect(tree.nodes.map((node) => node.name)).toEqual(['Mum', 'Taylor']);
    });

    it('never starts an unasked tree from a hidden person', async () => {
      const auth = AuthFactory.create();
      const [hub, one, two] = family(auth, 'Hub', 'One', 'Two');
      hub.isHidden = true;
      mocks.person.getRelationships.mockResolvedValue([
        parent(hub.personGroupId, one.personGroupId),
        parent(hub.personGroupId, two.personGroupId),
        relationshipEdge(one.personGroupId, two.personGroupId, 'sibling'),
      ]);

      const tree = await sut.getFamilyTree(auth, { generations: 4 });
      expect(tree.rootId).not.toBe(hub.personGroupId);
      expect(tree.nodes.map((node) => node.name).toSorted()).toEqual(['One', 'Two']);
    });

    it('leaves out a relative this session may not see', async () => {
      const auth = AuthFactory.create();
      const [taylor, suppressed] = family(auth, 'Taylor', 'Suppressed');
      mocks.person.getSelfPersonId.mockResolvedValue(taylor.personGroupId);
      mocks.person.getRelationships.mockResolvedValue([parent(suppressed.personGroupId, taylor.personGroupId)]);
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([taylor.personGroupId]));

      const tree = await sut.getFamilyTree(auth, { generations: 4, withHidden: true });
      expect(tree.nodes.map((node) => node.name)).toEqual(['Taylor']);
      expect(tree.edges).toEqual([]);
    });

    it('goes no further than the generations asked for, and says there is more', async () => {
      const auth = AuthFactory.create();
      const [taylor, mum, grandma] = family(auth, 'Taylor', 'Mum', 'Grandma');
      mocks.person.getSelfPersonId.mockResolvedValue(taylor.personGroupId);
      mocks.person.getRelationships.mockResolvedValue([
        parent(grandma.personGroupId, mum.personGroupId),
        parent(mum.personGroupId, taylor.personGroupId),
      ]);

      const tree = await sut.getFamilyTree(auth, { generations: 1 });
      expect(tree.nodes.map((node) => node.name)).toEqual(['Taylor', 'Mum']);
      expect(tree.truncated).toBe(true);
    });
  });

  it('on a merge, does not count what the owner recorded at the same moment as gained', async () => {
    mocks.person.getRelationships.mockResolvedValue([parent(c, a, 'mother')]);
    mocks.person.createRelationships.mockResolvedValue([]);

    await expect(sut.onMerge(newUuid(), a, b)).resolves.toEqual([]);
    expect(mocks.partnerOrigin.markPersonOverridden).not.toHaveBeenCalled();
  });

  it('on a merge, adds the union and stops a copy following', async () => {
    const owner = newUuid();
    mocks.person.getRelationships.mockResolvedValue([parent(c, a, 'mother')]);
    mocks.person.createRelationships.mockResolvedValue([{ ...parent(c, b, 'mother'), id: newUuid() }]);

    await expect(sut.onMerge(owner, a, b)).resolves.toHaveLength(1);

    expect(mocks.person.createRelationships).toHaveBeenCalledWith(owner, [parent(c, b, 'mother')]);
    expect(mocks.partnerOrigin.markPersonOverridden).toHaveBeenCalledWith(owner, [b], ['relationships']);
  });

  describe('partner copies', () => {
    const origin = (
      ownerId: string,
      sourceOwnerId: string,
      personGroupId: string,
      source: string,
      overridden = false,
    ) => ({
      ownerId,
      personGroupId,
      sourceOwnerId,
      sourcePersonGroupId: source,
      rootOwnerId: sourceOwnerId,
      partnerSharedById: sourceOwnerId,
      overriddenFields: overridden ? ['relationships'] : [],
      following: true,
    });

    const setup = (overridden = false) => {
      const partnerPeople = BaseService.create(PartnerPeopleService, sut);
      const [alice, bob] = [newUuid(), newUuid()];
      const [mumCopy, childCopy] = [c, d];
      const copies = [origin(bob, alice, mumCopy, a, overridden), origin(bob, alice, childCopy, b)];
      mocks.partnerOrigin.getPersonFollowers.mockImplementation((owner, group) =>
        Promise.resolve(owner === alice ? copies.filter((copy) => copy.sourcePersonGroupId === group) : []),
      );
      mocks.partnerOrigin.getPersonCopies.mockResolvedValue(copies);
      return { partnerPeople, alice, bob, mumCopy, childCopy };
    };

    it('gives the recipient the relationship between two copied people', async () => {
      const { partnerPeople, alice, bob, mumCopy, childCopy } = setup();
      mocks.person.getRelationships.mockImplementation((owner) =>
        Promise.resolve(owner === alice ? [parent(a, b, 'mother')] : []),
      );

      await partnerPeople.propagateRelationships(alice, a);

      expect(mocks.person.createRelationships).toHaveBeenCalledWith(bob, [parent(mumCopy, childCopy, 'mother')]);
    });

    it('removes it from the recipient when the partner removes it', async () => {
      const { partnerPeople, alice, bob, mumCopy, childCopy } = setup();
      mocks.person.getRelationships.mockImplementation((owner) =>
        Promise.resolve(owner === bob ? [parent(mumCopy, childCopy, 'mother')] : []),
      );

      await partnerPeople.propagateRelationships(alice, a);

      expect(mocks.person.deleteRelationship).toHaveBeenCalledWith(bob, mumCopy, childCopy);
    });

    it('leaves a copy alone once the recipient has edited its relationships', async () => {
      const { partnerPeople, alice } = setup(true);
      mocks.person.getRelationships.mockImplementation((owner) =>
        Promise.resolve(owner === alice ? [parent(a, b, 'mother')] : []),
      );

      await partnerPeople.propagateRelationships(alice, a);

      expect(mocks.person.createRelationships).not.toHaveBeenCalled();
      expect(mocks.person.deleteRelationship).not.toHaveBeenCalled();
    });
  });
});
