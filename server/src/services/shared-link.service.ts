import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { DateTime } from 'luxon';
import { PostgresError } from 'postgres';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { LoginDetails } from 'src/services/auth.service.js';
import type { FrameleafVia } from 'src/utils/frameleaf-sign-in.js';
import type { SharedLinkVisitor } from 'src/utils/shared-link-activity.js';
import { SALT_ROUNDS } from 'src/constants.js';
import { SharedLink } from 'src/database.js';
import { AssetIdErrorReason, AssetIdsResponseDto } from 'src/dtos/asset-ids.response.dto.js';
import { AssetIdsDto } from 'src/dtos/asset.dto.js';
import {
  SHARED_LINK_PASSWORD_MASK,
  SharedLinkCreateDto,
  SharedLinkDirectImageDto,
  SharedLinkEditDto,
  SharedLinkLoginDto,
  SharedLinkPageDto,
  SharedLinkPageResponseDto,
  SharedLinkResponseDto,
  SharedLinkSearchDto,
  type SharedLinkStats,
  SharedLinkUploadResponseDto,
  emptySharedLinkStats,
  isDirectImageLink,
  mapSharedLink,
} from 'src/dtos/shared-link.dto.js';
import { AccountEventAction, AssetFileType, CacheControl, Permission, SharedLinkType } from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { SignInSecurityService } from 'src/services/sign-in-security.service.js';
import { CHILD_PUBLIC_LINK_MESSAGE, isChildAccount } from 'src/utils/account-kind.js';
import { withBasePath } from 'src/utils/base-path.js';
import { sharedViewerCoverScope } from 'src/utils/cover-references.js';
import { FileDownloadResponse } from 'src/utils/file.js';
import { JXL_MIME_TYPE, JXL_VARIANT_FORMAT } from 'src/utils/jxl-variant.js';
import { identityDirectory } from 'src/utils/frameleaf-cloud-gateway.js';
import {
  type HiddenContentQueryOptions,
  LOCKED_NOT_SHARED,
  everyOwnersRules,
  getHiddenContentQueryOptions,
} from 'src/utils/hidden-content.js';
import { getLockedOwnerId } from 'src/utils/locked-visibility.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { OpenGraphTags, findOrFail, getExternalDomain } from 'src/utils/misc.js';
import { getPreferences } from 'src/utils/preferences.js';
import { getSharedLinkToken, requireSharedLinkUnlocked, sharedLinkSecretEqual } from 'src/utils/shared-link.js';

export type DirectImageAddress = { slug: string } | { key: string };

const SHARED_KEY_BYTE_LENGTH = 50;
const BCRYPT_PATTERN = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;
const UUID_PATTERN = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i;
const PG_TIMESTAMP_PATTERN = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d+)?[+-]\d\d(:\d\d)?$/;
const SLUG_UNIQUE_CONSTRAINT = 'shared_link_slug_uq';
const FALLBACK_PREVIEW_IMAGE = '/feature-panel.png';

export const isBcryptHash = (value: string): boolean => BCRYPT_PATTERN.test(value);

const encodeCursor = (cursor: { at: string; id: string }): string =>
  Buffer.from(`${cursor.id}|${cursor.at}`).toString('base64url');

const isValidUtcCalendarParts = (
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): boolean => {
  const probe = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day &&
    probe.getUTCHours() === hour &&
    probe.getUTCMinutes() === minute &&
    probe.getUTCSeconds() === second
  );
};

const decodeCursor = (token: string): { at: string; id: string } => {
  const [id = '', at = ''] = Buffer.from(token, 'base64url').toString().split('|', 2);
  if (!UUID_PATTERN.test(id) || !PG_TIMESTAMP_PATTERN.test(at)) {
    throw new BadRequestException('Invalid cursor');
  }

  const [year, month, day, hour, minute, second] = at.split(/[ :.+-]/).map(Number);
  if (!isValidUtcCalendarParts(year, month, day, hour, minute, second)) {
    throw new BadRequestException('Invalid cursor');
  }

  return { at, id };
};

const stripTrailingSlashes = (input: string): string => {
  let cursor = input.length;
  while (cursor > 0 && input[cursor - 1] === '/') {
    cursor -= 1;
  }
  return input.slice(0, cursor);
};

