import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import {
  ImportPickCompleteDto,
  ImportPickCompleteResponseDto,
  ImportPickStartDto,
  ImportPickStartResponseDto,
  ImportSignInAvailabilityResponseDto,
  ImportSignInCompleteDto,
  ImportSignInCompleteResponseDto,
  ImportSignInStartDto,
  ImportSignInStartResponseDto,
} from 'src/dtos/import-sign-in.dto.js';
import { type BrokerService, ProviderSignInBroker, isBrokerService } from 'src/import-connectors/broker-sign-in.js';
import { dropboxRemoteSourceProvider } from 'src/import-connectors/dropbox.source.js';
import { googleDriveRemoteSourceProvider } from 'src/import-connectors/google-drive.source.js';
import { onedriveRemoteSourceProvider } from 'src/import-connectors/onedrive.source.js';
import {
  SMUGMUG_PROVIDER,
  SmugMugSource,
  smugmugAccessToken,
  smugmugRequestToken,
} from 'src/import-connectors/smugmug.source.js';
import {
  RemoteSourceError,
  type RemoteSourceProvider,
  remoteSourceProvider,
} from 'src/import-connectors/remote-source.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { FrameleafCloudRepository } from 'src/repositories/frameleaf-cloud.repository.js';
import { ImportConnectorRepository } from 'src/repositories/import-connector.repository.js';
import { InstanceIdentityRepository } from 'src/repositories/instance-identity.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import {
  importConnectionPickToken,
  openImportSignIn,
  readImportCredentials,
  sealImportCredentials,
  sealImportSignIn,
} from 'src/utils/import-connector.js';

/** The most roots a connection holds (`ImportConnectionRootsDto`). */
const MAX_ROOTS = 1000;
/** How long an in-progress SmugMug OAuth 1.0a authorization stays valid. */
const SMUGMUG_SIGN_IN_TTL_MS = 10 * 60_000;

type SmugMugPendingSignIn = {
  provider: typeof SMUGMUG_PROVIDER;
  apiKey: string;
  apiSecret: string;
  requestToken: string;
  requestTokenSecret: string;
  connectionId?: string;
  lockPrivate: boolean;
  expiresAt: number;
};

/**
 * Connecting a file provider by signing in (FL-959). Generic over the provider: one that sets
 * `signIn` gets these routes, so OneDrive and Google Drive add a source and a registration line.
 * The stored credentials are `{ refreshToken, accountId, accountName }`, sealed, and never answered.
 */
@Injectable()
export class ImportSignInService {
  private broker: ProviderSignInBroker;

  constructor(
    private logger: LoggingRepository,
    private repository: ImportConnectorRepository,
    private cryptoRepository: CryptoRepository,
    private configRepository: ConfigRepository,
    databaseRepository: DatabaseRepository,
    systemMetadataRepository: SystemMetadataRepository,
    instanceIdentityRepository: InstanceIdentityRepository,
    frameleafCloudRepository: FrameleafCloudRepository,
  ) {
    this.logger.setContext(ImportSignInService.name);
    this.broker = new ProviderSignInBroker({
      configRepository,
      cryptoRepository,
      databaseRepository,
      systemMetadataRepository,
      instanceIdentityRepository,
      frameleafCloudRepository,
    });
  }

  /** Registered beside the other sources by `ImportConnectorService`. */
  get dropbox(): RemoteSourceProvider {
    return dropboxRemoteSourceProvider(this.broker);
  }

  get onedrive(): RemoteSourceProvider {
    return onedriveRemoteSourceProvider(this.broker);
  }

  get googleDrive(): RemoteSourceProvider {
    return googleDriveRemoteSourceProvider(this.broker);
  }

  async availability(provider: string): Promise<ImportSignInAvailabilityResponseDto> {
    if (provider === SMUGMUG_PROVIDER) {
      const offered = !!remoteSourceProvider(SMUGMUG_PROVIDER);
      return { available: offered, reason: offered ? null : 'not-offered', picks: false, picker: null };
    }
    const signIn = this.signInOf(provider);
    return { ...(await this.broker.availability(signIn.service)), picks: !!signIn.pick, picker: null };
  }

  /**
   * Start choosing what a connection reads in the provider's own window (FL-974). The window is on Frameleaf
   * Cloud's page, which gets a current access token of the connection; the browser gets that page's address.
   */
  async startPick(auth: AuthDto, provider: string, dto: ImportPickStartDto): Promise<ImportPickStartResponseDto> {
    this.requireSession(auth);
    const { service, pick } = this.signInOf(provider);
    if (!pick) {
      throw new BadRequestException('This kind of connection is not chosen in a picker');
    }
    const connection = await this.findOwned(auth, dto.connectionId, provider);
    return this.answering(async () => {
      const accessToken = await importConnectionPickToken(this.openDeps, connection);
      return this.broker.startPick(service, { userId: auth.user.id, connectionId: connection.id, accessToken });
    });
  }

