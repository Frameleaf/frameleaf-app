import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type {
  GedcomImportApplyDto,
  GedcomImportApplyResponseDto,
  GedcomImportPreviewResponseDto,
} from 'src/dtos/gedcom.dto.js';
import { Permission } from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { asDateString, asDateTimeString } from 'src/utils/date.js';
import {
  type GedcomParsedFile,
  GedcomParseError,
  exportGedcom as buildGedcomDocument,
  parseGedcom,
  proposeGedcomMatches,
} from 'src/utils/gedcom.js';
import { type PersonRelationshipEdge, refuseRelationship } from 'src/utils/person-relationship.js';

const PENDING_IMPORT_TTL_MS = 30 * 60 * 1000;
const MAX_PENDING_IMPORTS = 200;

type PendingGedcomImport = {
  ownerId: string;
  fileName: string;
  parsed: GedcomParsedFile;
  createdAt: number;
};

/**
 * FL-985: export an owner's family tree (people + tree people + relationships) as GEDCOM 5.5.1 UTF-8,
 * and import a GEDCOM file through a two-step preview-and-apply review flow.
 */
@Injectable()
export class GedcomService extends BaseService {
  private readonly pendingImports = new Map<string, PendingGedcomImport>();

  async exportGedcom(auth: AuthDto): Promise<{ content: string; fileName: string }> {
    const ownerId = auth.user.id;
    const [libraryPeople, treePeople, rawEdges] = await Promise.all([
      this.personRepository.getAllPeopleForGedcom(ownerId),
      this.personRepository.getTreePeople(ownerId),
      this.personRepository.getAllFamilyRelationships(ownerId),
    ]);

    const libraryIds = libraryPeople.map((person) => person.personGroupId);
    const allowed =
      libraryIds.length > 0
        ? await this.checkAccess({ auth, permission: Permission.PersonRead, ids: libraryIds })
        : new Set<string>();

    const visibleLibrary = libraryPeople.filter((person) => allowed.has(person.personGroupId));
    const visibleIds = new Set<string>([
      ...visibleLibrary.map((person) => person.personGroupId),
      ...treePeople.map((person) => person.id),
    ]);

    const people = [
      ...visibleLibrary.map((person) => ({
        id: person.personGroupId,
        name: person.name,
        birthDate: asDateString(person.birthDate),
        birthDatePrecision: person.birthDatePrecision,
        deathDate: asDateString(person.deathDate),
        deathDatePrecision: person.deathDatePrecision,
        thumbnailPath: person.thumbnailPath || null,
        gedcomId: null,
      })),
      ...treePeople.map((person) => ({
        id: person.id,
        name: person.name,
        birthDate: asDateString(person.birthDate),
        birthDatePrecision: person.birthDatePrecision,
        deathDate: asDateString(person.deathDate),
        deathDatePrecision: person.deathDatePrecision,
        thumbnailPath: null,
        gedcomId: person.gedcomId,
      })),
    ];

    const edges = rawEdges.flatMap((row) => {
      const fromId = row.personGroupId ?? row.treePersonId;
      const toId = row.relatedPersonGroupId ?? row.relatedTreePersonId;
      if (!fromId || !toId || !visibleIds.has(fromId) || !visibleIds.has(toId)) {
        return [];
      }
      return [{ fromId, toId, kind: row.kind, parentRole: row.parentRole }];
    });

    const content = buildGedcomDocument({
      submitterName: auth.user.name || 'Frameleaf',
      people,
      edges,
    });
    return { content, fileName: 'family-tree.ged' };
  }