const buildAbsoluteImageUrl = (base: string | undefined, path: string): string | undefined =>
  base ? new URL(`${stripTrailingSlashes(base)}${path}`).href : undefined;

const getHiddenFilter = (auth: AuthDto): HiddenContentQueryOptions | undefined =>
  auth.hideNsfwAssets ? getHiddenContentQueryOptions(auth) : undefined;

const getVisitorFilter = (auth: AuthDto): HiddenContentQueryOptions => ({
  ...getHiddenFilter(auth),
  ...everyOwnersRules,
});

const withFallbackAlbumCover = (link: SharedLink): SharedLink => {
  if (!link.album) {
    return link;
  }
  return {
    ...link,
    album: {
      ...link.album,
      albumThumbnailAssetId: link.album.albumThumbnailAssetId ?? link.album.assets?.[0]?.id ?? null,
    },
  };
};

@Injectable()
export class SharedLinkService extends BaseService {
  @Inject(SignInSecurityService)
  private signInSecurity!: SignInSecurityService;

  async getAll(auth: AuthDto, { id, albumId }: SharedLinkSearchDto): Promise<SharedLinkResponseDto[]> {
    const filter = getHiddenFilter(auth);
    const query = filter ? { userId: auth.user.id, id, albumId, ...filter } : { userId: auth.user.id, id, albumId };
    const links = await this.sharedLinkRepository.getAll(query);
    const lookupStats = await this.loadStatsLookup(links.map((link) => link.id));

    return Promise.all(
      links.map((link) =>
        this.serializeSharedLink(auth, link, { stripAssetMetadata: false, stats: lookupStats(link.id) }),
      ),
    );
  }

  async getPage(auth: AuthDto, { take, cursor }: SharedLinkPageDto): Promise<SharedLinkPageResponseDto> {
    const after = cursor === undefined ? undefined : decodeCursor(cursor);
    const [links, counts] = await Promise.all([
      this.sharedLinkRepository.getAll({ userId: auth.user.id, ...getHiddenFilter(auth), take, after }),
      this.sharedLinkRepository.getCounts(auth.user.id),
    ]);

    const tail = links.length === take ? links.at(-1) : undefined;
    const lookupStats = await this.loadStatsLookup(links.map((link) => link.id));

    return {
      links: await Promise.all(
        links.map((link) =>
          this.serializeSharedLink(auth, link, { stripAssetMetadata: false, stats: lookupStats(link.id) }),
        ),
      ),
      nextCursor: tail?.cursorAt ? encodeCursor({ at: tail.cursorAt, id: tail.id }) : null,
      albumCount: counts.album,
      individualCount: counts.individual,
    };
  }

  async login(auth: AuthDto, dto: SharedLinkLoginDto, details?: LoginDetails, sessionToken?: string) {
    if (!auth.sharedLink) {
      throw new ForbiddenException();
    }

    const link = await this.loadOrFail(auth.user.id, auth.sharedLink.id, getVisitorFilter(auth));
    const { id, password } = link;

    if (!password) {
      throw new BadRequestException('Shared link is not password protected');
    }

    const isPlaintextLegacy = !isBcryptHash(password);
    await this.signInSecurity.attempt('shared-link', id, details, async (backoff) => {
      const matched = isPlaintextLegacy
        ? sharedLinkSecretEqual(dto.password, password)
        : await this.cryptoRepository.compareBcrypt(dto.password, password);
      if (!matched) {
        await this.signInSecurity.failed(backoff);
        throw new UnauthorizedException('Invalid password');
      }
      await this.signInSecurity.succeeded(backoff);
    });

    const effectiveHash = isPlaintextLegacy
      ? await this.upgradeLegacyPassword(auth, id, password, dto.password)
      : password;

    void this.recordSharedLinkActivity(auth, 'view', {
      address: details?.securityClientIp || details?.clientIp,
      sessionToken,
    });

    const [sharedLink, token] = await Promise.all([
      this.serializeSharedLink(auth, link, { stripAssetMetadata: !link.showExif }),
      getSharedLinkToken(this.cryptoRepository, identityDirectory(this.configRepository), {
        id,
        password: effectiveHash,
      }),
    ]);

    return { sharedLink, token };
  }

