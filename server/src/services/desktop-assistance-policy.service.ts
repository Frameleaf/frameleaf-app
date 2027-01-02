import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { type Transaction, sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import z from 'zod';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { DesktopWorkerTables } from 'src/repositories/desktop-worker.repository.js';
import type { DB } from 'src/schema/index.js';
import { MediaOperationKind, MediaOperationStatus, SystemMetadataKey } from 'src/enum.js';
import { MlDestinationRepository } from 'src/repositories/ml-destination.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import {
  type DesktopAssistancePolicyRegistry,
  desktopAssistancePolicySchema,
  desktopRevisionCurrent,
} from 'src/utils/desktop-assistance-policy.js';
import { DESKTOP_TELEMETRY_METADATA_KEY } from 'src/utils/desktop-gpu-policy.js';
import { CLAIMED_MEDIA_OPERATION_STATUSES } from 'src/utils/media-operation.js';

export type { DesktopAssistancePolicyRegistry } from 'src/utils/desktop-assistance-policy.js';

@Injectable()
export class DesktopAssistancePolicyService {
  constructor(private metadata: SystemMetadataRepository) {}

  /**
   * FL-1484: whether a computer works on everyone's photos at home, not only those of the account signed in on
   * it. Any change gives the list a new revision and gives the computer a new authorization epoch, ending its
   * sessions, so no work it held under the old list can be read, finished or revived by adding it again.
   * A revoked computer can still be removed; computers that are gone or revoked leave the list on any change.
   */
  setHousehold(auth: AuthDto, deviceId: string, enabled: boolean) {
    z.uuid().parse(deviceId);
    return this.asAdministrator(auth, async (metadata, tx) => {
      const device = await tx
        .selectFrom('desktop_device')
        .select(['id', 'revokedAt'])
        .where('id', '=', deviceId)
        .where('mode', '=', 'client-worker')
        .forUpdate()
        .executeTakeFirst();
      const policy = await this.registry(metadata);
      const listed = new Set(policy.household?.devices);
      // a computer is added only while it is live; one that is gone or revoked can still be taken off the list
      const removable = !enabled && listed.has(deviceId);
      if ((!device || (enabled && device.revokedAt)) && !removable) throw new NotFoundException('Computer not found');
      if (listed.has(deviceId) === enabled) return { enabled };
      const live = new Set(
        listed.size === 0
          ? []
          : (
              await tx
                .selectFrom('desktop_device')
                .select('id')
                .where('id', 'in', [...listed])
                .where('mode', '=', 'client-worker')
                .where('revokedAt', 'is', null)
                .execute()
            ).map(({ id }) => id),
      );
      const devices = new Set([...listed].filter((id) => live.has(id) && id !== deviceId));
      if (enabled) {
        if (devices.size >= 64) throw new ConflictException('desktop_household_capacity');
        devices.add(deviceId);
      }
      // FL-1758: a computer that leaves the household loses its video permission with it
      const transcodeDevices = policy.household?.transcodeDevices?.filter((id) => devices.has(id));
      policy.household = {
        revisionId: randomUUID(),
        devices: [...devices],
        ...(transcodeDevices?.length ? { transcodeDevices } : {}),
      };
      await metadata.set(SystemMetadataKey.FrameleafDesktopAssistance, policy);
      // other people's photos would wait for it forever
      if (!enabled) await new MlDestinationRepository(tx).releaseDesktop(deviceId);
      if (device) {
        await tx
          .updateTable('desktop_device')
          .set({ authorizationEpoch: sql`"authorizationEpoch" + 1` })
          .where('id', '=', deviceId)
          .execute();
        await tx
          .withTables<DesktopWorkerTables>()
          .deleteFrom('desktop_worker_session')
          .where('deviceId', '=', deviceId)
          .execute();
        // FL-2543: it was signed out here and is about to sign in again, so nobody is told it is away
        const key = DESKTOP_TELEMETRY_METADATA_KEY as SystemMetadataKey;
        const signedOut = { signedOutAt: new Date().toISOString() };
        if (!(await metadata.mergeEntry(key, 'devices', deviceId, signedOut))) {
          await metadata.setEntry(key, 'devices', deviceId, signedOut);
        }
      }
      return { enabled };
    });
  }