  async previewImport(
    auth: AuthDto,
    file: { originalname?: string; buffer?: Buffer } | undefined,
  ): Promise<GedcomImportPreviewResponseDto> {
    if (!file?.buffer || file.buffer.length === 0) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        message: 'Line 1: Uploaded GEDCOM file is empty',
        line: 1,
      });
    }

    const content = file.buffer.toString('utf8');
    let parsed: GedcomParsedFile;
    try {
      parsed = parseGedcom(content);
    } catch (error) {
      if (error instanceof GedcomParseError) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          message: error.message,
          line: error.line,
        });
      }
      throw error;
    }

    const ownerId = auth.user.id;
    const [libraryPeople, treePeople] = await Promise.all([
      this.personRepository.getAllPeopleForGedcom(ownerId),
      this.personRepository.getTreePeople(ownerId),
    ]);

    const libraryIds = libraryPeople.map((person) => person.personGroupId);
    const allowed =
      libraryIds.length > 0
        ? await this.checkAccess({ auth, permission: Permission.PersonRead, ids: libraryIds })
        : new Set<string>();
    const visibleLibrary = libraryPeople.filter((person) => allowed.has(person.personGroupId));
    const libraryById = new Map(visibleLibrary.map((person) => [person.personGroupId, person]));

    const proposals = proposeGedcomMatches(
      parsed.individuals,
      visibleLibrary.map((person) => ({
        personGroupId: person.personGroupId,
        name: person.name,
        birthDate: asDateString(person.birthDate),
        thumbnailPath: person.thumbnailPath,
        updatedAt: asDateTimeString(person.updatedAt),
      })),
      treePeople.map((tp) => ({
        id: tp.id,
        gedcomId: tp.gedcomId,
        name: tp.name,
      })),
    );

    const proposalByGedcomId = new Map(proposals.map((p) => [p.gedcomId, p]));
    const importId = randomUUID();
    const fileName = (file.originalname ?? 'family-tree.ged').trim() || 'family-tree.ged';

    this.pruneExpiredImports();
    this.pendingImports.set(importId, {
      ownerId,
      fileName,
      parsed,
      createdAt: Date.now(),
    });

    return {
      importId,
      fileName,
      peopleCount: parsed.individuals.length,
      relationshipCount: parsed.relationships.length,
      individuals: parsed.individuals.map((indi) => {
        const proposal = proposalByGedcomId.get(indi.gedcomId);
        const suggested = proposal?.suggestedPersonId ? libraryById.get(proposal.suggestedPersonId) : undefined;
        return {
          gedcomId: indi.gedcomId,
          name: indi.name,
          birthDate: indi.birthDate,
          birthDatePrecision: indi.birthDatePrecision,
          deathDate: indi.deathDate,
          deathDatePrecision: indi.deathDatePrecision,
          suggestedPersonId: suggested?.personGroupId ?? null,
          suggestedPersonName: suggested?.name ?? null,
          suggestedPersonUpdatedAt: suggested ? asDateTimeString(suggested.updatedAt) : null,
          suggestedPersonHasThumbnail: Boolean(suggested?.thumbnailPath),
          matchConfidence: proposal?.matchConfidence ?? 'none',
          existingTreePersonId: proposal?.existingTreePersonId ?? null,
        };
      }),
    };
  }

  async applyImport(
    auth: AuthDto,
    importId: string,
    dto: GedcomImportApplyDto,
  ): Promise<GedcomImportApplyResponseDto> {
    this.pruneExpiredImports();
    const session = this.pendingImports.get(importId);
    if (!session || session.ownerId !== auth.user.id) {
      throw new NotFoundException('GEDCOM import session not found or expired');
    }

    const ownerId = auth.user.id;
    const indiById = new Map(session.parsed.individuals.map((indi) => [indi.gedcomId, indi]));
    const decisionByGedcomId = new Map(dto.decisions.map((decision) => [decision.gedcomId, decision]));

    // Validate all matched library person IDs belong to the caller
    const matchedPersonIds = [
      ...new Set(
        dto.decisions
          .filter((d) => d.action === 'match' && d.personId)
          .map((d) => d.personId!),
      ),
    ];
    if (matchedPersonIds.length > 0) {
      const [allowed, ownPeople] = await Promise.all([
        this.checkAccess({ auth, permission: Permission.PersonUpdate, ids: matchedPersonIds }),
        this.personRepository.getOwnPeople(ownerId, matchedPersonIds),
      ]);
      const ownSet = new Set(ownPeople.map((person) => person.personGroupId));
      for (const personId of matchedPersonIds) {
        if (!allowed.has(personId) || !ownSet.has(personId)) {
          throw new BadRequestException(`Person ${personId} does not belong to your library`);
        }
      }
    }

    type ResolvedTarget = { kind: 'person' | 'tree_person'; id: string };
    const resolved = new Map<string, ResolvedTarget>();
    let matchedCount = 0;
    let createdTreePeopleCount = 0;
    let reusedTreePeopleCount = 0;
    let skippedCount = 0;

    for (const indi of session.parsed.individuals) {
      const decision = decisionByGedcomId.get(indi.gedcomId);
      if (!decision || decision.action === 'skip') {
        skippedCount++;
        continue;
      }
      if (decision.action === 'match') {
        if (!decision.personId) {
          throw new BadRequestException(`Decision for ${indi.gedcomId} requires a personId`);
        }
        resolved.set(indi.gedcomId, { kind: 'person', id: decision.personId });
        matchedCount++;
      } else if (decision.action === 'create') {
        const result = await this.personRepository.upsertTreePerson(ownerId, {
          name: indi.name,
          birthDate: indi.birthDate,
          birthDatePrecision: indi.birthDatePrecision,
          deathDate: indi.deathDate,
          deathDatePrecision: indi.deathDatePrecision,
          gedcomId: indi.gedcomId,
        });
        resolved.set(indi.gedcomId, { kind: 'tree_person', id: result.id });
        if (result.created) {
          createdTreePeopleCount++;
        } else {
          reusedTreePeopleCount++;
        }
      }
    }

    // Load existing edges so we only insert valid, non-duplicate, non-cyclic relationships
    const existingRaw = await this.personRepository.getAllFamilyRelationships(ownerId);
    const knownEdges: PersonRelationshipEdge[] = existingRaw.flatMap((row) => {
      const fromId = row.personGroupId ?? row.treePersonId;
      const toId = row.relatedPersonGroupId ?? row.relatedTreePersonId;
      if (!fromId || !toId) {
        return [];
      }
      return [{ personGroupId: fromId, relatedPersonGroupId: toId, kind: row.kind, parentRole: row.parentRole }];
    });

    const toInsert: Array<{
      personGroupId: string | null;
      treePersonId: string | null;
      relatedPersonGroupId: string | null;
      relatedTreePersonId: string | null;
      kind: string;
      parentRole: string | null;
    }> = [];

    for (const rel of session.parsed.relationships) {
      if (!indiById.has(rel.fromGedcomId) || !indiById.has(rel.toGedcomId)) {
        continue;
      }
      const leftTarget = resolved.get(rel.fromGedcomId);
      const rightTarget = resolved.get(rel.toGedcomId);
      if (!leftTarget || !rightTarget) {
        continue;
      }
      if (leftTarget.id === rightTarget.id) {
        continue;
      }

      // Normalize order for symmetric edges (`partner`, `sibling`) to match `person_relationship_order_chk`
      let first = leftTarget;
      let second = rightTarget;
      if (rel.kind !== 'parent' && first.id > second.id) {
        first = rightTarget;
        second = leftTarget;
      }

      const candidateEdge: PersonRelationshipEdge = {
        personGroupId: first.id,
        relatedPersonGroupId: second.id,
        kind: rel.kind,
        parentRole: rel.kind === 'parent' ? (rel.parentRole ?? 'parent') : null,
      };
      if (refuseRelationship(knownEdges, candidateEdge)) {
        continue;
      }
      knownEdges.push(candidateEdge);
      toInsert.push({
        personGroupId: first.kind === 'person' ? first.id : null,
        treePersonId: first.kind === 'tree_person' ? first.id : null,
        relatedPersonGroupId: second.kind === 'person' ? second.id : null,
        relatedTreePersonId: second.kind === 'tree_person' ? second.id : null,
        kind: candidateEdge.kind,
        parentRole: candidateEdge.parentRole,
      });
    }

    const relationshipsAddedCount = await this.personRepository.createFamilyRelationships(ownerId, toInsert);
    this.pendingImports.delete(importId);

    return {
      matchedCount,
      createdTreePeopleCount,
      reusedTreePeopleCount,
      relationshipsAddedCount,
      skippedCount,
    };
  }

  private pruneExpiredImports() {
    const cutoff = Date.now() - PENDING_IMPORT_TTL_MS;
    for (const [id, session] of this.pendingImports) {
      if (session.createdAt < cutoff) {
        this.pendingImports.delete(id);
      }
    }
    while (this.pendingImports.size >= MAX_PENDING_IMPORTS) {
      const oldestKey = this.pendingImports.keys().next().value;
      if (!oldestKey) {
        break;
      }
      this.pendingImports.delete(oldestKey);
    }
  }
}
