import { ConflictException, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { PersonCopyUndo, PersonOriginRow } from 'src/repositories/partner-origin.repository.js';
import type { FaceCorrection, PartnerPersonLink } from 'src/repositories/person.repository.js';
import { JobName } from 'src/enum.js';
import { afterJobCommit } from 'src/queue/context.js';
import { BaseService } from 'src/services/base.service.js';
import { asDateString } from 'src/utils/date.js';
import {
  mapRelationship,
  refuseRelationship,
  relationshipBetween,
  sameRelationship,
} from 'src/utils/person-relationship.js';

export type PartnerFaceCopyInput = {
  /** The asset the copy was made from (the partner's own, or their copy: A to B to C). */
  sourceAssetId: string;
  /** The recipient's new copy. */
  targetAssetId: string;
  targetOwnerId: string;
  /** The partner whose sharing produced the copy, or null for shared-space sync. */
  partnerSharedById: string | null;
  /** The shared space whose sync produced the copy, when not from partner sharing. */
  sharedSpaceId?: string | null;
  /** Owner of `sourceAssetId`; defaults to `partnerSharedById` for partner copies. */
  sourceOwnerId?: string;
  /** Prepared before propagation takes its database transaction. */
  maxDistance?: number;
};

/** What a person edit touched, as `PersonUpdateDto` carries it. */
export type PersonEdit = {
  name?: string;
  birthDate?: string | null;
  deathDate?: string | null;
  isHidden?: boolean;
  isFavorite?: boolean;
  color?: string | null;
  featureFaceAssetId?: string;
};

/**
 * Fields of a person copy that follow the partner's person until the recipient changes them. The cover
 * (featured face), favorite and color are always the recipient's own: their copy has other faces, and
 * favorites never follow (spec §4.2 default for assets, kept for people). The date of passing follows like
 * the birth date (FL-864); the owner's notes never leave their own person (FL-941). How sure each date is
 * (FL-1814) goes with its date.
 */
const FOLLOWED_PERSON_FIELDS = ['name', 'birthDate', 'deathDate', 'hidden'] as const;

/**
 * FL-842: the mark (in `person_origin.overriddenFields`) that the owner of a person copy changed one of that
 * person's relationships. From then on the copy's relationships are the recipient's own.
 */
export const RELATIONSHIPS_FIELD = 'relationships';

const followsRelationships = (origin: PersonOriginRow) =>
  origin.following && !origin.overriddenFields.includes(RELATIONSHIPS_FIELD);

const conflict = (reason: 'already-undone' | 'person-gone', message: string) =>
  new ConflictException({ statusCode: 409, error: 'Conflict', message, reason });

/**
 * Universal people for partner sharing (FL-326, spec §4.5).
 *
 * A partner copy brings the source's faces along with no ML re-run (the exact boxes and the
 * recognition embedding). Each of the partner's people is mapped once per recipient:
 *
 * 1. the mapping already made (`partner_person_link`, or a person copy's `person_origin`);
 * 2. the same person group, when both accounts share a recognition group and the recipient already has
 *    that person;
 * 3. one of the recipient's own people whose faces match above the recognition threshold
 *    (`machineLearning.facialRecognition.maxDistance`, as recognition itself uses): an auto-merge,
 *    recorded as a `partner-merge` entry in the recipient's correction history, which undoes it;
 * 4. otherwise a new person of the recipient's, copied from the partner's (name, birth date, hidden),
 *    with a `person_origin` so it follows the partner's later edits until the recipient changes them.
 */
@Injectable()
export class PartnerPeopleService extends BaseService {
  /** Copies the faces of `sourceAssetId` onto the recipient's copy. Returns how many were added. */
  async copyFaces(input: PartnerFaceCopyInput): Promise<number> {
    const faces = await this.personRepository.getFacesForPartnerCopy(input.sourceAssetId);
    if (faces.length === 0) {
      return 0;
    }

    const maxDistance =
      input.maxDistance ??
      (faces.some((face) => face.personGroupId && face.hasEmbedding)
        ? (await this.getConfig({ withCache: true })).machineLearning.facialRecognition.maxDistance
        : undefined);
    const mapped = new Map<string, string>();
    const count = await this.personRepository.withMergeWrite(async () => {
      // a copy comes from the sharing partner's library, or the asset's owner in a shared space
      const sourceOwnerId = input.sourceOwnerId ?? input.partnerSharedById;
      if (!sourceOwnerId) {
        return 0;
      }
      const copies: Array<{ sourceFaceId: string; faceId: string; personGroupId: string | null }> = [];
      for (const face of faces) {
        let personGroupId: string | null = null;
        if (face.personGroupId) {
          personGroupId =
            mapped.get(face.personGroupId) ??
            (await this.resolvePerson({
              ...input,
              maxDistance,
              sourceOwnerId,
              sourcePersonGroupId: face.personGroupId,
              sampleFaceId: face.hasEmbedding ? face.id : undefined,
            }));
          mapped.set(face.personGroupId, personGroupId);
        }
        copies.push({ sourceFaceId: face.id, faceId: randomUUID(), personGroupId });
      }

      return this.personRepository.copyFacesToAsset(input.targetAssetId, copies);
    }, input.targetOwnerId);
    await this.queueMissingThumbnails(input.targetOwnerId, [...new Set(mapped.values())]);
    return count;
  }

  /**
   * Undoes a `partner-merge` correction: the faces it put on the recipient's person move to a new person
   * of the partner's person, which then follows the partner's edits like any other person copy.
   */
  async undoPartnerMerge(auth: AuthDto, entry: FaceCorrection): Promise<void> {
    if (entry.undoneAt) {
      throw conflict('already-undone', 'This change was already undone');
    }
    const personGroupId = await this.personRepository.withMergeWrite(async () => {
      const link = await this.personRepository.getPartnerPersonLinkByCorrection(auth.user.id, entry.id);
      if (!link) {
        if ((await this.personRepository.getFaceCorrection(auth.user.id, entry.id))?.undoneAt) {
          throw conflict('already-undone', 'This change was already undone');
        }
        throw conflict('person-gone', 'The partner person this merge came from is no longer linked');
      }

      const faceIds = await this.personRepository.getPartnerMergedFaceIds(
        auth.user.id,
        link.sourcePersonGroupId,
        link.personGroupId,
      );
      const sourceOwnerId = link.sourceOwnerId ?? link.partnerSharedById;
      if (!sourceOwnerId) {
        throw conflict('person-gone', 'The partner person this merge came from is no longer linked');
      }
      return this.createPersonCopy(
        {
          targetOwnerId: auth.user.id,
          partnerSharedById: link.partnerSharedById,
          sharedSpaceId: link.sharedSpaceId ?? null,
          sourceOwnerId,
          sourcePersonGroupId: link.sourcePersonGroupId,
          fallbackName: entry.fromPersonName ?? '',
        },
        { correctionId: entry.id, personGroupId: link.personGroupId, faceIds },
      );
    }, auth.user.id);
    await this.queueMissingThumbnails(auth.user.id, [personGroupId]);
  }

  /**
   * Pushes a person's name, birth date and hidden state into every copy that still follows it, skipping the
   * fields each copy's owner changed, then onward to the copies of those copies (A to B to C).
   */
  async propagatePerson(sourceOwnerId: string, sourcePersonGroupId: string): Promise<void> {
    const seen = new Set<string>([`${sourceOwnerId}/${sourcePersonGroupId}`]);
    const queue: Array<{ ownerId: string; personGroupId: string }> = [
      { ownerId: sourceOwnerId, personGroupId: sourcePersonGroupId },
    ];
    while (queue.length > 0) {
      const current = queue.shift()!;
      const followers = await this.partnerOriginRepository.getPersonFollowers(current.ownerId, current.personGroupId);
      for (const follower of followers) {
        const key = `${follower.ownerId}/${follower.personGroupId}`;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        let changed = false;
        const applied = await this.partnerOriginRepository.withPersonOrigin(
          follower.ownerId,
          follower.personGroupId,
          async (origin) => {
            if (
              !origin?.following ||
              origin.sourceOwnerId !== current.ownerId ||
              origin.sourcePersonGroupId !== current.personGroupId
            ) {
              return false;
            }
            const source = await this.personRepository.getByGroupId(current);
            if (!source) return false;
            const overridden = new Set(origin.overriddenFields);
            // FL-864: the date of passing follows like the birth date; notes are never read here (FL-941).
            // FL-1814: how sure each date is follows with that date
            const followBirth = !overridden.has('birthDate');
            const followDeath = !overridden.has('deathDate');
            if (followBirth || followDeath) {
              const [sourceProfile, followerProfile] = await Promise.all([
                this.personRepository.getProfile(current),
                this.personRepository.getProfile(follower),
              ]);
              const deathDate = asDateString(sourceProfile?.deathDate ?? null);
              const patch = {
                ...(followDeath && deathDate !== asDateString(followerProfile?.deathDate ?? null) && { deathDate }),
                ...(followDeath &&
                  (sourceProfile?.deathDatePrecision ?? null) !== (followerProfile?.deathDatePrecision ?? null) && {
                    deathDatePrecision: sourceProfile?.deathDatePrecision ?? null,
                  }),
                ...(followBirth &&
                  (sourceProfile?.birthDatePrecision ?? null) !== (followerProfile?.birthDatePrecision ?? null) && {
                    birthDatePrecision: sourceProfile?.birthDatePrecision ?? null,
                  }),
              };
              if (Object.keys(patch).length > 0) {
                await this.personRepository.upsertProfile(follower, patch);
                changed = true;
              }
            }
            const values = {
              ...(!overridden.has('name') && { name: source.name }),
              ...(!overridden.has('birthDate') && { birthDate: source.birthDate }),
              ...(!overridden.has('hidden') && { isHidden: source.isHidden }),
            };
            if (Object.keys(values).length > 0) {
              const before = await this.personRepository.getByGroupId({
                ownerId: follower.ownerId,
                personGroupId: follower.personGroupId,
              });
              changed ||=
                !!before &&
                Object.entries(values).some(([key, value]) =>
                  key === 'birthDate'
                    ? asDateString(before.birthDate) !== asDateString(values.birthDate ?? null)
                    : before[key as keyof typeof before] !== value,
                );
              await this.personRepository.update({
                ownerId: follower.ownerId,
                personGroupId: follower.personGroupId,
                ...values,
              });
            }
            return true;
          },
        );
        if (changed)
          await this.eventRepository.emit('PersonChanged', {
            ownerId: follower.ownerId,
            personGroupId: follower.personGroupId,
          });
        if (applied) queue.push({ ownerId: follower.ownerId, personGroupId: follower.personGroupId });
      }
    }
  }

  /** Records which followed details the owner of a person copy just changed, so they stop following. */
  async noteEdit(ownerId: string, personGroupId: string, edit: PersonEdit): Promise<void> {
    const fields = [
      edit.name !== undefined && 'name',
      // FL-1814: a precision is only ever sent with its date, so a date edit covers both
      edit.birthDate !== undefined && 'birthDate',
      edit.deathDate !== undefined && 'deathDate',
      edit.isHidden !== undefined && 'hidden',
      edit.featureFaceAssetId !== undefined && 'cover',
      edit.isFavorite !== undefined && 'favorite',
      edit.color !== undefined && 'color',
    ].filter((field): field is string => !!field);
    if (fields.length === 0) {
      return;
    }
    await this.partnerOriginRepository.markPersonOverridden(ownerId, [personGroupId], fields);
  }

  /** FL-842: the owner of these people changed a relationship of theirs; as copies they stop following it. */
  async noteRelationshipEdit(ownerId: string, personGroupIds: string[]): Promise<void> {
    await this.partnerOriginRepository.markPersonOverridden(ownerId, personGroupIds, [RELATIONSHIPS_FIELD]);
  }

  /**
   * FL-842: brings the relationships of every copy of a person in line with the person's own, then onward to the
   * copies of those copies (A to B to C). See `syncCopiedRelationships` for what a copy follows.
   */
  async propagateRelationships(sourceOwnerId: string, sourcePersonGroupId: string): Promise<void> {
    const seen = new Set<string>([`${sourceOwnerId}/${sourcePersonGroupId}`]);
    const queue = [{ ownerId: sourceOwnerId, personGroupId: sourcePersonGroupId }];
    while (queue.length > 0) {
      const current = queue.shift()!;
      const followers = await this.partnerOriginRepository.getPersonFollowers(current.ownerId, current.personGroupId);
      for (const follower of followers) {
        const key = `${follower.ownerId}/${follower.personGroupId}`;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        if (await this.syncCopiedRelationships(current, follower)) {
          queue.push({ ownerId: follower.ownerId, personGroupId: follower.personGroupId });
        }
      }
    }
  }

  /**
   * FL-842: makes one person copy's relationships match the partner's person it was copied from. Only pairs of
   * copies are touched: for each other person the recipient holds as a copy from the same partner, the recipient's
   * relationship between the two becomes the partner's (added, changed or removed). A copy whose relationships the
   * recipient has edited (`RELATIONSHIPS_FIELD`) or that no longer follows is left alone, at either end, and so is
   * every relationship with the recipient's own people. A relationship the recipient's own family rules refuse (it
   * would make a loop with theirs, or a second mother) is not copied. Returns whether anything changed.
   */
  private async syncCopiedRelationships(
    source: { ownerId: string; personGroupId: string },
    copy: { ownerId: string; personGroupId: string },
  ): Promise<boolean> {
    const copies = await this.partnerOriginRepository.getPersonCopies(copy.ownerId, source.ownerId);
    const following = copies.filter((origin) => followsRelationships(origin));
    const own = following.find(
      (origin) => origin.personGroupId === copy.personGroupId && origin.sourcePersonGroupId === source.personGroupId,
    );
    if (!own || following.length < 2) {
      return false;
    }
    const sourceEdges = await this.personRepository.getRelationships(source.ownerId);
    let edges = await this.personRepository.getRelationships(copy.ownerId);
    const copyOf = new Map(following.map((origin) => [origin.sourcePersonGroupId, origin.personGroupId]));
    let changed = false;
    for (const other of following) {
      if (other === own) {
        continue;
      }
      const theirs = relationshipBetween(sourceEdges, source.personGroupId, other.sourcePersonGroupId);
      const wanted = theirs && mapRelationship(theirs, (id) => copyOf.get(id) ?? id);
      const current = relationshipBetween(edges, copy.personGroupId, other.personGroupId);
      if (wanted ? sameRelationship(wanted, current) : !current) {
        continue;
      }
      if (current) {
        await this.personRepository.deleteRelationship(copy.ownerId, copy.personGroupId, other.personGroupId);
        edges = edges.filter((edge) => edge !== current);
        changed = true;
      }
      if (wanted && !refuseRelationship(edges, wanted)) {
        await this.personRepository.createRelationships(copy.ownerId, [wanted]);
        edges = [...edges, wanted];
        changed = true;
      }
    }
    return changed;
  }

  /** Whether a person edit touched a detail its copies follow. */
  static touchesFollowedFields(edit: PersonEdit): boolean {
    return FOLLOWED_PERSON_FIELDS.some((field) => edit[field === 'hidden' ? 'isHidden' : field] !== undefined);
  }

  private async resolvePerson(input: {
    targetOwnerId: string;
    partnerSharedById: string | null;
    sharedSpaceId?: string | null;
    sourceOwnerId: string;
    sourcePersonGroupId: string;
    sampleFaceId?: string;
    maxDistance?: number;
  }): Promise<string> {
    const { targetOwnerId, partnerSharedById, sharedSpaceId = null, sourceOwnerId, sourcePersonGroupId } = input;
    const link = await this.personRepository.getPartnerPersonLink(targetOwnerId, sourcePersonGroupId);
    if (link) {
      return link.personGroupId;
    }
    const origin = await this.partnerOriginRepository.getPersonMapping(targetOwnerId, sourcePersonGroupId);
    if (origin) {
      return origin.personGroupId;
    }

    const save = (personGroupId: string, kind: PartnerPersonLink['kind'], correctionId: string | null = null) =>
      this.personRepository.savePartnerPersonLink({
        ownerId: targetOwnerId,
        sourcePersonGroupId,
        personGroupId,
        kind,
        partnerSharedById,
        ...(sharedSpaceId ? { sharedSpaceId, sourceOwnerId } : {}),
        correctionId,
      });

    const target = await this.userRepository.get(targetOwnerId, {});
    const clusterGroupId = target?.clusterGroupId;

    // the same identity already: both accounts share a recognition group and the recipient has the person
    if (clusterGroupId && (await this.personRepository.getGroupClusterId(sourcePersonGroupId)) === clusterGroupId) {
      const own = await this.personRepository.getByGroupId({
        ownerId: targetOwnerId,
        personGroupId: sourcePersonGroupId,
      });
      if (own) {
        await save(sourcePersonGroupId, 'merged');
        return sourcePersonGroupId;
      }
    }

    // FL-856: both owners linked the person to the same account, so it is the same person, whatever the faces say
    let match = await this.findLinkedMatch(sourceOwnerId, sourcePersonGroupId, targetOwnerId);
    if (!match && clusterGroupId && input.sampleFaceId) {
      match = await this.findMatch(input.sampleFaceId, clusterGroupId, targetOwnerId, input.maxDistance);
    }
    if (match) {
      const sourcePerson = await this.personRepository.getByGroupId({
        ownerId: sourceOwnerId,
        personGroupId: sourcePersonGroupId,
      });
      const [correction] = await this.personRepository.recordFaceCorrections([
        {
          ownerId: targetOwnerId,
          actorId: targetOwnerId,
          action: 'partner-merge',
          faceId: null,
          // the partner's person, so the history names it (it is never one of the owner's people)
          fromPersonId: sourcePersonGroupId,
          toPersonId: match.personGroupId,
          fromPersonName: sourcePerson?.name ?? null,
          toPersonName: match.name,
        },
      ]);
      await save(match.personGroupId, 'merged', correction?.id ?? null);
      return match.personGroupId;
    }

    const personGroupId = await this.createPersonCopy({
      targetOwnerId,
      partnerSharedById,
      sharedSpaceId,
      sourceOwnerId,
      sourcePersonGroupId,
      fallbackName: '',
    });
    return personGroupId;
  }

  /**
   * Shows copied people with the picture their source already has. Returns the ones that share it now, and of those
   * the ones that did not before.
   */
  async shareSourceThumbnails(ownerId: string, personGroupIds: string[]) {
    const shared = await this.partnerOriginRepository.shareSourceThumbnails(ownerId, personGroupIds);
    const changed = shared.filter(({ path, previousPath }) => path !== previousPath);
    const files = changed.map(({ previousPath }) => previousPath).filter(Boolean);
    if (files.length > 0) {
      await this.jobRepository.collectFollowups(() =>
        this.jobRepository.queue({ name: JobName.FileDelete, data: { files } }),
      );
    }
    if (changed.length > 0) {
      await afterJobCommit(() => {
        for (const { personGroupId } of changed) {
          this.websocketRepository.clientSend('on_person_thumbnail', ownerId, personGroupId);
        }
        return Promise.resolve();
      });
    }
    return {
      shared: shared.map(({ personGroupId }) => personGroupId),
      changed: changed.map(({ personGroupId }) => personGroupId),
    };
  }

  /** A person's thumbnail was made: their copies, and the copies of those (A to B to C), show the same file. */
  async passOnThumbnail(ownerId: string, personGroupId: string): Promise<void> {
    const seen = new Set<string>([`${ownerId}/${personGroupId}`]);
    const queue = [{ ownerId, personGroupId }];
    while (queue.length > 0) {
      const current = queue.shift()!;
      const followers = await this.partnerOriginRepository.getPersonFollowers(current.ownerId, current.personGroupId);
      for (const follower of followers) {
        const key = `${follower.ownerId}/${follower.personGroupId}`;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        const changed = await this.queueMissingThumbnails(follower.ownerId, [follower.personGroupId]);
        if (changed.length > 0) {
          queue.push({ ownerId: follower.ownerId, personGroupId: follower.personGroupId });
        }
      }
    }
  }

  /**
   * The people among `personGroupIds` whose source will still hand its thumbnail over: when it is made, or with the
   * photo it is from. ponytail: should neither ever come, the nightly "Missing" scan renders one from the photos here.
   */
  private async getPeopleAwaitingThumbnail(ownerId: string, personGroupIds: string[]): Promise<Set<string>> {
    const awaiting = new Set<string>();
    const rows = await this.partnerOriginRepository.getPeopleAwaitingSourceThumbnail(ownerId, personGroupIds);
    for (const { personGroupId, partnerSharedById, sharedSpaceId, coverAssetId } of rows) {
      const coming =
        !coverAssetId ||
        (sharedSpaceId
          ? await this.partnerOriginRepository.isAssetInSpace(sharedSpaceId, coverAssetId)
          : !!partnerSharedById &&
            (await this.partnerOriginRepository.isInPartnerScope(coverAssetId, partnerSharedById, ownerId)));
      if (coming) {
        awaiting.add(personGroupId);
      }
    }
    return awaiting;
  }

  /**
   * Shares the source's thumbnail where there is one, and queues a render only for people who will not get it. Select
   * only after face writes settle; the recipient's existing featured face stays their choice.
   */
  private async queueMissingThumbnails(ownerId: string, mappedIds: string[]): Promise<string[]> {
    if (mappedIds.length === 0) {
      return [];
    }
    const { shared, changed } = await this.shareSourceThumbnails(ownerId, mappedIds);
    const unshared = mappedIds.filter((id) => !shared.includes(id));
    const awaiting = await this.getPeopleAwaitingThumbnail(ownerId, unshared);
    const personGroupIds = unshared.filter((id) => !awaiting.has(id));
    if (personGroupIds.length === 0) {
      return changed;
    }
    const selected = await this.personRepository
      .selectionForThumbnails(false, ownerId)
      .where('person.personGroupId', 'in', personGroupIds)
      .where('person.faceAssetId', 'is', null)
      .execute();
    if (selected.length > 0) {
      await this.jobRepository.collectFollowups(() =>
        this.jobRepository.queueAll(selected.map(({ data }) => ({ name: JobName.PersonGenerateThumbnail, data }))),
      );
    }
    return changed;
  }

  /** FL-856: the recipient's own person linked to the same account as the partner's person, if any. */
  private async findLinkedMatch(sourceOwnerId: string, sourcePersonGroupId: string, targetOwnerId: string) {
    const source = await this.personRepository.getByGroupId({
      ownerId: sourceOwnerId,
      personGroupId: sourcePersonGroupId,
    });
    if (!source?.linkedUserId) {
      return;
    }
    const personGroupId = await this.personRepository.getLinkedPersonGroupId(targetOwnerId, source.linkedUserId);
    const person = personGroupId
      ? await this.personRepository.getByGroupId({ ownerId: targetOwnerId, personGroupId })
      : undefined;
    return person ? { personGroupId: person.personGroupId, name: person.name } : undefined;
  }

  /** The recipient's closest own person within the recognition threshold, if any. */
  private async findMatch(faceId: string, clusterGroupId: string, ownerId: string, maxDistance?: number) {
    const embedding = await this.personRepository.getFaceEmbedding(faceId);
    if (!embedding) {
      return;
    }
    const threshold =
      maxDistance ?? (await this.getConfig({ withCache: true })).machineLearning.facialRecognition.maxDistance;
    const matches = await this.searchRepository.searchFaces({
      clusterGroupId,
      embedding,
      maxDistance: threshold,
      numResults: 10,
      hasPerson: true,
    });
    for (const candidate of matches) {
      if (!candidate.personGroupId) {
        continue;
      }
      const person = await this.personRepository.getByGroupId({ ownerId, personGroupId: candidate.personGroupId });
      if (person) {
        return { personGroupId: person.personGroupId, name: person.name };
      }
    }
  }

  private async createPersonCopy(
    input: {
      targetOwnerId: string;
      partnerSharedById: string | null;
      sharedSpaceId?: string | null;
      sourceOwnerId: string;
      sourcePersonGroupId: string;
      fallbackName: string;
    },
    undo?: PersonCopyUndo,
  ): Promise<string> {
    const { targetOwnerId, sourceOwnerId, sourcePersonGroupId, sharedSpaceId = null } = input;
    const source = await this.personRepository.getByGroupId({
      ownerId: sourceOwnerId,
      personGroupId: sourcePersonGroupId,
    });
    // For shared spaces, prefer a name explicitly published in the space's People panel if present.
    const spaceName = sharedSpaceId
      ? await this.partnerOriginRepository.getSpacePersonName(sharedSpaceId, sourceOwnerId, sourcePersonGroupId)
      : undefined;
    const rootOwnerId =
      (await this.personRepository.getPersonOriginRoot(sourceOwnerId, sourcePersonGroupId)) ?? sourceOwnerId;
    const result = await this.partnerOriginRepository.createPersonCopy(
      {
        ownerId: targetOwnerId,
        sourceOwnerId,
        sourcePersonGroupId,
        rootOwnerId,
        partnerSharedById: input.partnerSharedById,
        ...(sharedSpaceId ? { sharedSpaceId } : {}),
        name: spaceName || source?.name || input.fallbackName,
        birthDate: source?.birthDate ?? null,
        isHidden: source?.isHidden ?? false,
      },
      undo,
    );
    if ('conflict' in result) {
      throw conflict(
        result.conflict,
        result.conflict === 'already-undone'
          ? 'This change was already undone'
          : 'The partner person this merge came from is no longer linked',
      );
    }
    // FL-864: the copy starts with the partner's date of passing, as it does with their birth date; never their notes.
    // FL-1814: and with how sure each date is
    const sourceProfile = source ? await this.personRepository.getProfile(source) : undefined;
    // a copy that was there already keeps its own details
    if (result.created && (sourceProfile?.deathDate || (sourceProfile?.birthDatePrecision && source?.birthDate))) {
      await this.personRepository.upsertProfile(
        { ownerId: targetOwnerId, personGroupId: result.personGroupId },
        {
          ...(sourceProfile.deathDate && {
            deathDate: asDateString(sourceProfile.deathDate),
            deathDatePrecision: sourceProfile.deathDatePrecision ?? null,
          }),
          ...(sourceProfile.birthDatePrecision &&
            source?.birthDate && { birthDatePrecision: sourceProfile.birthDatePrecision }),
        },
      );
    }
    // FL-842: the copy starts with the partner's relationships between this person and the others already copied
    if (source) {
      await this.syncCopiedRelationships(
        { ownerId: sourceOwnerId, personGroupId: sourcePersonGroupId },
        { ownerId: targetOwnerId, personGroupId: result.personGroupId },
      );
    }
    return result.personGroupId;
  }
}
