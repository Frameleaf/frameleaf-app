import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { ApiKey } from 'src/database.js';
import {
  ApiKeyCreateDto,
  ApiKeyCreateResponseDto,
  ApiKeyResponseDto,
  ApiKeyUpdateDto,
  splitApiKeyPermissions,
} from 'src/dtos/api-key.dto.js';
import { AccountEventAction, Permission, SystemMetadataKey } from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { isGranted } from 'src/utils/access.js';
import { findOrFail } from 'src/utils/misc.js';

const KEY_SECRET_BYTES = 32;
const DEFAULT_KEY_LABEL = 'API Key';
const SIGNED_IN_KEY_IMMUTABLE_MSG = 'Save to Frameleaf’s access can only be removed. Sign in again from the extension.';

const toApiKeyResponse = (
  record: ApiKey,
  lastUsedById: Record<string, string>,
  signedInById: Record<string, string>,
): ApiKeyResponseDto => ({
  id: record.id,
  name: record.name,
  createdAt: record.createdAt,
  updatedAt: record.updatedAt,
  ...splitApiKeyPermissions(record.permissions as Permission[]),
  lastUsedAt: lastUsedById[record.id] ?? null,
  signedInFrom: signedInById[record.id] ?? null,
});

@Injectable()
export class ApiKeyService extends BaseService {
  async create(auth: AuthDto, dto: ApiKeyCreateDto): Promise<ApiKeyCreateResponseDto> {
    this.ensurePermissionSubset(auth, dto.permissions, 'Cannot grant permissions you do not have');

    const { plaintext, digest } = this.issueSecret();
    const record = await this.apiKeyRepository.create({
      key: digest,
      name: dto.name || DEFAULT_KEY_LABEL,
      userId: auth.user.id,
      permissions: dto.permissions,
    });

    await this.recordAccountEvent({
      userId: auth.user.id,
      sessionId: auth.session?.id ?? null,
      action: AccountEventAction.ApiKeyCreated,
      subject: record.name,
    });

    const response = toApiKeyResponse(record, {}, {});
    return { ...response, secret: plaintext, apiKey: response };
  }

  async update(auth: AuthDto, id: string, dto: ApiKeyUpdateDto): Promise<ApiKeyResponseDto> {
    await this.requireOwnedKey(auth.user.id, id);

    if (dto.permissions) {
      this.ensurePermissionSubset(auth, dto.permissions, 'Cannot grant permissions you do not have');
    }

    await this.rejectSignedInExtensionKey(auth, id);

    const updated = await this.apiKeyRepository.update(auth.user.id, id, {
      name: dto.name,
      permissions: dto.permissions,
    });

    if (dto.permissions) {
      this.websocketRepository.clientDisconnect(id);
    }

    const lastUsed = await this.readLastUsedIndex();
    return toApiKeyResponse(updated, lastUsed, {});
  }

  async rotate(auth: AuthDto, id: string): Promise<ApiKeyCreateResponseDto> {
    const existing = await findOrFail(() => this.apiKeyRepository.getById(auth.user.id, id), 'API Key');

    this.ensurePermissionSubset(
      auth,
      existing.permissions as Permission[],
      'Cannot rotate an API Key with permissions you do not have',
    );

    await this.rejectSignedInExtensionKey(auth, id);

    const { plaintext, digest } = this.issueSecret();
    const rotated = await this.apiKeyRepository.update(auth.user.id, id, { key: digest });
    this.websocketRepository.clientDisconnect(id);

    const response = toApiKeyResponse(rotated, await this.readLastUsedIndex(), {});
    return { ...response, secret: plaintext, apiKey: response };
  }

  async delete(auth: AuthDto, id: string): Promise<void> {
    const existing = await this.requireOwnedKey(auth.user.id, id);

    await this.apiKeyRepository.delete(auth.user.id, id);
    this.websocketRepository.clientDisconnect(id);

    await this.recordAccountEvent({
      userId: auth.user.id,
      sessionId: auth.session?.id ?? null,
      action: AccountEventAction.ApiKeyDeleted,
      subject: existing.name,
    });
  }

  async getMine(auth: AuthDto): Promise<ApiKeyResponseDto> {
    if (!auth.apiKey) {
      throw new ForbiddenException('Not authenticated with an API Key');
    }

    return this.getById(auth, auth.apiKey.id);
  }

  async getById(auth: AuthDto, id: string): Promise<ApiKeyResponseDto> {
    const record = await this.requireOwnedKey(auth.user.id, id);
    const [lastUsed, signedIn] = await Promise.all([this.readLastUsedIndex(), this.readSignedInClients(auth)]);
    return toApiKeyResponse(record, lastUsed, signedIn);
  }

  async getAll(auth: AuthDto): Promise<ApiKeyResponseDto[]> {
    const records = await this.apiKeyRepository.getByUserId(auth.user.id);
    const [lastUsed, signedIn] = await Promise.all([this.readLastUsedIndex(), this.readSignedInClients(auth)]);
    return records.map((record) => toApiKeyResponse(record, lastUsed, signedIn));
  }

  private issueSecret(): { plaintext: string; digest: Buffer } {
    const plaintext = this.cryptoRepository.randomBytesAsText(KEY_SECRET_BYTES);
    const digest = this.cryptoRepository.hashSha256(plaintext);
    return { plaintext, digest };
  }

  private ensurePermissionSubset(auth: AuthDto, requested: Permission[], message: string): void {
    if (auth.apiKey && !isGranted({ requested, current: auth.apiKey.permissions })) {
      throw new BadRequestException(message);
    }
  }

  private async requireOwnedKey(userId: string, id: string): Promise<ApiKey> {
    const record = await this.apiKeyRepository.getById(userId, id);
    if (!record) {
      throw new BadRequestException('API Key not found');
    }
    return record;
  }

  private readSignedInClients(auth: AuthDto): Promise<Record<string, string>> {
    return this.apiKeyRepository.getSignedInClients(auth.user.id);
  }

  private async rejectSignedInExtensionKey(auth: AuthDto, id: string): Promise<void> {
    const signedInClients = await this.readSignedInClients(auth);
    if (signedInClients[id]) {
      throw new BadRequestException(SIGNED_IN_KEY_IMMUTABLE_MSG);
    }
  }

  private async readLastUsedIndex(): Promise<Record<string, string>> {
    return (await this.systemMetadataRepository.get(SystemMetadataKey.ApiKeyLastUsed)) ?? {};
  }
}
