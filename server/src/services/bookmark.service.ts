import { Injectable, NotFoundException } from '@nestjs/common';
import { AuthDto } from 'src/dtos/auth.dto.js';
import {
  BookmarkCreateDto,
  BookmarkPreviewRequestDto,
  BookmarkPreviewResponseDto,
  BookmarkResponseDto,
  BookmarkUpdateDto,
} from 'src/dtos/bookmark.dto.js';
import { LibraryItemSearchDto } from 'src/dtos/library-search.dto.js';
import { Permission } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { Bookmark, BookmarkRepository } from 'src/repositories/bookmark.repository.js';
import { checkAccess, isGranted, requireAccess, requireElevatedPermission } from 'src/utils/access.js';
import { asDateTimeString } from 'src/utils/date.js';
import { readLinkPreview } from 'src/utils/link-preview.js';
import { PublicFetchError } from 'src/utils/public-fetch.js';
import { requireSourceFilterAllowed } from 'src/utils/search-filter.js';

@Injectable()
export class BookmarkService {
  constructor(
    private bookmarks: BookmarkRepository,
    private access: AccessRepository,
  ) {}

  async create(auth: AuthDto, dto: BookmarkCreateDto): Promise<BookmarkResponseDto> {
    this.requirePrivateSession(auth);
    if (dto.isLocked) requireElevatedPermission(auth);
    if (dto.previewAssetId)
      await requireAccess(this.access, { auth, permission: Permission.AssetRead, ids: [dto.previewAssetId] });
    return this.map(auth, await this.bookmarks.create(auth.user.id, dto), undefined, { source: true });
  }

  async preview(auth: AuthDto, dto: BookmarkPreviewRequestDto): Promise<BookmarkPreviewResponseDto> {
    this.requirePrivateSession(auth);
    try {
      const { title, image } = await readLinkPreview(dto.url);
      return { title, image: image && { contentType: image.contentType, data: image.data.toString('base64') } };
    } catch (error) {
      // undici reports a refused lookup as a TypeError whose cause is ours
      const reason = error instanceof TypeError && error.cause instanceof PublicFetchError ? error.cause : error;
      if (
        reason instanceof PublicFetchError ||
        reason instanceof TypeError ||
        (reason as Error)?.name === 'TimeoutError'
      ) {
        // FL-2322: a page that cannot be read (refused private address, unreachable, too slow) is a normal outcome
        // for Save a link, not a bad request: the link saves without a title or picture. An invalid address is
        // still refused by the request schema.
        return { title: null, image: null };
      }
      throw error;
    }
  }

  async get(auth: AuthDto, id: string): Promise<BookmarkResponseDto> {
    this.requirePrivateSession(auth);
    const bookmark = await this.bookmarks.getOwned(auth, id);
    if (!bookmark) throw new NotFoundException('Bookmark not found');
    return this.map(auth, bookmark, undefined, { source: true });
  }

  async update(auth: AuthDto, id: string, dto: BookmarkUpdateDto): Promise<BookmarkResponseDto> {
    await this.get(auth, id);
    if (dto.isLocked !== undefined) requireElevatedPermission(auth);
    if (dto.previewAssetId)
      await requireAccess(this.access, { auth, permission: Permission.AssetRead, ids: [dto.previewAssetId] });
    if (Object.keys(dto).length === 0) return this.get(auth, id);
    return this.map(auth, await this.bookmarks.update(auth, id, dto), undefined, { source: true });
  }

  async trash(auth: AuthDto, id: string): Promise<void> {
    this.requirePrivateSession(auth);
    await this.bookmarks.setTrashed(auth, id, true);
  }

  async restore(auth: AuthDto, id: string): Promise<void> {
    this.requirePrivateSession(auth);
    await this.bookmarks.setTrashed(auth, id, false);
  }

  async setTags(auth: AuthDto, id: string, ids: string[], append = false): Promise<void> {
    this.requirePrivateSession(auth);
    await this.bookmarks.setTags(auth, id, ids, append);
  }

  async getTags(auth: AuthDto, id: string): Promise<{ ids: string[] }> {
    await this.get(auth, id);
    return { ids: await this.bookmarks.getTagIds(auth, id) };
  }

  async getForAlbum(auth: AuthDto, albumId: string, afterId?: string, limit = 200): Promise<BookmarkResponseDto[]> {
    const bookmarks = await this.bookmarks.getForAlbum(auth, albumId, afterId, limit);
    const ids = bookmarks.flatMap(({ previewAssetId }) => (previewAssetId ? [previewAssetId] : []));
    const readable = await checkAccess(this.access, { auth, permission: Permission.AssetRead, ids });
    return Promise.all(bookmarks.map((bookmark) => this.map(auth, bookmark, readable)));
  }

  async getForSearch(auth: AuthDto, query: LibraryItemSearchDto, ids: string[]): Promise<BookmarkResponseDto[]> {
    this.requirePrivateSession(auth);
    if (
      ids.length === 0 ||
      (auth.apiKey && !isGranted({ requested: [Permission.BookmarkRead], current: auth.apiKey.permissions }))
    )
      return [];
    requireSourceFilterAllowed(auth, query.filter);
    const bookmarks = await this.bookmarks.getLibraryBookmarks(auth, query, ids);
    const previewIds = bookmarks.flatMap(({ previewAssetId }) => (previewAssetId ? [previewAssetId] : []));
    const readable = await checkAccess(this.access, { auth, permission: Permission.AssetRead, ids: previewIds });
    return Promise.all(bookmarks.map((bookmark) => this.map(auth, bookmark, readable)));
  }

  private requirePrivateSession(auth: AuthDto) {
    if (auth.sharedLink) throw new NotFoundException('Bookmark not found');
  }

  /**
   * `source` (capture provenance) is private to the owner and only part of their own read of one
   * bookmark; album, search and shared projections never carry it.
   */
  private async map(
    auth: AuthDto,
    bookmark: Bookmark,
    readable?: Set<string>,
    options: { source?: boolean } = {},
  ): Promise<BookmarkResponseDto> {
    const { previewAssetId } = bookmark;
    const visible =
      readable ??
      (previewAssetId
        ? await checkAccess(this.access, { auth, permission: Permission.AssetRead, ids: [previewAssetId] })
        : new Set());
    return {
      id: bookmark.id,
      ownerId: bookmark.ownerId,
      url: bookmark.url,
      title: bookmark.title,
      libraryScope: bookmark.libraryScope,
      isArchived: bookmark.isArchived,
      isLocked: bookmark.isLocked,
      updateId: bookmark.updateId,
      rating: !auth.sharedLink && bookmark.ownerId === auth.user.id ? bookmark.rating : null,
      note: !auth.sharedLink && bookmark.ownerId === auth.user.id ? bookmark.note : null,
      previewAssetId: previewAssetId && visible.has(previewAssetId) ? previewAssetId : null,
      createdAt: asDateTimeString(bookmark.createdAt),
      updatedAt: asDateTimeString(bookmark.updatedAt),
      deletedAt: bookmark.deletedAt ? asDateTimeString(bookmark.deletedAt) : null,
      ...(options.source &&
        !auth.sharedLink &&
        bookmark.ownerId === auth.user.id && { source: bookmark.source ?? null }),
    };
  }
}
