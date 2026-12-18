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
import { FileDownloadResponse } from 'src/utils/file.js';
import { identityDirectory } from 'src/utils/frameleaf-cloud-gateway.js';
import {
  type HiddenContentQueryOptions,
  everyOwnersRules,
  getHiddenContentQueryOptions,
} from 'src/utils/hidden-content.js';
import { getLockedOwnerId } from 'src/utils/locked-visibility.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { OpenGraphTags, findOrFail, getExternalDomain } from 'src/utils/misc.js';
import { getPreferences } from 'src/utils/preferences.js';
import { getSharedLinkToken, requireSharedLinkUnlocked, sharedLinkSecretEqual } from 'src/utils/shared-link.js';

/** FL-788: how a direct image address names its link (`/direct/s/<slug>.jpg` or `/direct/key/<key>.jpg`). */
export type DirectImageAddress = { slug: string } | { key: string };

/** A bcrypt hash as stored for a shared-link password (FL-161); anything else is a legacy plaintext value. */
const BCRYPT_HASH = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;
export const isBcryptHash = (value: string) => BCRYPT_HASH.test(value);

/**
 * FL-161: shared-link passwords are stored as bcrypt hashes (migration 2100000000660 hashed the
 * plaintext ones already saved). A password that is still plaintext (a row written before the
 * migration ran) is compared in constant time and hashed on its first correct use, so every link
 * keeps working. The password is never returned: responses carry a fixed mask, and an edit that sends
 * the mask back leaves the password unchanged. The unlock token kept in the viewer's cookie is an HMAC
 * of the link and its stored hash under this server's own key, which lives in the identity directory
 * and not in the database: a leaked token reveals nothing about the password, and a database dump alone
 * cannot produce a token. (The identity directory sits on the media volume with the database backups,
 * so a copy of that volume carries both.) Tokens are compared in constant time.
 */
/** FL-1795: where a page of links ended: the last link's stored creation time, in full, and its id. */
const encodePageCursor = ({ at, id }: { at: string; id: string }) => Buffer.from(`${id}|${at}`).toString('base64url');

const decodePageCursor = (cursor: string): { at: string; id: string } => {
  const [id, at] = Buffer.from(cursor, 'base64url').toString().split('|', 2);
  if (
    !/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id ?? '') ||
    !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d+)?[+-]\d\d(:\d\d)?$/.test(at ?? '')
  ) {
    throw new BadRequestException('Invalid cursor');
  }
  // A time that cannot exist (month 13, February 30) would reach Postgres and fail there.
  const [year, month, day, hour, minute, second] = at.split(/[ :.+-]/).map(Number);
  const time = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    time.getUTCFullYear() !== year ||
    time.getUTCMonth() !== month - 1 ||
    time.getUTCDate() !== day ||
    time.getUTCHours() !== hour ||
    time.getUTCMinutes() !== minute ||
    time.getUTCSeconds() !== second
  ) {
    throw new BadRequestException('Invalid cursor');
  }
  return { at, id };
};

@Injectable()
export class SharedLinkService extends BaseService {
  @Inject(SignInSecurityService)
  private signInSecurity!: SignInSecurityService;

  async getAll(auth: AuthDto, { id, albumId }: SharedLinkSearchDto): Promise<SharedLinkResponseDto[]> {
    const searchOptions = { userId: auth.user.id, id, albumId };
    const nsfwOptions = this.nsfwOptions(auth);
    const links = await this.sharedLinkRepository.getAll(
      nsfwOptions ? { ...searchOptions, ...nsfwOptions } : searchOptions,
    );
    const stats = await this.statsOf(links.map(({ id }) => id));
    return Promise.all(
      links.map((link) => this.mapSharedLink(auth, link, { stripAssetMetadata: false, stats: stats(link.id) })),
    );
  }