  async getMine(auth: AuthDto, authTokens: string[], visitor?: SharedLinkVisitor) {
    if (!auth.sharedLink) {
      throw new ForbiddenException();
    }

    const link = await this.loadOrFail(auth.user.id, auth.sharedLink.id, getVisitorFilter(auth));
    await requireSharedLinkUnlocked(
      this.cryptoRepository,
      () => identityDirectory(this.configRepository),
      link,
      authTokens,
    );

    void this.recordSharedLinkActivity(auth, 'view', visitor);
    return this.serializeSharedLink(auth, link, { stripAssetMetadata: !link.showExif });
  }

  async get(auth: AuthDto, id: string): Promise<SharedLinkResponseDto> {
    const link = await this.loadOrFail(auth.user.id, id, getHiddenFilter(auth));
    const lookupStats = await this.loadStatsLookup([link.id]);
    return this.serializeSharedLink(auth, link, { stripAssetMetadata: false, stats: lookupStats(link.id) });
  }

  async create(auth: AuthDto, dto: SharedLinkCreateDto): Promise<SharedLinkResponseDto> {
    if (isChildAccount(auth.user)) {
      throw new ForbiddenException(CHILD_PUBLIC_LINK_MESSAGE);
    }

    await this.validateCreateTarget(auth, dto);

    try {
      const expiresAt = dto.expiresAt || (dto.useDefaultExpiry ? await this.computeDefaultExpiry(auth) : null);
      const created = await this.sharedLinkRepository.create({
        key: this.cryptoRepository.randomBytes(SHARED_KEY_BYTE_LENGTH),
        userId: auth.user.id,
        type: dto.type,
        albumId: dto.albumId || null,
        assetIds: dto.assetIds,
        description: dto.description || null,
        password: await this.encodePasswordInput(dto.password),
        expiresAt,
        allowUpload: dto.uploadOnly ? true : (dto.allowUpload ?? false),
        allowDownload: dto.uploadOnly || dto.showMetadata === false ? false : (dto.allowDownload ?? true),
        showExif: dto.uploadOnly ? false : (dto.showMetadata ?? true),
        slug: dto.slug || null,
        webSizeOnly: dto.webSizeOnly,
        includeSubAlbums: dto.uploadOnly ? false : dto.includeSubAlbums,
        uploadOnly: dto.uploadOnly,
        askUploaderName: dto.askUploaderName,
        uploadLimit: dto.uploadLimit,
      });

      const hydrated = await this.hydrateAlbumListing(auth, created);
      await this.logLinkAccountEvent(auth, AccountEventAction.SharedLinkCreated, hydrated);

      return this.serializeSharedLink(auth, hydrated, {
        stripAssetMetadata: false,
        stats: emptySharedLinkStats(),
      });
    } catch (error) {
      this.rethrowMappedError(error);
    }
  }

  async update(auth: AuthDto, id: string, dto: SharedLinkEditDto) {
    const filter = getHiddenFilter(auth);
    const existing = await this.loadOrFail(auth.user.id, id, filter);

    const uploadOnly = dto.uploadOnly ?? existing.uploadOnly ?? false;
    if (uploadOnly && existing.type !== SharedLinkType.Album) {
      throw new BadRequestException(`uploadOnly can only be used with type ${SharedLinkType.Album}`);
    }
    if (dto.includeSubAlbums && existing.type !== SharedLinkType.Album) {
      throw new BadRequestException(`includeSubAlbums can only be used with type ${SharedLinkType.Album}`);
    }

    const effectiveShowExif = uploadOnly ? false : (dto.showMetadata ?? existing.showExif);
    const encodedPassword =
      dto.password === SHARED_LINK_PASSWORD_MASK ? undefined : await this.encodePasswordInput(dto.password);

    try {
      const saved = await this.sharedLinkRepository.update({
        id,
        userId: auth.user.id,
        description: dto.description,
        password: encodedPassword,
        expiresAt: dto.expiresAt,
        allowUpload: uploadOnly ? true : dto.allowUpload,
        allowDownload: effectiveShowExif ? dto.allowDownload : false,
        showExif: uploadOnly ? false : dto.showMetadata,
        slug: dto.slug === undefined ? undefined : dto.slug || null,
        webSizeOnly: dto.webSizeOnly,
        includeSubAlbums: uploadOnly ? false : dto.includeSubAlbums,
        uploadOnly: dto.uploadOnly,
        askUploaderName: dto.askUploaderName,
        uploadLimit: dto.uploadLimit,
      });

      const hydrated = filter
        ? await this.loadOrFail(auth.user.id, id, filter)
        : await this.hydrateAlbumListing(auth, saved);
      const lookupStats = await this.loadStatsLookup([id]);
      return this.serializeSharedLink(auth, hydrated, { stripAssetMetadata: false, stats: lookupStats(id) });
    } catch (error) {
      this.rethrowMappedError(error);
    }
  }

