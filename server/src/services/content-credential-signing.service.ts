import { Injectable } from '@nestjs/common';
import { basename } from 'node:path';
import { StorageCore } from 'src/cores/storage.core.js';
import { StorageFolder, SystemMetadataKey } from 'src/enum.js';
import {
  ContentCredentialRepository,
  type ContentCredentialSourceIdentity,
} from 'src/repositories/content-credential.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import {
  CONTENT_CREDENTIAL_SIGNING_SEAL_PURPOSE,
  type ContentCredentialSigningIdentity,
  type SignContentCredentialInput,
  type SignContentCredentialResult,
  buildUnsignedSigningFailureCredentials,
  generateContentCredentialSigningIdentity,
  openContentCredentialSigningKey,
  sealContentCredentialSigningKey,
  signFileWithContentCredentials,
} from 'src/utils/content-credential-signing.js';
import { contentCredentialsMimeType } from 'src/utils/content-credentials.js';

export type RecordSignedAssetMeta = {
  title?: string | null;
  format?: string | null;
  claimGenerator?: string | null;
  description?: string | null;
  isAiGenerated?: boolean;
  isAiEdited?: boolean;
};

/**
 * FL-913: Signs AI-produced outputs (generative fill, Clean Up, restoration/Enhance,
 * Generative Develop, and Studio exports using AI features) with C2PA Content Credentials.
 *
 * The server's signing keypair + certificate chain is generated lazily on first use and stored
 * encrypted in `system_metadata` under the server's existing secret-sealing key. Signing failure
 * never loses a rendered file: callers receive `{ status: 'failed' }` with the original file intact,
 * and `recordSignedResult` records the unsigned failure state so the detail panel says so.
 */
@Injectable()
export class ContentCredentialSigningService {
  private cachedIdentity: Promise<Pick<ContentCredentialSigningIdentity, 'privateKeyPem' | 'certificatePem'>> | null =
    null;

  constructor(
    private logger: LoggingRepository,
    private cryptoRepository: CryptoRepository,
    private systemMetadataRepository: SystemMetadataRepository,
    private contentCredentialRepository: ContentCredentialRepository,
  ) {
    this.logger.setContext(ContentCredentialSigningService.name);
  }

  /** Lazily loads or generates and seals this server's C2PA signing identity. */
  async getSigningIdentity(): Promise<Pick<ContentCredentialSigningIdentity, 'privateKeyPem' | 'certificatePem'>> {
    this.cachedIdentity ??= this.loadOrCreateSigningIdentity().catch((error) => {
      this.cachedIdentity = null;
      throw error;
    });
    return this.cachedIdentity;
  }

  private async sealKeyHash(): Promise<string> {
    const directory = StorageCore.getBaseFolder(StorageFolder.EncodedVideo);
    return this.cryptoRepository.serverKeyedHash(directory, CONTENT_CREDENTIAL_SIGNING_SEAL_PURPOSE, 'v1');
  }

  private async loadOrCreateSigningIdentity(): Promise<
    Pick<ContentCredentialSigningIdentity, 'privateKeyPem' | 'certificatePem'>
  > {
    const keyedHash = await this.sealKeyHash();
    const existing = await this.systemMetadataRepository.get(SystemMetadataKey.ContentCredentialSigningKey);
    if (existing?.sealed) {
      const opened = openContentCredentialSigningKey(keyedHash, existing.sealed);
      if (opened) {
        return opened;
      }
      this.logger.warn('Stored C2PA signing key could not be opened; generating a fresh server signing identity');
    }

    const generated = generateContentCredentialSigningIdentity();
    const sealed = sealContentCredentialSigningKey(keyedHash, generated);
    const shouldOverwrite = Boolean(existing?.sealed);
    await this.systemMetadataRepository.set(
      SystemMetadataKey.ContentCredentialSigningKey,
      {
        sealed,
        createdAt: new Date().toISOString(),
        fingerprint: generated.fingerprint,
      },
      shouldOverwrite,
    );

    // Re-read in case another concurrent worker won the initial insert.
    if (!shouldOverwrite) {
      const stored = await this.systemMetadataRepository.get(SystemMetadataKey.ContentCredentialSigningKey);
      if (stored?.sealed) {
        const opened = openContentCredentialSigningKey(keyedHash, stored.sealed);
        if (opened) {
          return opened;
        }
      }
    }

    return {
      privateKeyPem: generated.privateKeyPem,
      certificatePem: generated.certificatePem,
    };
  }

  /**
   * Signs an AI-produced file with C2PA Content Credentials.
   * Never throws: returns `{ status: 'failed', error }` with the original file untouched on error.
   */
  async signFile(input: SignContentCredentialInput): Promise<SignContentCredentialResult> {
    const mimeType = input.mimeType ?? contentCredentialsMimeType(input.filePath);
    if (!mimeType) {
      return { status: 'unsupported' };
    }

    try {
      const identity = await this.getSigningIdentity();
      const result = await signFileWithContentCredentials(identity, { ...input, mimeType });
      if (result.status === 'failed') {
        this.logger.warn(`C2PA signing failed for ${basename(input.filePath)}: ${result.error}`);
      }
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`C2PA signing failed for ${basename(input.filePath)}: ${message}`);
      return { status: 'failed', error: message };
    }
  }

  /**
   * Persists the signing outcome to `asset_content_credential` for a produced asset.
   * When signing succeeded, stores the validated manifest; when signing failed, records the
   * unsigned failure state so the detail panel tells the user clearly.
   */
  async recordSignedResult(
    assetId: string,
    result: SignContentCredentialResult,
    meta: RecordSignedAssetMeta,
    source?: ContentCredentialSourceIdentity,
  ): Promise<void> {
    try {
      if (result.status === 'signed') {
        await this.contentCredentialRepository.upsert(assetId, result.credentials, source);
        return;
      }
      if (result.status === 'failed') {
        const unsigned = buildUnsignedSigningFailureCredentials(meta);
        await this.contentCredentialRepository.upsert(assetId, unsigned, source);
      }
    } catch (error) {
      this.logger.warn(`Failed to record C2PA signing state for asset ${assetId}: ${error}`);
    }
  }
}