  /**
   * Ask whether the person has picked. Picked items are added to the connection's roots: picking again adds,
   * and nothing already chosen is dropped. Its next check reads them.
   */
  async completePick(
    auth: AuthDto,
    provider: string,
    dto: ImportPickCompleteDto,
  ): Promise<ImportPickCompleteResponseDto> {
    this.requireSession(auth);
    const { service } = this.signInOf(provider);
    return this.answering(async () => {
      // Checked before Cloud hands the pick over, so a connection that is gone doesn't lose it silently.
      const result = await this.broker.finishPick(service, auth.user.id, dto.pickToken, async (connectionId) => {
        await this.findOwned(auth, connectionId, provider);
      });
      if (result.state !== 'picked') {
        return { state: result.state, connectionId: null, added: 0 };
      }
      const added = await this.repository.addRoots(
        result.connectionId,
        auth.user.id,
        result.items.map((item) => item.id),
        MAX_ROOTS,
      );
      if (added === null) {
        throw new RemoteSourceError(
          `A connection can hold ${MAX_ROOTS} picked items, so nothing was added. Pick folders instead of single files.`,
        );
      }
      this.logger.log(`Import connection ${result.connectionId} (${provider}): ${added} picked item(s) added`);
      return { state: 'picked', connectionId: result.connectionId, added };
    });
  }

  async start(auth: AuthDto, provider: string, dto: ImportSignInStartDto): Promise<ImportSignInStartResponseDto> {
    this.requireSession(auth);
    if (provider === SMUGMUG_PROVIDER) {
      return this.startSmugMug(auth, dto);
    }
    const { service } = this.signInOf(provider);
    if (dto.connectionId) {
      await this.findOwned(auth, dto.connectionId, provider);
    }
    return this.answering(() => this.broker.start(service, { userId: auth.user.id, connectionId: dto.connectionId }));
  }

  async complete(
    auth: AuthDto,
    provider: string,
    dto: ImportSignInCompleteDto,
  ): Promise<ImportSignInCompleteResponseDto> {
    this.requireSession(auth);
    if (provider === SMUGMUG_PROVIDER) {
      return this.completeSmugMug(auth, dto);
    }
    const source = remoteSourceProvider(provider);
    const { service, label, account } = this.signInOf(provider);
    return this.answering(async () => {
      const result = await this.broker.finish(service, auth.user.id, dto.signInToken);
      if (result.state !== 'ready') {
        return { state: result.state, connectionId: null };
      }
      // The code is spent, so a grant that does not end up saved is handed back rather than left live.
      let grant: Record<string, unknown> = { refreshToken: result.tokens.refreshToken };
      try {
        const who = await account(result.tokens.accessToken);
        const credentials = { refreshToken: result.tokens.refreshToken, accountId: who.id, accountName: who.name };
        grant = credentials;

        if (result.connectionId) {
          const connection = await this.findOwned(auth, result.connectionId, provider);
          const current = await readImportCredentials(this.sealDeps, connection);
          if (current && current.accountId !== who.id) {
            // Its cursor and file ids belong to the first account. The access just granted is not kept.
            throw new RemoteSourceError(
              `That is a different ${label} account. Sign in with the one this connection uses.`,
            );
          }
          await this.repository.update(connection.id, {
            sealedCredentials: await sealImportCredentials(this.sealDeps, connection.id, credentials),
          });
          this.logger.log(`Import connection ${connection.id} (${provider}) signed in again`);
          return { state: 'connected', connectionId: connection.id };
        }

        const id = this.cryptoRepository.randomUUID();
        await this.repository.create({
          id,
          ownerId: auth.user.id,
          provider,
          displayName: dto.displayName ?? `${label} (${who.name})`.slice(0, 200),
          sealedCredentials: await sealImportCredentials(this.sealDeps, id, credentials),
          roots: dto.roots,
          dailyCheck: dto.dailyCheck,
        });
        this.logger.log(`Import connection ${id} (${provider}) created by signing in`);
        return { state: 'connected', connectionId: id };
      } catch (error) {
        await this.giveBack(source, grant);
        throw error;
      }
    });
  }

  private async startSmugMug(auth: AuthDto, dto: ImportSignInStartDto): Promise<ImportSignInStartResponseDto> {
    if (!remoteSourceProvider(SMUGMUG_PROVIDER)) {
      throw new BadRequestException('SmugMug import is not available on this server');
    }
    if (dto.connectionId) {
      await this.findOwned(auth, dto.connectionId, SMUGMUG_PROVIDER);
    }
    return this.answering(async () => {
      const apiKey = dto.apiKey?.trim() ?? '';
      const apiSecret = dto.apiSecret?.trim() ?? '';
      const { requestToken, requestTokenSecret, authorizationUrl } = await smugmugRequestToken(apiKey, apiSecret);
      const expiresAt = Date.now() + SMUGMUG_SIGN_IN_TTL_MS;
      const pending: SmugMugPendingSignIn = {
        provider: SMUGMUG_PROVIDER,
        apiKey,
        apiSecret,
        requestToken,
        requestTokenSecret,
        connectionId: dto.connectionId,
        lockPrivate: dto.lockPrivate === true,
        expiresAt,
      };
      const signInToken = await sealImportSignIn(this.sealDeps, auth.user.id, pending);
      return { authorizationUrl, expiresAt: new Date(expiresAt).toISOString(), signInToken };
    });
  }