  async getUploads(auth: AuthDto, id: string): Promise<SharedLinkUploadResponseDto[]> {
    const link = await this.loadOrFail(auth.user.id, id, getHiddenFilter(auth));
    return this.sharedLinkRepository.getUploads(link.id);
  }

  async remove(auth: AuthDto, id: string): Promise<void> {
    const link = await this.loadOrFail(auth.user.id, id);
    await this.sharedLinkRepository.remove(link.id);
    await this.logLinkAccountEvent(auth, AccountEventAction.SharedLinkRemoved, link);
  }

  async addAssets(auth: AuthDto, id: string, dto: AssetIdsDto): Promise<AssetIdsResponseDto[]> {
    const [visibleLink, unfilteredLink] = await Promise.all([
      this.loadOrFail(auth.user.id, id, getHiddenFilter(auth)),
      this.loadOrFail(auth.user.id, id),
    ]);

    if (visibleLink.type !== SharedLinkType.Individual) {
      throw new BadRequestException('Invalid shared link type');
    }

    const visibleIds = new Set(visibleLink.assets.map((asset) => asset.id));
    const allExistingIds = new Set(unfilteredLink.assets.map((asset) => asset.id));
    const candidateIds = dto.assetIds.filter((assetId) => !allExistingIds.has(assetId));

    const permittedIds = await this.checkAccess({
      auth,
      permission: Permission.AssetShare,
      ids: candidateIds,
    });
    const lockedIds = await this.findLockedAssetIds(auth, [...permittedIds]);

    const outcomes: AssetIdsResponseDto[] = [];
    const queuedForInsert = new Set<string>();

    for (const assetId of dto.assetIds) {
      if (visibleIds.has(assetId) || queuedForInsert.has(assetId)) {
        outcomes.push({ assetId, success: false, error: AssetIdErrorReason.DUPLICATE });
        continue;
      }

      if (allExistingIds.has(assetId) || !permittedIds.has(assetId) || lockedIds.has(assetId)) {
        outcomes.push({ assetId, success: false, error: AssetIdErrorReason.NO_PERMISSION });
        continue;
      }

      queuedForInsert.add(assetId);
      outcomes.push({ assetId, success: true });
    }

    const insertedRows = await this.sharedLinkRepository.addAssets(id, [...queuedForInsert]);
    const insertedSet = new Set(insertedRows.map((row) => row.assetId));

    return outcomes.map((entry) =>
      entry.success && !insertedSet.has(entry.assetId)
        ? { assetId: entry.assetId, success: false, error: AssetIdErrorReason.DUPLICATE }
        : entry,
    );
  }

  async removeAssets(auth: AuthDto, id: string, dto: AssetIdsDto): Promise<AssetIdsResponseDto[]> {
    const link = await this.loadOrFail(auth.user.id, id, getHiddenFilter(auth));
    if (link.type !== SharedLinkType.Individual) {
      throw new BadRequestException('Invalid shared link type');
    }

    const memberIds = new Set(link.assets.map((asset) => asset.id));
    const outcomes: AssetIdsResponseDto[] = dto.assetIds.map((assetId) =>
      memberIds.has(assetId)
        ? { assetId, success: true }
        : { assetId, success: false, error: AssetIdErrorReason.NOT_FOUND },
    );

    const toRemove = outcomes.filter((entry) => entry.success).map((entry) => entry.assetId);
    if (toRemove.length > 0) {
      await this.sharedLinkAssetRepository.remove(id, toRemove);
    }

    return outcomes;
  }

