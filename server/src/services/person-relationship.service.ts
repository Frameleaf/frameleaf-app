import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import {
  FamilyTreeNodeDto,
  FamilyTreeResponseDto,
  FamilyTreeSearchDto,
  PersonRelationshipCreateDto,
  PersonRelationshipsResponseDto,
  PersonRelativeDto,
  mapPersonRelative,
} from 'src/dtos/person.dto.js';
import { Permission } from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { PartnerPeopleService } from 'src/services/partner-people.service.js';
import { requireEntityAccess } from 'src/utils/access.js';
import { asDateString, asDateTimeString } from 'src/utils/date.js';
import { mostRelatedPeople, walkFamilyTree } from 'src/utils/family-tree.js';
import {
  type PersonRelationshipEdge,
  type PersonRelationshipRefusal,
  type StoredRelationship,
  groupRelationships,
  mergedRelationships,
  refuseRelationship,
  relationshipBetween,
  relationshipEdge,
} from 'src/utils/person-relationship.js';

type Named = { personGroupId: string; name: string };

const nameOf = (person: Named | undefined) => person?.name.trim() || 'This person';

/**
 * Why a relationship is refused, in the words the Family section shows (FL-816 mock). `parent` and `child` are
 * the two ends of a parent relationship; for the others they are simply the two people.
 */
const refusalMessage = (
  reason: PersonRelationshipRefusal,
  edges: PersonRelationshipEdge[],
  edge: PersonRelationshipEdge,
  people: Map<string, Named>,
): string => {
  const person = nameOf(people.get(edge.personGroupId));
  const related = nameOf(people.get(edge.relatedPersonGroupId));
  switch (reason) {
    case 'same-person': {
      return `${person} can't be related to themselves.`;
    }
    case 'duplicate': {
      return edge.kind === 'parent'
        ? `${person} is already ${related}'s parent.`
        : `${related} is already ${person}'s ${edge.kind}.`;
    }
    case 'inverse-parent': {
      return `${related} is already ${person}'s parent, so ${related} can't also be ${person}'s child. Remove that relationship first if it is wrong.`;
    }
    case 'other-relationship': {
      const existing = relationshipBetween(edges, edge.personGroupId, edge.relatedPersonGroupId);
      if (existing?.kind === 'parent') {
        const parent = nameOf(people.get(existing.personGroupId));
        const child = nameOf(people.get(existing.relatedPersonGroupId));
        return `${parent} is already ${child}'s parent, so they can't also be ${edge.kind}s. Remove that relationship first if it is wrong.`;
      }
      return `${related} is already ${person}'s ${existing?.kind ?? 'relative'}. Remove that relationship first if it is wrong.`;
    }
    case 'cycle': {
      return `${person} is descended from ${related}, so ${person} can't also be ${related}'s parent.`;
    }
    case 'mother-exists': {
      return `${related} already has a mother. Remove that relationship first if it is wrong.`;
    }
    case 'father-exists': {
      return `${related} already has a father. Remove that relationship first if it is wrong.`;
    }
    case 'two-parents': {
      return `${related} already has two parents. Remove one first.`;
    }
  }
};

/**
 * FL-842: how an owner's people are related (parents, children, partners, siblings). Everything here is the
 * caller's own: a relationship joins two of the caller's people, only they can read or change it, and a partner
 * receives a copy only between people copied to them (`PartnerPeopleService`).
 */
@Injectable()
export class PersonRelationshipService extends BaseService {
  async get(auth: AuthDto, personGroupId: string): Promise<PersonRelationshipsResponseDto> {
    await this.requirePerson(auth, Permission.PersonRead, personGroupId);
    return this.forPerson(auth, personGroupId);
  }