  /**
   * FL-1795: the list a page at a time, newest first, with how many links there are of each type so a
   * client can count them without reading them all.
   */
  async getPage(auth: AuthDto, { take, cursor }: SharedLinkPageDto): Promise<SharedLinkPageResponseDto> {
    const after = cursor === undefined ? undefined : decodePageCursor(cursor);
    const [links, counts] = await Promise.all([
      this.sharedLinkRepository.getAll({ userId: auth.user.id, ...this.nsfwOptions(auth), take, after }),
      this.sharedLinkRepository.getCounts(auth.user.id),
    ]);
    const last = links.length === take ? links.at(-1) : undefined;
    // FL-915: the totals of the whole page in one read
    const stats = await this.statsOf(links.map(({ id }) => id));
    return {
      links: await Promise.all(
        links.map((link) => this.mapSharedLink(auth, link, { stripAssetMetadata: false, stats: stats(link.id) })),
      ),
      nextCursor: last?.cursorAt ? encodePageCursor({ at: last.cursorAt, id: last.id }) : null,
      albumCount: counts.album,
      individualCount: counts.individual,
    };
  }

  async login(auth: AuthDto, dto: SharedLinkLoginDto, details?: LoginDetails, sessionToken?: string) {
    if (!auth.sharedLink) {
      throw new ForbiddenException();
    }

    const sharedLink = await this.findOrFail(auth.user.id, auth.sharedLink.id, this.visitorOptions(auth));
    const { id, password } = sharedLink;

    if (!password) {
      throw new BadRequestException('Shared link is not password protected');
    }

    const legacy = !isBcryptHash(password);
    await this.signInSecurity.attempt('shared-link', id, details, async (backoff) => {
      const valid = legacy
        ? sharedLinkSecretEqual(dto.password, password)
        : await this.cryptoRepository.compareBcrypt(dto.password, password);
      if (!valid) {
        await this.signInSecurity.failed(backoff);
        throw new UnauthorizedException('Invalid password');
      }
      await this.signInSecurity.succeeded(backoff);
    });
    const stored = legacy ? await this.hashLegacyPassword(auth, id, password, dto.password) : password;
    // FL-915: a link with a password is opened when the password is given; not waited for
    void this.recordSharedLinkActivity(auth, 'view', {
      address: details?.securityClientIp || details?.clientIp,
      sessionToken,
    });

    return {
      sharedLink: await this.mapSharedLink(auth, sharedLink, { stripAssetMetadata: !sharedLink.showExif }),
      token: await getSharedLinkToken(this.cryptoRepository, identityDirectory(this.configRepository), {
        id,
        password: stored,
      }),
    };
  }

  async getMine(auth: AuthDto, authTokens: string[], visitor?: SharedLinkVisitor) {
    if (!auth.sharedLink) {
      throw new ForbiddenException();
    }

    const sharedLink = await this.findOrFail(auth.user.id, auth.sharedLink.id, this.visitorOptions(auth));
    await requireSharedLinkUnlocked(
      this.cryptoRepository,
      () => identityDirectory(this.configRepository),
      sharedLink,
      authTokens,
    );
    // FL-915: this is the read a shared page makes when it opens; not waited for
    void this.recordSharedLinkActivity(auth, 'view', visitor);

    return this.mapSharedLink(auth, sharedLink, { stripAssetMetadata: !sharedLink.showExif });
  }

  async get(auth: AuthDto, id: string): Promise<SharedLinkResponseDto> {
    const sharedLink = await this.findOrFail(auth.user.id, id, this.nsfwOptions(auth));
    const stats = await this.statsOf([sharedLink.id]);
    return this.mapSharedLink(auth, sharedLink, { stripAssetMetadata: false, stats: stats(sharedLink.id) });
  }