  /**
   * FL-1761: whether a computer makes playback copies, and whether of other people's videos too. Every claim,
   * heartbeat and upload reads these lists live, so a change takes effect at the next one: the computer stays signed
   * in and the household revision is kept, because its AI work is not affected.
   */
  async setTranscode(auth: AuthDto, deviceId: string, { enabled, everyone }: { enabled: boolean; everyone: boolean }) {
    z.uuid().parse(deviceId);
    if (everyone && !enabled) throw new BadRequestException('desktop_transcode_everyone_needs_enabled');
    return this.asAdministrator(auth, async (metadata, tx) => {
      const device = await tx
        .selectFrom('desktop_device')
        .select(['id', 'revokedAt'])
        .where('id', '=', deviceId)
        .where('mode', '=', 'client-worker')
        .forUpdate()
        .executeTakeFirst();
      const policy = await this.registry(metadata);
      const on = new Set(policy.transcodeEnabledDevices);
      const all = new Set(policy.household?.transcodeDevices);
      // as with the household list, a computer that is gone or revoked can still be taken off
      const removable = !enabled && (on.has(deviceId) || all.has(deviceId));
      if ((!device || (enabled && device.revokedAt)) && !removable) throw new NotFoundException('Computer not found');
      if (everyone && !policy.household?.devices.includes(deviceId)) {
        throw new ConflictException('desktop_transcode_household_required');
      }
      if (on.has(deviceId) === enabled && all.has(deviceId) === everyone) return { enabled, everyone };

      const known = [...new Set([...on, ...all])];
      const live = new Set(
        known.length === 0
          ? []
          : (
              await tx
                .selectFrom('desktop_device')
                .select('id')
                .where('id', 'in', known)
                .where('mode', '=', 'client-worker')
                .where('revokedAt', 'is', null)
                .execute()
            ).map(({ id }) => id),
      );
      const nextOn = new Set([...on].filter((id) => live.has(id) && id !== deviceId));
      if (enabled) {
        if (nextOn.size >= 64) throw new ConflictException('desktop_transcode_capacity');
        nextOn.add(deviceId);
      }
      const nextAll = [...all].filter((id) => id !== deviceId && nextOn.has(id));
      if (everyone) nextAll.push(deviceId);

      if (nextOn.size > 0) policy.transcodeEnabledDevices = [...nextOn];
      else delete policy.transcodeEnabledDevices;
      if (policy.household) {
        if (nextAll.length > 0) policy.household.transcodeDevices = nextAll;
        else delete policy.household.transcodeDevices;
      }
      await metadata.set(SystemMetadataKey.FrameleafDesktopAssistance, policy);
      return { enabled, everyone };
    });
  }

  /**
   * Remove a linked Frameleaf Desktop helper from the server: revoke its device identity, end any
   * active worker sessions, and clear it from household and video-conversion lists in one config
   * transaction so in-flight work under the old epoch or household revision cannot be adopted.
   */
  async removeHelper(auth: AuthDto, deviceId: string): Promise<void> {
    z.uuid().parse(deviceId);
    await this.asAdministrator(auth, (metadata, tx) => this.remove(metadata, tx, deviceId));
  }

  /**
   * FL-2214: an account removing its own computer is the same removal. Left on the household or video lists, the
   * computer got everyone's photos back the moment its account signed in on it again, with no administrator asked.
   */
  async removeOwn(ownerId: string, deviceId: string): Promise<void> {
    z.uuid().parse(deviceId);
    await this.metadata.withConfigTransaction((metadata, tx) => this.remove(metadata, tx, deviceId, ownerId));
  }