  /**
   * Records "`relatedPersonId` is this person's <relation>". Refused, with nothing changed, when it would relate a
   * person to themselves, repeat or contradict what is recorded for the pair, make someone their own ancestor, or
   * give a person a second mother, a second father or a third parent.
   */
  async create(
    auth: AuthDto,
    personGroupId: string,
    dto: PersonRelationshipCreateDto,
  ): Promise<PersonRelationshipsResponseDto> {
    await this.requirePerson(auth, Permission.PersonUpdate, personGroupId);
    const ownerId = auth.user.id;
    const edge = relationshipEdge(personGroupId, dto.relatedPersonId, dto.relation);
    if (personGroupId !== dto.relatedPersonId) {
      await this.requireOwnRelative(auth, dto.relatedPersonId);
    }
    const [edges, people] = await Promise.all([
      this.personRepository.getRelationships(ownerId),
      this.personRepository.getOwnPeople(ownerId, [personGroupId, dto.relatedPersonId]),
    ]);
    const reason = refuseRelationship(edges, edge);
    if (reason) {
      const named = new Map(people.map((person) => [person.personGroupId, person]));
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        message: refusalMessage(reason, edges, edge, named),
        reason,
      });
    }
    await this.personRepository.createRelationships(ownerId, [edge]);
    await this.afterEdit(ownerId, personGroupId, dto.relatedPersonId);
    return this.forPerson(auth, personGroupId);
  }

  /** Removes whatever relationship is recorded between the two people. Their photos are not touched. */
  async remove(auth: AuthDto, personGroupId: string, relatedPersonId: string): Promise<void> {
    await this.requirePerson(auth, Permission.PersonUpdate, personGroupId);
    if (personGroupId === relatedPersonId) {
      throw new BadRequestException("A person can't be related to themselves");
    }
    await this.requireOwnRelative(auth, relatedPersonId);
    if (!(await this.personRepository.deleteRelationship(auth.user.id, personGroupId, relatedPersonId))) {
      throw new NotFoundException('Relationship not found');
    }
    await this.afterEdit(auth.user.id, personGroupId, relatedPersonId);
  }

  /**
   * A merge keeps the union of both people's relationships: the person who stays gains the merged-away person's,
   * before that person (and their rows) is deleted. Runs inside the merge's write. Returns what the person who
   * stays gained; as a partner's copy they then stop following, or the next update would take these away.
   */
  async onMerge(ownerId: string, fromPersonGroupId: string, toPersonGroupId: string): Promise<StoredRelationship[]> {
    const edges = await this.personRepository.getRelationships(ownerId);
    const gained = await this.personRepository.createRelationships(
      ownerId,
      mergedRelationships(edges, fromPersonGroupId, toPersonGroupId),
    );
    if (gained.length > 0) {
      await BaseService.create(PartnerPeopleService, this).noteRelationshipEdit(ownerId, [toPersonGroupId]);
    }
    return gained;
  }

  /** After a merge has committed: the copies of the person who stays follow what they gained. */
  async afterMerge(ownerId: string, personGroupId: string): Promise<void> {
    await BaseService.create(PartnerPeopleService, this).propagateRelationships(ownerId, personGroupId);
  }

  /**
   * A person's family as the caller may see it. The person is the caller's own (checked by the caller of this);
   * a relative the session may not see (suppressed while it is not unlocked) is left out like any other read.
   */
  async forPerson(auth: AuthDto, personGroupId: string): Promise<PersonRelationshipsResponseDto> {
    const ownerId = auth.user.id;
    const groups = groupRelationships(await this.personRepository.getRelationships(ownerId), personGroupId);
    const ids = [
      ...groups.parents.map((parent) => parent.personId),
      ...groups.children.map((child) => child.personId),
      ...groups.partners,
      ...groups.siblings,
    ];
    const relatives = new Map<string, PersonRelativeDto>();
    if (ids.length > 0) {
      const allowed = await this.checkAccess({ auth, permission: Permission.PersonRead, ids });
      for (const person of await this.personRepository.getOwnPeople(ownerId, ids)) {
        if (allowed.has(person.personGroupId)) {
          relatives.set(person.personGroupId, mapPersonRelative(person));
        }
      }
    }
    const withRole = (entries: Array<{ personId: string; parentRole: string }>) =>
      entries.flatMap(({ personId, parentRole }) => {
        const person = relatives.get(personId);
        return person ? [{ person, parentRole }] : [];
      });
    const listed = (personIds: string[]) =>
      personIds.flatMap((personId) => {
        const person = relatives.get(personId);
        return person ? [person] : [];
      });
    return {
      parents: withRole(groups.parents),
      children: withRole(groups.children),
      partners: listed(groups.partners),
      siblings: listed(groups.siblings),
      inferredSiblingIds: groups.inferredSiblingIds.filter((id) => relatives.has(id)),
    };
  }

  /**
   * FL-981: the family tree around one of the caller's own people: who is in it, in which generation, and the
   * relationships between them. It starts from the person asked for, or else the person linked to the caller's own
   * account, or else whoever has the most relationships; with no relationships at all there is no tree.
   *
   * The whole tree costs the same few reads however many people it holds: the owner's relationships once, then the
   * people on it once. Hidden people are left out unless asked for, and so is anyone this session may not see
   * (suppressed while it is not unlocked); whoever is only related through them goes with them. The person the tree
   * was asked to start from is always shown.
   */
  async getFamilyTree(auth: AuthDto, dto: FamilyTreeSearchDto): Promise<FamilyTreeResponseDto> {
    const ownerId = auth.user.id;
    if (dto.rootId) {
      await this.requirePerson(auth, Permission.PersonRead, dto.rootId);
    }
    const [familyEdges, selfPersonId] = await Promise.all([
      this.personRepository.getAllFamilyRelationships(ownerId),
      this.personRepository.getSelfPersonId(ownerId),
    ]);
    const rawEdges =
      familyEdges ??
      ((await this.personRepository.getRelationships(ownerId)) ?? []).map((edge) => ({
        personGroupId: edge.personGroupId,
        treePersonId: null,
        relatedPersonGroupId: edge.relatedPersonGroupId,
        relatedTreePersonId: null,
        kind: edge.kind,
        parentRole: edge.parentRole,
      }));
    const treeNodeIds = new Set<string>();
    const edges: PersonRelationshipEdge[] = [];
    for (const row of rawEdges) {
      const fromId = row.personGroupId ?? row.treePersonId;
      const toId = row.relatedPersonGroupId ?? row.relatedTreePersonId;
      if (!fromId || !toId) {
        continue;
      }
      if (row.treePersonId) {
        treeNodeIds.add(row.treePersonId);
      }
      if (row.relatedTreePersonId) {
        treeNodeIds.add(row.relatedTreePersonId);
      }
      edges.push({
        personGroupId: fromId,
        relatedPersonGroupId: toId,
        kind: row.kind,
        parentRole: row.parentRole,
      });
    }
    const empty = { rootId: null, selfId: null, nodes: [], edges: [], truncated: false };
    const shown = async (ids: string[]) => {
      const libraryIds = ids.filter((id) => !treeNodeIds.has(id));
      const treeIds = ids.filter((id) => treeNodeIds.has(id));
      const [allowed, libraryRows, treeRows] = await Promise.all([
        libraryIds.length > 0
          ? this.checkAccess({ auth, permission: Permission.PersonRead, ids: libraryIds })
          : Promise.resolve(new Set<string>()),
        libraryIds.length > 0 ? this.personRepository.getFamilyTreePeople(ownerId, libraryIds) : Promise.resolve([]),
        treeIds.length > 0 ? this.personRepository.getTreePeople(ownerId, treeIds) : Promise.resolve([]),
      ]);
      const result: Array<{
        id: string;
        personId: string | null;
        name: string;
        birthDate: Date | string | null;
        birthDatePrecision: string | null;
        deathDate: Date | string | null;
        deathDatePrecision: string | null;
        hasThumbnail: boolean;
        isHidden: boolean;
        updatedAt?: Date | string;
      }> = [];
      for (const row of libraryRows) {
        if (allowed.has(row.personGroupId)) {
          result.push({
            id: row.personGroupId,
            personId: row.personGroupId,
            name: row.name,
            birthDate: row.birthDate,
            birthDatePrecision: row.birthDatePrecision,
            deathDate: row.deathDate,
            deathDatePrecision: row.deathDatePrecision,
            hasThumbnail: !!row.thumbnailPath,
            isHidden: row.isHidden,
            updatedAt: row.updatedAt,
          });
        }
      }
      for (const row of treeRows) {
        result.push({
          id: row.id,
          personId: null,
          name: row.name,
          birthDate: row.birthDate,
          birthDatePrecision: row.birthDatePrecision,
          deathDate: row.deathDate,
          deathDatePrecision: row.deathDatePrecision,
          hasThumbnail: false,
          isHidden: false,
          updatedAt: row.updatedAt,
        });
      }
      return result;
    };

    let rootId = dto.rootId;
    if (!rootId && selfPersonId && edges.some((edge) => this.joinsPerson(edge, selfPersonId))) {
      rootId = selfPersonId;
    }
    if (!rootId && edges.length > 0) {
      // the best-connected people, most first; the first one that would be shown starts the tree
      const candidates = mostRelatedPeople(edges, 25);
      const visible = new Set(
        (await shown(candidates)).filter((row) => dto.withHidden || !row.isHidden).map((row) => row.id),
      );
      rootId = candidates.find((id) => visible.has(id));
    }
    if (!rootId) {
      return empty;
    }

    const start = rootId;
    const options = { generations: dto.generations };
    const reachable = walkFamilyTree(edges, start, options);
    const people = new Map((await shown(reachable.generations.keys().toArray())).map((row) => [row.id, row]));
    if (!people.has(start)) {
      return empty;
    }
    const included = (id: string) => {
      const person = people.get(id);
      return !!person && (id === start || dto.withHidden || !person.isHidden);
    };
    const tree = walkFamilyTree(edges, start, { ...options, include: included });

    const nodes: FamilyTreeNodeDto[] = [];
    for (const [id, generation] of tree.generations) {
      const person = people.get(id);
      if (!person) {
        continue;
      }
      nodes.push({
        id,
        name: person.name,
        generation,
        personId: person.personId,
        birthDate: asDateString(person.birthDate),
        birthDatePrecision: person.birthDatePrecision,
        deathDate: asDateString(person.deathDate),
        deathDatePrecision: person.deathDatePrecision,
        hasThumbnail: person.hasThumbnail,
        isHidden: person.isHidden,
        updatedAt: person.updatedAt ? asDateTimeString(person.updatedAt) : undefined,
      });
    }
    return {
      rootId: start,
      selfId: selfPersonId && tree.generations.has(selfPersonId) ? selfPersonId : null,
      nodes,
      edges: tree.edges,
      truncated: reachable.truncated || tree.truncated,
    };
  }

  private joinsPerson(edge: PersonRelationshipEdge, personGroupId: string) {
    return edge.personGroupId === personGroupId || edge.relatedPersonGroupId === personGroupId;
  }

  /**
   * The access check for the person a route names (as `PersonService.requirePerson`): a missing person, someone
   * else's and one the session suppresses all answer the same 404.
   */
  private requirePerson(auth: AuthDto, permission: Permission, personGroupId: string) {
    return requireEntityAccess(this.accessRepository, { auth, permission, ids: [personGroupId] }, 'Person');
  }

  /** The other person must be the caller's own too, and one this session may see. */
  private async requireOwnRelative(auth: AuthDto, personGroupId: string) {
    const allowed = await this.checkAccess({ auth, permission: Permission.PersonUpdate, ids: [personGroupId] });
    const person = allowed.has(personGroupId)
      ? await this.personRepository.getByGroupId({ ownerId: auth.user.id, personGroupId })
      : undefined;
    if (!person) {
      throw new BadRequestException('Both people must be your own people');
    }
  }

  /**
   * FL-326 for relationships: an edit of a partner's person copy stops that copy's relationships following the
   * partner, and the people's own copies follow the change.
   */
  private async afterEdit(ownerId: string, personGroupId: string, relatedPersonGroupId: string) {
    const partnerPeople = BaseService.create(PartnerPeopleService, this);
    await partnerPeople.noteRelationshipEdit(ownerId, [personGroupId, relatedPersonGroupId]);
    await partnerPeople.propagateRelationships(ownerId, personGroupId);
  }
}