  private async completeSmugMug(
    auth: AuthDto,
    dto: ImportSignInCompleteDto,
  ): Promise<ImportSignInCompleteResponseDto> {
    if (!remoteSourceProvider(SMUGMUG_PROVIDER)) {
      throw new BadRequestException('SmugMug import is not available on this server');
    }
    return this.answering(async () => {
      const pending = await openImportSignIn<SmugMugPendingSignIn>(this.sealDeps, auth.user.id, dto.signInToken);
      if (!pending || pending.provider !== SMUGMUG_PROVIDER || Date.now() >= pending.expiresAt) {
        return { state: 'expired', connectionId: null };
      }
      const { accessToken, accessTokenSecret } = await smugmugAccessToken(
        pending.apiKey,
        pending.apiSecret,
        pending.requestToken,
        pending.requestTokenSecret,
        dto.verifier ?? '',
      );
      const account = await new SmugMugSource(
        { apiKey: pending.apiKey, apiSecret: pending.apiSecret, accessToken, accessTokenSecret },
        pending.apiKey,
      ).account(AbortSignal.timeout(60_000));
      const credentials = {
        apiKey: pending.apiKey,
        apiSecret: pending.apiSecret,
        accessToken,
        accessTokenSecret,
        accountId: account.nick,
        lockPrivate: pending.lockPrivate,
      };

      if (pending.connectionId) {
        const connection = await this.findOwned(auth, pending.connectionId, SMUGMUG_PROVIDER);
        const current = await readImportCredentials(this.sealDeps, connection);
        if (current && current.accountId && current.accountId !== account.nick) {
          throw new RemoteSourceError(
            'That is a different SmugMug account. Sign in with the one this connection uses.',
          );
        }
        await this.repository.update(connection.id, {
          sealedCredentials: await sealImportCredentials(this.sealDeps, connection.id, credentials),
        });
        this.logger.log(`Import connection ${connection.id} (${SMUGMUG_PROVIDER}) signed in again`);
        return { state: 'connected', connectionId: connection.id };
      }

      const id = this.cryptoRepository.randomUUID();
      await this.repository.create({
        id,
        ownerId: auth.user.id,
        provider: SMUGMUG_PROVIDER,
        displayName: dto.displayName ?? `SmugMug (${account.name || account.nick})`.slice(0, 200),
        sealedCredentials: await sealImportCredentials(this.sealDeps, id, credentials),
        roots: dto.roots,
        dailyCheck: dto.dailyCheck,
      });
      this.logger.log(`Import connection ${id} (${SMUGMUG_PROVIDER}) created by signing in`);
      return { state: 'connected', connectionId: id };
    });
  }

  private get sealDeps() {
    return { crypto: this.cryptoRepository, config: this.configRepository };
  }

  private get openDeps() {
    return { ...this.sealDeps, repository: this.repository };
  }

  private async giveBack(source: RemoteSourceProvider | undefined, credentials: Record<string, unknown>) {
    // Where revoking ends the whole account's access, it would also end this account's other connections.
    if (source?.revokeEndsAccountGrant) {
      return;
    }
    try {
      await source?.revoke?.(credentials);
    } catch (error) {
      this.logger.warn(`A sign-in was not revoked at the source (${error instanceof Error ? error.name : 'error'})`);
    }
  }

  private signInOf(provider: string) {
    const signIn = remoteSourceProvider(provider)?.signIn;
    if (!signIn || !isBrokerService(signIn.service)) {
      throw new BadRequestException('This kind of connection does not sign in');
    }
    return { ...signIn, service: signIn.service as BrokerService };
  }

  private requireSession(auth: AuthDto) {
    if (auth.sharedLink) {
      throw new ForbiddenException('Imports are not available on a shared link');
    }
  }

  private async findOwned(auth: AuthDto, id: string, provider: string) {
    const connection = await this.repository.get(auth.user.id, id);
    if (!connection || connection.provider !== provider) {
      throw new NotFoundException('Connection not found');
    }
    return connection;
  }

  /** Only what a source or the broker chose to say reaches the owner; anything else could quote a request. */
  private async answering<T>(ask: () => Promise<T>): Promise<T> {
    try {
      return await ask();
    } catch (error) {
      if (error instanceof RemoteSourceError) {
        throw new BadRequestException(error.message);
      }
      if (error instanceof NotFoundException) {
        throw error;
      }
      this.logger.warn(`A provider sign-in failed (${error instanceof Error ? error.name : 'error'})`);
      throw new BadRequestException('The sign-in could not be finished. Start again.');
    }
  }
}