  async getMetadataTags(auth: AuthDto, defaultDomain?: string): Promise<null | OpenGraphTags> {
    if (!auth.sharedLink || auth.sharedLink.password) {
      return null;
    }

    const config = await this.getConfig({ withCache: true });
    const rawLink = await this.loadOrFail(auth.sharedLink.userId, auth.sharedLink.id, getVisitorFilter(auth));
    const base =
      getExternalDomain(config.server, defaultDomain, this.configRepository.getEnv().basePath) ??
      (await this.getPublicUrl(config.server));

    if (auth.sharedLink.uploadOnly) {
      return {
        title: rawLink.album ? rawLink.album.albumName : 'Public Share',
        description: 'Add your photos and videos',
        imageUrl: buildAbsoluteImageUrl(base, FALLBACK_PREVIEW_IMAGE),
      };
    }

    const sanitizedLink = await this.enforceCoverPrivacy(auth, withFallbackAlbumCover(rawLink));
    const coverAssetId = sanitizedLink.album ? sanitizedLink.album.albumThumbnailAssetId : sanitizedLink.assets[0]?.id;
    const totalAssets =
      sanitizedLink.assets.length > 0 ? sanitizedLink.assets.length : sanitizedLink.album?.assets?.length || 0;
    const imagePath = coverAssetId
      ? `/api/assets/${coverAssetId}/thumbnail?key=${sanitizedLink.key.toString('base64url')}`
      : FALLBACK_PREVIEW_IMAGE;

    return {
      title: sanitizedLink.album ? sanitizedLink.album.albumName : 'Public Share',
      description: sanitizedLink.description || `${totalAssets} shared photos & videos`,
      imageUrl: buildAbsoluteImageUrl(base, imagePath),
    };
  }

  async getDirectImage(
    address: DirectImageAddress,
    dto: SharedLinkDirectImageDto,
    via: FrameleafVia | null = null,
    negotiation?: { acceptsJxl?: boolean },
  ): Promise<FileDownloadResponse> {
    const rejectNotFound = () => new NotFoundException('Image not found');

    const candidate = await this.lookupDirectLink(address);
    if (!candidate?.user || candidate.password || !candidate.allowDownload) {
      throw rejectNotFound();
    }

    const link = await this.sharedLinkRepository.get(candidate.userId, candidate.id);
    if (!link || !isDirectImageLink(link)) {
      throw rejectNotFound();
    }

    const [asset] = link.assets;
    const [hiddenSet, printBacks] = await Promise.all([
      this.assetRepository.getHiddenContentAssetIds([asset.id], everyOwnersRules),
      this.accessRepository.asset.checkPrintBacks(new Set([asset.id])),
    ]);
    if (hiddenSet.has(asset.id) || printBacks.has(asset.id)) {
      throw rejectNotFound();
    }

    const useFullSize = dto.size === 'fullsize' && !candidate.webSizeOnly && (await this.canServeFullSize(via));
    const fullSizeFile = useFullSize
      ? await this.assetRepository.getForThumbnail(asset.id, AssetFileType.FullSize, true)
      : undefined;
    const chosenFile = fullSizeFile?.path
      ? fullSizeFile
      : await this.assetRepository.getForThumbnail(asset.id, AssetFileType.Preview, true);

    if (!chosenFile.path) {
      throw rejectNotFound();
    }

    let servePath = chosenFile.path;
    let serveContentType = mimeTypes.lookup(chosenFile.path);
    let serveExt = '.jpg';
    const isPreview = !fullSizeFile?.path;
    if (isPreview && negotiation?.acceptsJxl) {
      const config = await this.getConfig({ withCache: true });
      if (config.image.preview.jxlVariant) {
        const variant = await this.assetFileRepository.getVariantByAssetFilePath(chosenFile.path, JXL_VARIANT_FORMAT);
        if (variant?.path && (await this.storageRepository.checkFileExists(variant.path))) {
          servePath = variant.path;
          serveContentType = JXL_MIME_TYPE;
          serveExt = '.jxl';
        }
      }
    }

    const lease = await this.metadataRepository.acquireLocationFreeOriginal(servePath).catch(() => {
      throw rejectNotFound();
    });

    return new FileDownloadResponse({
      path: lease.path,
      release: lease.release,
      fileName: `${asset.id}${fullSizeFile?.path ? '_fullsize' : ''}${serveExt}`,
      contentType: serveContentType,
      cacheControl: CacheControl.None,
      vary: isPreview ? 'Accept' : undefined,
    });
  }