  /** `ownerId` limits the removal to that account's computers, of any kind; without it, to helper computers. */
  private async remove(metadata: SystemMetadataRepository, tx: Transaction<DB>, deviceId: string, ownerId?: string) {
    {
      const device = await tx
        .selectFrom('desktop_device')
        .select(['id', 'revokedAt'])
        .where('id', '=', deviceId)
        .where((eb) => (ownerId ? eb('userId', '=', ownerId) : eb('mode', '=', 'client-worker')))
        .forUpdate()
        .executeTakeFirst();
      if (!device) throw new NotFoundException(ownerId ? 'Desktop device not found' : 'Computer not found');
      const canonicalId = device.id;

      if (!device.revokedAt) {
        await tx
          .updateTable('desktop_device')
          .set({
            state: 'revoked',
            revokedAt: sql`coalesce("revokedAt", now())`,
            authorizationEpoch: sql`"authorizationEpoch" + 1`,
          })
          .where('id', '=', canonicalId)
          .execute();
      }

      await tx
        .withTables<DesktopWorkerTables>()
        .deleteFrom('desktop_worker_session')
        .where('deviceId', '=', canonicalId)
        .execute();

      // Invalidate any claimed or staged playback-conversion operations held by this computer so
      // deferred adoption cannot publish output staged before removal.
      await tx
        .updateTable('media_operation')
        .set({
          status: MediaOperationStatus.Failed,
          claimToken: null,
          claimExpiresAt: null,
          error: 'Desktop helper was removed',
          errorCode: 'desktop_helper_removed',
          finishedAt: sql<Date>`now()`,
        })
        .where('kind', '=', MediaOperationKind.PlaybackTranscode)
        .where('status', 'in', [...CLAIMED_MEDIA_OPERATION_STATUSES])
        .where('claimedBy', 'like', `desktop:${canonicalId}:%`)
        .execute();

      await new MlDestinationRepository(tx).releaseDesktop(canonicalId);

      const policy = await this.registry(metadata);
      let policyChanged = false;

      if (policy.household) {
        const hadHousehold = policy.household.devices.includes(canonicalId);
        const hadHouseholdTranscode = policy.household.transcodeDevices?.includes(canonicalId) ?? false;
        if (hadHousehold || hadHouseholdTranscode) {
          const devices = policy.household.devices.filter((id) => id !== canonicalId);
          const transcodeDevices = policy.household.transcodeDevices?.filter(
            (id) => id !== canonicalId && devices.includes(id),
          );
          policy.household = {
            revisionId: hadHousehold ? randomUUID() : policy.household.revisionId,
            devices,
            ...(transcodeDevices?.length ? { transcodeDevices } : {}),
          };
          policyChanged = true;
        }
      }

      if (policy.transcodeEnabledDevices?.includes(canonicalId)) {
        const nextOn = policy.transcodeEnabledDevices.filter((id) => id !== canonicalId);
        if (nextOn.length > 0) policy.transcodeEnabledDevices = nextOn;
        else delete policy.transcodeEnabledDevices;
        policyChanged = true;
      }

      if (policyChanged) {
        await metadata.set(SystemMetadataKey.FrameleafDesktopAssistance, policy);
      }
    }
  }

  /** An administrator signed in on a photo session, checked again inside the settings transaction. */
  private async asAdministrator<T>(
    auth: AuthDto,
    run: (metadata: SystemMetadataRepository, tx: Transaction<DB>) => Promise<T>,
  ) {
    if (!auth.session || auth.apiKey || auth.sharedLink || auth.system || !auth.user.isAdmin)
      throw new ForbiddenException('desktop_administrator_photo_session_required');
    return this.metadata.withConfigTransaction(async (metadata, tx) => {
      const actor = await tx
        .selectFrom('user as actor')
        .innerJoin('session as photo', 'photo.userId', 'actor.id')
        .select('actor.id')
        .where('actor.id', '=', auth.user.id)
        .where('actor.isAdmin', '=', true)
        .where('actor.deletedAt', 'is', null)
        .where('photo.id', '=', auth.session!.id)
        .where((eb) =>
          eb.or([eb('photo.expiresAt', 'is', null), eb('photo.expiresAt', '>', sql<Date>`clock_timestamp()`)]),
        )
        .forShare(['actor', 'photo'])
        .executeTakeFirst();
      if (!actor) throw new ForbiddenException('desktop_administrator_photo_session_required');
      return run(metadata, tx);
    });
  }

  /** Made when any account links a computer (FL-2198); outlives that computer's pause, logout or revocation. */
  async enable(ownerId: string) {
    z.uuid().parse(ownerId);
    return this.metadata.withConfigTransaction(async (metadata) => {
      const policy = await this.registry(metadata);
      if (policy.accounts[ownerId]) return policy.accounts[ownerId];

      if (Object.keys(policy.accounts).length >= 256) throw new ConflictException('desktop_pool_policy_capacity');
      const account = { revisionId: randomUUID() };
      policy.accounts[ownerId] = account;
      await metadata.set(SystemMetadataKey.FrameleafDesktopAssistance, policy);
      return account;
    });
  }

  async read(ownerId: string) {
    z.uuid().parse(ownerId);
    return (await this.registry(this.metadata)).accounts[ownerId];
  }

  snapshot() {
    return this.registry(this.metadata);
  }

  /**
   * Takes no settings lock (FL-2202): a job calls this in the transaction that saves its result, and would hold up
   * every settings change until it commits. Removing a computer is fenced by its own row (`lockDesktopWorker`).
   */
  async assertCurrent(ownerId: string, revisionId: string, tx?: Transaction<DB>) {
    const policy = await this.registry(tx ? new SystemMetadataRepository(tx) : this.metadata);
    if (!desktopRevisionCurrent(policy, ownerId, revisionId))
      throw new ConflictException('desktop_pool_policy_changed');
  }

  private async registry(metadata: SystemMetadataRepository): Promise<DesktopAssistancePolicyRegistry> {
    const value = await metadata.get(SystemMetadataKey.FrameleafDesktopAssistance);
    const result = desktopAssistancePolicySchema.safeParse(value ?? { version: 1, accounts: {} });
    if (!result.success) throw new ConflictException('desktop_pool_policy_invalid');
    return result.data;
  }
}