  async create(auth: AuthDto, dto: SharedLinkCreateDto): Promise<SharedLinkResponseDto> {
    // FL-814: a child shares inside the household (albums, partners who are guardians), never by public link
    if (isChildAccount(auth.user)) {
      throw new ForbiddenException(CHILD_PUBLIC_LINK_MESSAGE);
    }
    switch (dto.type) {
      case SharedLinkType.Album: {
        if (!dto.albumId) {
          throw new BadRequestException('Invalid albumId');
        }
        await this.requireAccess({ auth, permission: Permission.AlbumShare, ids: [dto.albumId] });
        break;
      }

      case SharedLinkType.Individual: {
        if (!dto.assetIds || dto.assetIds.length === 0) {
          throw new BadRequestException('Invalid assetIds');
        }

        await this.requireAccess({ auth, permission: Permission.AssetShare, ids: dto.assetIds });
        await this.requireUnlockedAssets(auth, dto.assetIds);

        break;
      }
    }

    try {
      const sharedLink = await this.sharedLinkRepository.create({
        key: this.cryptoRepository.randomBytes(50),
        userId: auth.user.id,
        type: dto.type,
        albumId: dto.albumId || null,
        assetIds: dto.assetIds,
        description: dto.description || null,
        password: await this.hashPassword(dto.password),
        expiresAt: dto.expiresAt || (dto.useDefaultExpiry ? await this.defaultExpiresAt(auth) : null),
        // FL-887: an upload-only link takes uploads and never hands anything out. Any other link takes them only when asked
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

      const listed = await this.withAlbumListing(auth, sharedLink);
      await this.recordSharedLink(auth, AccountEventAction.SharedLinkCreated, listed);
      return this.mapSharedLink(auth, listed, {
        stripAssetMetadata: false,
        stats: emptySharedLinkStats(),
      });
    } catch (error) {
      this.handleError(error);
    }
  }

  /**
   * FL-922: when a new link that asks for the default expiry ends: the creator's own default wins over the
   * administrator's; with neither, it never expires.
   */
  private async defaultExpiresAt(auth: AuthDto): Promise<Date | null> {
    const days =
      getPreferences(await this.userRepository.getMetadata(auth.user.id)).sharedLinks.defaultExpiryDays ??
      (await this.getConfig({ withCache: true })).sharedLinks.defaultExpiryDays;
    return days ? DateTime.now().plus({ days }).toJSDate() : null;
  }

  private handleError(error: unknown): never {
    if ((error as PostgresError).constraint_name === 'shared_link_slug_uq') {
      this.logger.debug('Shared link with this slug already exists');
      // Slugs are unique across the server, so the owner may not see the link that holds it; a clear
      // message lets the form say "Already used by another link." (FL-83 AL-26).
      throw new BadRequestException('Shared link slug is already in use');
    }
    throw error;
  }

  async update(auth: AuthDto, id: string, dto: SharedLinkEditDto) {
    const nsfwOptions = this.nsfwOptions(auth);
    const existing = await this.findOrFail(auth.user.id, id, nsfwOptions);
    const uploadOnly = dto.uploadOnly ?? existing.uploadOnly ?? false;
    if (uploadOnly && existing.type !== SharedLinkType.Album) {
      throw new BadRequestException(`uploadOnly can only be used with type ${SharedLinkType.Album}`);
    }
    if (dto.includeSubAlbums && existing.type !== SharedLinkType.Album) {
      throw new BadRequestException(`includeSubAlbums can only be used with type ${SharedLinkType.Album}`);
    }
    // As in create: a link that hides metadata never allows downloads, since a download carries the metadata.
    // FL-887: an upload-only link takes uploads and never hands anything out.
    const showExif = uploadOnly ? false : (dto.showMetadata ?? existing.showExif);
    try {
      const updatedSharedLink = await this.sharedLinkRepository.update({
        id,
        userId: auth.user.id,
        description: dto.description,
        // the mask a response carries means "unchanged"
        password: dto.password === SHARED_LINK_PASSWORD_MASK ? undefined : await this.hashPassword(dto.password),
        expiresAt: dto.expiresAt,
        allowUpload: uploadOnly ? true : dto.allowUpload,
        allowDownload: showExif ? dto.allowDownload : false,
        showExif: uploadOnly ? false : dto.showMetadata,
        slug: dto.slug === undefined ? undefined : dto.slug || null,
        webSizeOnly: dto.webSizeOnly,
        includeSubAlbums: uploadOnly ? false : dto.includeSubAlbums,
        uploadOnly: dto.uploadOnly,
        askUploaderName: dto.askUploaderName,
        uploadLimit: dto.uploadLimit,
      });
      const sharedLink = nsfwOptions
        ? await this.findOrFail(auth.user.id, id, nsfwOptions)
        : await this.withAlbumListing(auth, updatedSharedLink);
      // FL-915: an edit keeps the link's totals, and answers with them
      const stats = await this.statsOf([id]);
      return this.mapSharedLink(auth, sharedLink, { stripAssetMetadata: false, stats: stats(id) });
    } catch (error) {
      this.handleError(error);
    }
  }

  /** FL-887: what visitors added through the owner's link, newest first, with the names they gave. */
  async getUploads(auth: AuthDto, id: string): Promise<SharedLinkUploadResponseDto[]> {
    const sharedLink = await this.findOrFail(auth.user.id, id, this.nsfwOptions(auth));
    return this.sharedLinkRepository.getUploads(sharedLink.id);
  }

  async remove(auth: AuthDto, id: string): Promise<void> {
    const sharedLink = await this.findOrFail(auth.user.id, id);
    await this.sharedLinkRepository.remove(sharedLink.id);
    await this.recordSharedLink(auth, AccountEventAction.SharedLinkRemoved, sharedLink);
  }

  /** FL-808: the album name or description and the link type; never its key, password or slug. */
  private recordSharedLink(auth: AuthDto, action: AccountEventAction, sharedLink: SharedLink) {
    return this.recordAccountEvent({
      userId: auth.user.id,
      sessionId: auth.session?.id ?? null,
      action,
      subject: sharedLink.album?.albumName || sharedLink.description || 'Shared link',
      detail: sharedLink.type,
    });
  }

  /**
   * FL-915: the view and download totals of these links, read together. A link nobody has opened has no
   * row and answers with zeros.
   */
  private async statsOf(ids: string[]): Promise<(id: string) => SharedLinkStats> {
    const rows = new Map((await this.sharedLinkRepository.getActivity(ids)).map((row) => [row.sharedLinkId, row]));
    return (id) => {
      const row = rows.get(id);
      return row
        ? {
            viewCount: row.viewCount,
            downloadCount: row.downloadCount,
            lastViewedAt: row.lastViewedAt,
            lastDownloadedAt: row.lastDownloadedAt,
          }
        : emptySharedLinkStats();
    };
  }

  // TODO: replace `userId` with permissions and access control checks
  private findOrFail(userId: string, id: string, options?: HiddenContentQueryOptions) {
    return findOrFail(
      () => (options ? this.sharedLinkRepository.get(userId, id, options) : this.sharedLinkRepository.get(userId, id)),
      'Shared link',
    );
  }

  /**
   * A shared link never carries Locked media (owner decision, September 22, 2026). `Permission.AssetShare`
   * lets an elevated owner's Locked items through so they can go into albums, so a link has to refuse
   * them itself. Only an elevated session can get this far with Locked items, so only then is the
   * database asked.
   */
  private async lockedAssetIds(auth: AuthDto, assetIds: string[]): Promise<Set<string>> {
    if (!auth.session?.hasElevatedPermission || assetIds.length === 0) {
      return new Set();
    }

    return this.assetRepository.getLockedAssetIds(assetIds);
  }

  private async requireUnlockedAssets(auth: AuthDto, assetIds: string[]): Promise<void> {
    const lockedAssetIds = await this.lockedAssetIds(auth, assetIds);
    if (lockedAssetIds.size > 0) {
      throw new BadRequestException('Locked media cannot be put in a shared link');
    }
  }

  async addAssets(auth: AuthDto, id: string, dto: AssetIdsDto): Promise<AssetIdsResponseDto[]> {
    const [sharedLink, rawSharedLink] = await Promise.all([
      this.findOrFail(auth.user.id, id, this.nsfwOptions(auth)),
      this.findOrFail(auth.user.id, id),
    ]);
    if (sharedLink.type !== SharedLinkType.Individual) {
      throw new BadRequestException('Invalid shared link type');
    }

    const existingAssetIds = new Set(sharedLink.assets.map((asset) => asset.id));
    const rawExistingAssetIds = new Set(rawSharedLink.assets.map((asset) => asset.id));
    const notPresentAssetIds = dto.assetIds.filter((assetId) => !rawExistingAssetIds.has(assetId));
    const allowedAssetIds = await this.checkAccess({
      auth,
      permission: Permission.AssetShare,
      ids: notPresentAssetIds,
    });
    const lockedAssetIds = await this.lockedAssetIds(auth, [...allowedAssetIds]);

    const results: AssetIdsResponseDto[] = [];
    const added = new Set<string>();
    for (const assetId of dto.assetIds) {
      // an id repeated in one request is added once; the repeat reports as already in the link
      const hasAsset = existingAssetIds.has(assetId) || added.has(assetId);
      if (hasAsset) {
        results.push({ assetId, success: false, error: AssetIdErrorReason.DUPLICATE });
        continue;
      }

      if (rawExistingAssetIds.has(assetId)) {
        results.push({ assetId, success: false, error: AssetIdErrorReason.NO_PERMISSION });
        continue;
      }

      const hasAccess = allowedAssetIds.has(assetId) && !lockedAssetIds.has(assetId);
      if (!hasAccess) {
        results.push({ assetId, success: false, error: AssetIdErrorReason.NO_PERMISSION });
        continue;
      }

      added.add(assetId);
      results.push({ assetId, success: true });
    }

    // Only the new rows are written: rewriting the whole link from this earlier read could undo an edit
    // (a new password, expiry or slug) saved while the assets were being checked.
    const inserted = new Set((await this.sharedLinkRepository.addAssets(id, [...added])).map(({ assetId }) => assetId));

    // another request may have added an item between this one's read and its insert: that one is a duplicate too
    return results.map((result) =>
      result.success && !inserted.has(result.assetId)
        ? { assetId: result.assetId, success: false, error: AssetIdErrorReason.DUPLICATE }
        : result,
    );
  }

  async removeAssets(auth: AuthDto, id: string, dto: AssetIdsDto): Promise<AssetIdsResponseDto[]> {
    const sharedLink = await this.findOrFail(auth.user.id, id, this.nsfwOptions(auth));

    if (sharedLink.type !== SharedLinkType.Individual) {
      throw new BadRequestException('Invalid shared link type');
    }

    const existingAssetIds = new Set(sharedLink.assets.map((asset) => asset.id));

    const results: AssetIdsResponseDto[] = [];
    for (const assetId of dto.assetIds) {
      if (!existingAssetIds.has(assetId)) {
        results.push({ assetId, success: false, error: AssetIdErrorReason.NOT_FOUND });
        continue;
      }

      results.push({ assetId, success: true });
    }

    const removedAssetIds = results.filter(({ success }) => success).map(({ assetId }) => assetId);
    if (removedAssetIds.length > 0) {
      await this.sharedLinkAssetRepository.remove(id, removedAssetIds);
    }

    return results;
  }

  async getMetadataTags(auth: AuthDto, defaultDomain?: string): Promise<null | OpenGraphTags> {
    if (!auth.sharedLink || auth.sharedLink.password) {
      return null;
    }

    const trimTrailingSlashes = (value: string) => {
      let end = value.length;
      while (end > 0 && value[end - 1] === '/') {
        end -= 1;
      }
      return value.slice(0, end);
    };

    const config = await this.getConfig({ withCache: true });
    // FL-887: an upload-only link's preview names the album and shows nothing from it
    if (auth.sharedLink.uploadOnly) {
      const link = await this.findOrFail(auth.sharedLink.userId, auth.sharedLink.id, this.visitorOptions(auth));
      const base =
        getExternalDomain(config.server, defaultDomain, this.configRepository.getEnv().basePath) ??
        (await this.getPublicUrl(config.server));
      return {
        title: link.album ? link.album.albumName : 'Public Share',
        description: 'Add your photos and videos',
        imageUrl: base ? new URL(`${trimTrailingSlashes(base)}/feature-panel.png`).href : undefined,
      };
    }

    const sharedLink = await this.applyNsfwPrivacy(
      auth,
      await this.findOrFail(auth.sharedLink.userId, auth.sharedLink.id, this.visitorOptions(auth)),
    );
    const assetId =
      sharedLink.album?.albumThumbnailAssetId || sharedLink.album?.assets?.[0]?.id || sharedLink.assets[0]?.id;
    const assetCount = sharedLink.assets.length > 0 ? sharedLink.assets.length : sharedLink.album?.assets?.length || 0;
    const imagePath = assetId
      ? `/api/assets/${assetId}/thumbnail?key=${sharedLink.key.toString('base64url')}`
      : '/feature-panel.png';

    // FL-190: the image needs an absolute address; without one the tag is left out, never pointed at
    // another project's host.
    const base =
      getExternalDomain(config.server, defaultDomain, this.configRepository.getEnv().basePath) ??
      (await this.getPublicUrl(config.server));

    return {
      title: sharedLink.album ? sharedLink.album.albumName : 'Public Share',
      description: sharedLink.description || `${assetCount} shared photos & videos`,
      // FL-962: joined, not resolved, so a base path in the address is kept
      imageUrl: base ? new URL(`${trimTrailingSlashes(base)}${imagePath}`).href : undefined,
    };
  }

  /**
   * FL-788: the photo of a link to exactly one photo, as an image file anyone holding the address can
   * embed. Every refusal is the same 404, so the address says nothing about why a link stopped serving:
   * a password, an expiry, downloads turned off, more than one item, a video, a removed link, or an item
   * now Locked or hidden by its owner's rules. The link is read afresh on every request, so turning any
   * of those on (or removing the link) stops the image at once; only a cache that already holds it keeps
   * it, for at most the hour the response allows. The file is always handed out without its location
   * (previews carry no metadata; a full-size copy is checked and cleaned like a link's playback), and the
   * full-size copy is served only where full-resolution files may go (FL-161).
   */
  async getDirectImage(
    address: DirectImageAddress,
    dto: SharedLinkDirectImageDto,
    via: FrameleafVia | null = null,
  ): Promise<FileDownloadResponse> {
    const notFound = () => new NotFoundException('Image not found');

    const found = await this.findDirectLink(address);
    if (!found?.user || found.password || !found.allowDownload) {
      throw notFound();
    }

    const sharedLink = await this.sharedLinkRepository.get(found.userId, found.id);
    if (!sharedLink || !isDirectImageLink(sharedLink)) {
      throw notFound();
    }

    const [asset] = sharedLink.assets;
    const hidden = await this.assetRepository.getHiddenContentAssetIds([asset.id], everyOwnersRules);
    if (hidden.has(asset.id)) {
      throw notFound();
    }

    // FL-826: a link limited to web size never hands out the full-size copy
    const wantsFullSize = dto.size === 'fullsize' && !found.webSizeOnly && (await this.fullSizeAllowed(via));
    const fullSize = wantsFullSize
      ? await this.assetRepository.getForThumbnail(asset.id, AssetFileType.FullSize, true)
      : undefined;
    // a full-size copy that was never generated (or is turned off) is answered with the preview
    const file = fullSize?.path
      ? fullSize
      : await this.assetRepository.getForThumbnail(asset.id, AssetFileType.Preview, true);
    if (!file.path) {
      throw notFound();
    }

    const lease = await this.metadataRepository.acquireLocationFreeOriginal(file.path).catch(() => {
      throw notFound();
    });
    return new FileDownloadResponse({
      path: lease.path,
      release: lease.release,
      fileName: `${asset.id}${fullSize?.path ? '_fullsize' : ''}.jpg`,
      contentType: mimeTypes.lookup(file.path),
      // the caller sets the public, hour-long cache header itself (see the controller)
      cacheControl: CacheControl.None,
      // no viewer: `null` would let an anonymous request use any loaded key on an item sealed since the check above
    });
  }

  /**
   * A direct image address names its link either by slug or by key, never one standing in for the other
   * (see `sharedLinkDirectPath`).
   */
  private async findDirectLink(address: DirectImageAddress) {
    if ('slug' in address) {
      return this.sharedLinkRepository.getBySlug(address.slug);
    }
    const key = Buffer.from(address.key, 'base64url');
    // only a well-formed key (50 random bytes, see create) is looked up
    if (key.length !== 50 || key.toString('base64url') !== address.key) {
      return;
    }
    return this.sharedLinkRepository.getByKey(key);
  }

  /** FL-161: whether full-resolution files may go to a request that arrived this way. */
  private async fullSizeAllowed(via: FrameleafVia | null): Promise<boolean> {
    if (via !== 'relay') {
      return true;
    }
    const { frameleafCloud } = await this.getConfig({ withCache: true });
    return frameleafCloud.remoteAccess.allowOriginalsOverRelay;
  }

  /** `undefined` keeps the password, an empty value removes it, anything else is hashed. */
  private async hashPassword(password: string | null | undefined): Promise<string | null | undefined> {
    if (password === undefined) {
      return password;
    }
    return password ? this.cryptoRepository.hashBcrypt(password, SALT_ROUNDS) : null;
  }

  /**
   * Hash a correct plaintext password on its first use. Only a row that still holds that plaintext is
   * changed; if another request got there first, its hash is used when it matches the same password,
   * and a password changed meanwhile is refused.
   */
  private async hashLegacyPassword(auth: AuthDto, id: string, legacy: string, input: string): Promise<string> {
    const hashed = await this.cryptoRepository.hashBcrypt(input, SALT_ROUNDS);
    if (await this.sharedLinkRepository.replaceLegacyPassword(id, legacy, hashed)) {
      return hashed;
    }
    const current = (await this.findOrFail(auth.user.id, id, this.nsfwOptions(auth))).password;
    if (current && isBcryptHash(current) && (await this.cryptoRepository.compareBcrypt(input, current))) {
      return current;
    }
    throw new UnauthorizedException('Invalid password');
  }

  /**
   * What create and update read back holds an individual link's assets but nothing of an album. An album
   * link's album, count and cover come from the list of links, which loads them without the album's assets.
   */
  private async withAlbumListing(auth: AuthDto, sharedLink: SharedLink): Promise<SharedLink> {
    if (sharedLink.type !== SharedLinkType.Album || sharedLink.album) {
      return sharedLink;
    }
    const [listed] = await this.sharedLinkRepository.getAll({
      userId: auth.user.id,
      id: sharedLink.id,
      ...this.nsfwOptions(auth),
    });
    return listed
      ? { ...sharedLink, album: listed.album, assetCount: listed.assetCount, coverAssets: listed.coverAssets }
      : sharedLink;
  }

  private async mapSharedLink(
    auth: AuthDto,
    sharedLink: SharedLink,
    options: { stripAssetMetadata: boolean; stats?: SharedLinkStats },
  ): Promise<SharedLinkResponseDto> {
    let enriched = await this.applyNsfwPrivacy(auth, sharedLink);
    if (
      auth.sharedLink &&
      enriched.type === SharedLinkType.Album &&
      enriched.includeSubAlbums &&
      !enriched.uploadOnly &&
      enriched.albumId
    ) {
      const subAlbums = await this.sharedLinkRepository.getSubAlbums(
        enriched.albumId,
        enriched.userId,
        this.visitorOptions(auth),
      );
      const thumbIds = subAlbums
        .map(({ albumThumbnailAssetId }) => albumThumbnailAssetId)
        .filter((id): id is string => !!id);
      const visitorOptions = { ...this.visitorOptions(auth), excludeNsfw: true };
      const [hiddenThumbs, lockedOwners] =
        thumbIds.length > 0
          ? await Promise.all([
              this.assetRepository
                ?.getHiddenContentAssetIds(thumbIds, visitorOptions)
                .then((set) => set ?? new Set<string>()) ?? Promise.resolve(new Set<string>()),
              this.assetRepository?.getLockedAssetOwners(thumbIds).then((map) => map ?? new Map<string, string>()) ??
                Promise.resolve(new Map<string, string>()),
            ])
          : [new Set<string>(), new Map<string, string>()];
      const needsSub = subAlbums
        .filter(
          (sub) =>
            !!sub.albumThumbnailAssetId &&
            (hiddenThumbs.has(sub.albumThumbnailAssetId) || lockedOwners.has(sub.albumThumbnailAssetId)),
        )
        .map((sub) => sub.id);
      const substitutes =
        needsSub.length > 0
          ? ((await this.albumRepository.getSharedViewerCoverSubstitutes(
              needsSub,
              { sharedLinkOwnerId: enriched.userId, includeSubAlbums: true },
              visitorOptions,
            )) ?? new Map())
          : new Map<string, string | null>();
      enriched = {
        ...enriched,
        subAlbums: subAlbums.map((sub) =>
          sub.albumThumbnailAssetId &&
          (hiddenThumbs.has(sub.albumThumbnailAssetId) || lockedOwners.has(sub.albumThumbnailAssetId))
            ? { ...sub, albumThumbnailAssetId: substitutes.get(sub.id) ?? null }
            : sub,
        ),
      };
    }
    const response = mapSharedLink(enriched, {
      ...options,
      visitor: !!auth.sharedLink,
      externalDomain: await this.externalDomain(),
    });
    return response;
  }

  /** FL-305: the configured public address links are built on. */
  private async externalDomain() {
    const { server } = await this.getConfig({ withCache: true });
    return withBasePath(server.externalDomain, this.configRepository.getEnv().basePath);
  }

  private async applyNsfwPrivacy(auth: AuthDto, sharedLink: SharedLink): Promise<SharedLink> {
    const album = sharedLink.album;
    const albumThumbnailAssetId = album?.albumThumbnailAssetId;
    if (!albumThumbnailAssetId) {
      return sharedLink;
    }

    const lockedOwners =
      (await this.assetRepository?.getLockedAssetOwners([albumThumbnailAssetId])) ?? new Map<string, string>();
    const isLockedCover = lockedOwners.has(albumThumbnailAssetId);

    if (auth.sharedLink) {
      const visitorOptions = { ...this.visitorOptions(auth), excludeNsfw: true };
      const nsfwThumbnailIds =
        (await this.assetRepository.getHiddenContentAssetIds([albumThumbnailAssetId], visitorOptions)) ??
        new Set<string>();
      if (isLockedCover || nsfwThumbnailIds.has(albumThumbnailAssetId)) {
        const substitutes =
          (await this.albumRepository.getSharedViewerCoverSubstitutes(
            [album.id],
            { sharedLinkOwnerId: sharedLink.userId, includeSubAlbums: Boolean(sharedLink.includeSubAlbums) },
            visitorOptions,
          )) ?? new Map();
        return {
          ...sharedLink,
          album: { ...album, albumThumbnailAssetId: substitutes.get(album.id) ?? null },
        };
      }
      return sharedLink;
    }

    if (isLockedCover) {
      const elevatedOwnerId = getLockedOwnerId(auth);
      if (elevatedOwnerId !== auth.user.id || lockedOwners.get(albumThumbnailAssetId) !== auth.user.id) {
        return {
          ...sharedLink,
          album: { ...album, albumThumbnailAssetId: null },
        };
      }
    }

    if (!auth.hideNsfwAssets) {
      return sharedLink;
    }

    const nsfwThumbnailIds =
      (await this.assetRepository.getHiddenContentAssetIds([albumThumbnailAssetId], this.visitorOptions(auth))) ??
      new Set<string>();
    return nsfwThumbnailIds.has(albumThumbnailAssetId)
      ? {
          ...sharedLink,
          album: { ...album, albumThumbnailAssetId: null },
        }
      : sharedLink;
  }

  private nsfwOptions(auth: AuthDto) {
    return auth.hideNsfwAssets ? getHiddenContentQueryOptions(auth) : undefined;
  }

  /**
   * What a visitor of the link may see: the owner's hidden-content filter and, whichever member added
   * it, no item that matches its owner's Locked rules (FL-446: such items reach partners only).
   */
  private visitorOptions(auth: AuthDto): HiddenContentQueryOptions {
    return { ...this.nsfwOptions(auth), ...everyOwnersRules };
  }
}