  private async validateCreateTarget(auth: AuthDto, dto: SharedLinkCreateDto): Promise<void> {
    if (dto.type === SharedLinkType.Album) {
      if (!dto.albumId) {
        throw new BadRequestException('Invalid albumId');
      }
      await this.requireAccess({ auth, permission: Permission.AlbumShare, ids: [dto.albumId] });
      return;
    }

    if (dto.type === SharedLinkType.Individual) {
      if (!dto.assetIds || dto.assetIds.length === 0) {
        throw new BadRequestException('Invalid assetIds');
      }
      await this.requireAccess({ auth, permission: Permission.AssetShare, ids: dto.assetIds });
      const lockedIds = await this.findLockedAssetIds(auth, dto.assetIds);
      if (lockedIds.size > 0) {
        throw new BadRequestException({
          message: 'Locked media cannot be put in a shared link',
          code: LOCKED_NOT_SHARED,
        });
      }
    }
  }

  private async computeDefaultExpiry(auth: AuthDto): Promise<Date | null> {
    const userPrefs = getPreferences(await this.userRepository.getMetadata(auth.user.id));
    const days =
      userPrefs.sharedLinks.defaultExpiryDays ??
      (await this.getConfig({ withCache: true })).sharedLinks.defaultExpiryDays;
    return days ? DateTime.now().plus({ days }).toJSDate() : null;
  }

  private rethrowMappedError(error: unknown): never {
    if ((error as PostgresError).constraint_name === SLUG_UNIQUE_CONSTRAINT) {
      this.logger.debug('Shared link with this slug already exists');
      throw new BadRequestException('Shared link slug is already in use');
    }
    throw error;
  }

  private logLinkAccountEvent(auth: AuthDto, action: AccountEventAction, link: SharedLink) {
    return this.recordAccountEvent({
      userId: auth.user.id,
      sessionId: auth.session?.id ?? null,
      action,
      subject: link.album?.albumName || link.description || 'Shared link',
      detail: link.type,
    });
  }

  private async loadStatsLookup(ids: string[]): Promise<(id: string) => SharedLinkStats> {
    const activityRows = await this.sharedLinkRepository.getActivity(ids);
    const byId = new Map(activityRows.map((row) => [row.sharedLinkId, row]));

    return (id: string) => {
      const row = byId.get(id);
      if (!row) {
        return emptySharedLinkStats();
      }
      return {
        viewCount: row.viewCount,
        downloadCount: row.downloadCount,
        lastViewedAt: row.lastViewedAt,
        lastDownloadedAt: row.lastDownloadedAt,
      };
    };
  }

  private loadOrFail(userId: string, id: string, options?: HiddenContentQueryOptions) {
    return findOrFail(
      () => (options ? this.sharedLinkRepository.get(userId, id, options) : this.sharedLinkRepository.get(userId, id)),
      'Shared link',
    );
  }

  /** Locked items, and those a Locked rule hides (FL-2513): a link shows neither, so it takes neither. */
  private async findLockedAssetIds(auth: AuthDto, assetIds: string[]): Promise<Set<string>> {
    if (assetIds.length === 0) {
      return new Set();
    }
    const [locked, hidden] = await Promise.all([
      auth.session?.hasElevatedPermission ? this.assetRepository.getLockedAssetIds(assetIds) : new Set<string>(),
      this.assetRepository.getHiddenContentAssetIds(assetIds, everyOwnersRules),
    ]);
    return new Set([...(locked ?? []), ...(hidden ?? [])]);
  }

  private async lookupDirectLink(address: DirectImageAddress) {
    if ('slug' in address) {
      return this.sharedLinkRepository.getBySlug(address.slug);
    }

    const decodedKey = Buffer.from(address.key, 'base64url');
    if (decodedKey.length !== SHARED_KEY_BYTE_LENGTH || decodedKey.toString('base64url') !== address.key) {
      return;
    }

    return this.sharedLinkRepository.getByKey(decodedKey);
  }

  private async canServeFullSize(via: FrameleafVia | null): Promise<boolean> {
    if (via !== 'relay') {
      return true;
    }
    const { frameleafCloud } = await this.getConfig({ withCache: true });
    return frameleafCloud.remoteAccess.allowOriginalsOverRelay;
  }

  private async encodePasswordInput(password: string | null | undefined): Promise<string | null | undefined> {
    if (password === undefined) {
      return undefined;
    }
    return password ? this.cryptoRepository.hashBcrypt(password, SALT_ROUNDS) : null;
  }

  private async upgradeLegacyPassword(auth: AuthDto, id: string, legacy: string, candidate: string): Promise<string> {
    const newHash = await this.cryptoRepository.hashBcrypt(candidate, SALT_ROUNDS);
    const replaced = await this.sharedLinkRepository.replaceLegacyPassword(id, legacy, newHash);
    if (replaced) {
      return newHash;
    }

    const latest = (await this.loadOrFail(auth.user.id, id, getHiddenFilter(auth))).password;
    if (latest && isBcryptHash(latest) && (await this.cryptoRepository.compareBcrypt(candidate, latest))) {
      return latest;
    }
    throw new UnauthorizedException('Invalid password');
  }

  private async hydrateAlbumListing(auth: AuthDto, link: SharedLink): Promise<SharedLink> {
    if (link.type !== SharedLinkType.Album || link.album) {
      return link;
    }

    const [listed] = await this.sharedLinkRepository.getAll({
      userId: auth.user.id,
      id: link.id,
      ...getHiddenFilter(auth),
    });

    if (!listed) {
      return link;
    }

    return {
      ...link,
      album: listed.album,
      assetCount: listed.assetCount,
      coverAssets: listed.coverAssets,
    };
  }

  private async serializeSharedLink(
    auth: AuthDto,
    link: SharedLink,
    options: { stripAssetMetadata: boolean; stats?: SharedLinkStats },
  ): Promise<SharedLinkResponseDto> {
    let prepared = await this.enforceCoverPrivacy(auth, link);

    if (
      auth.sharedLink &&
      prepared.type === SharedLinkType.Album &&
      prepared.includeSubAlbums &&
      !prepared.uploadOnly &&
      prepared.albumId
    ) {
      const visitorOpts = getVisitorFilter(auth);
      const subAlbums = await this.sharedLinkRepository.getSubAlbums(prepared.albumId, prepared.userId, visitorOpts);
      const coverRequests = subAlbums.flatMap(({ id, albumThumbnailAssetId }) =>
        albumThumbnailAssetId ? [{ albumId: id, coverId: albumThumbnailAssetId }] : [],
      );
      const resolvedCovers = await this.albumRepository.getSharedViewerCovers(
        coverRequests,
        sharedViewerCoverScope(auth),
        visitorOpts,
      );

      prepared = {
        ...prepared,
        subAlbums: subAlbums.map((sub) => ({
          ...sub,
          albumThumbnailAssetId: resolvedCovers.get(sub.id) ?? null,
        })),
      };
    }

    return mapSharedLink(prepared, {
      ...options,
      visitor: Boolean(auth.sharedLink),
      externalDomain: await this.resolveExternalDomain(),
    });
  }

  private async resolveExternalDomain(): Promise<string> {
    const { server } = await this.getConfig({ withCache: true });
    return withBasePath(server.externalDomain, this.configRepository.getEnv().basePath);
  }

  private async enforceCoverPrivacy(auth: AuthDto, link: SharedLink): Promise<SharedLink> {
    const album = link.album;
    const coverId = album?.albumThumbnailAssetId;
    if (!coverId) {
      return link;
    }

    if (auth.sharedLink || (album.owner && album.owner.id !== auth.user.id)) {
      const covers = await this.albumRepository.getSharedViewerCovers(
        [{ albumId: album.id, coverId }],
        sharedViewerCoverScope(auth),
        getVisitorFilter(auth),
      );
      return { ...link, album: { ...album, albumThumbnailAssetId: covers.get(album.id) ?? null } };
    }

    const lockedOwners = (await this.assetRepository?.getLockedAssetOwners([coverId])) ?? new Map<string, string>();
    if (lockedOwners.has(coverId)) {
      const elevatedOwnerId = getLockedOwnerId(auth);
      if (elevatedOwnerId !== auth.user.id || lockedOwners.get(coverId) !== auth.user.id) {
        return { ...link, album: { ...album, albumThumbnailAssetId: null } };
      }
    }

    if (!auth.hideNsfwAssets) {
      return link;
    }

    const hiddenIds =
      (await this.assetRepository.getHiddenContentAssetIds([coverId], getVisitorFilter(auth))) ?? new Set<string>();
    return hiddenIds.has(coverId) ? { ...link, album: { ...album, albumThumbnailAssetId: null } } : link;
  }
}
