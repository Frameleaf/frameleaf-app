/**
 * What only 2.0's Boards draws (FL-2493): one chunk, with its words in the `boards` messages. Loaded by
 * `boards2.load()`; a file named here never loads another way.
 */
import { LibraryViewScope, type AlbumResponseDto } from '@frameleaf/sdk';
import { t, type Translations } from 'svelte-i18n';
import { get } from 'svelte/store';
import { page } from '$app/state';
import { canEdit } from '$lib/frameleaf/album-directory';
import '$lib/frameleaf/look2-boards.css';
import '$lib/frameleaf/look2-search.css';
import { railSession } from '$lib/frameleaf/rail-session.svelte';
import { libraryUploadScope } from '$lib/frameleaf/search-context';
import { authManager } from '$lib/managers/auth-manager.svelte';

export { default as BoardsCoverDrag } from '$lib/components/frameleaf/look2/BoardsCoverDrag.svelte';
export { default as BoardsCovers } from '$lib/components/frameleaf/look2/BoardsCovers.svelte';
export { default as BoardsCreatorMenu } from '$lib/components/frameleaf/look2/BoardsCreatorMenu.svelte';
export { default as BoardsFollowing } from '$lib/components/frameleaf/look2/BoardsFollowing.svelte';
export { default as BoardsItemMenu } from '$lib/components/frameleaf/look2/BoardsItemMenu.svelte';
export { default as BoardsLabels } from '$lib/components/frameleaf/look2/BoardsLabels.svelte';
export { default as BoardsLibraryItem } from '$lib/components/frameleaf/look2/BoardsLibraryItem.svelte';
export { default as BoardsLibrarySwitch } from '$lib/components/frameleaf/look2/BoardsLibrarySwitch.svelte';
export { default as BoardsLibraryUpdating } from '$lib/components/frameleaf/look2/BoardsLibraryUpdating.svelte';
export { default as BoardsMergeNote } from '$lib/components/frameleaf/look2/BoardsMergeNote.svelte';
export { default as BoardsRail } from '$lib/components/frameleaf/look2/BoardsRail.svelte';
export { default as BoardsSmartMenu } from '$lib/components/frameleaf/look2/BoardsSmartMenu.svelte';
export { default as BoardsTools } from '$lib/components/frameleaf/look2/BoardsTools.svelte';

/** What a message about an album says in Boards, where it is a collection (`boards-words.ts`). */
export const COLLECTION_WORDS: Record<string, Translations | undefined> = {
  album: 'frameleaf_search_kind_collection',
  album_cover_updated: 'frameleaf_boards2_words_cover_updated',
  album_info_updated: 'frameleaf_boards2_words_info_updated',
  album_with_link_access: 'frameleaf_boards2_words_link_access',
  album_search_not_found: 'no_results',
  albums: 'frameleaf_boards_collections',
  all_albums: 'frameleaf_boards_collections',
  assets_added_to_album_count: 'frameleaf_boards2_words_added',
  assets_added_to_album_partial_count: 'frameleaf_boards2_words_added_some',
  assets_added_to_albums_count: 'frameleaf_boards2_words_added_many',
  assets_cannot_be_added_to_album_count: 'frameleaf_boards2_words_refused',
  assets_cannot_be_added_to_albums: 'frameleaf_boards2_words_refused_many',
  assets_were_part_of_album_count: 'frameleaf_boards2_words_already',
  assets_were_part_of_albums_count: 'frameleaf_boards2_words_already_many',
  'errors.error_adding_assets_to_album': 'frameleaf_boards2_words_error_add',
  'errors.error_adding_users_to_album': 'frameleaf_boards2_library_failed',
  'errors.failed_to_create_album': 'frameleaf_boards2_words_error_create',
  'errors.frameleaf_unable_to_load_albums': 'frameleaf_boards_collections_unavailable',
  'errors.unable_to_change_album_user_role': 'frameleaf_boards2_library_failed',
  'errors.unable_to_delete_album': 'frameleaf_boards2_words_error_delete',
  'errors.unable_to_remove_album_users': 'frameleaf_boards2_library_failed',
  'errors.unable_to_update_album_cover': 'frameleaf_boards2_library_failed',
  'errors.unable_to_update_album_info': 'frameleaf_boards2_words_error_info',
  frameleaf_album_access_can_edit: 'frameleaf_boards2_words_can_edit',
  frameleaf_album_access_view_only: 'frameleaf_boards2_words_view_only',
  frameleaf_album_cleanup_find_album: 'frameleaf_boards_find_collection',
  frameleaf_album_delete_body: 'frameleaf_boards2_words_delete',
  frameleaf_album_delete_collection_keep: 'frameleaf_boards2_words_delete_keep',
  frameleaf_album_kind_album: 'frameleaf_album_kind_collection',
  frameleaf_album_lock_body: 'frameleaf_boards2_words_locking',
  frameleaf_album_menu_settings: 'settings',
  frameleaf_album_merge_also: 'frameleaf_boards2_words_merge_also',
  frameleaf_album_merge_checking: 'frameleaf_about_checking',
  frameleaf_album_merge_confirm: 'merge',
  frameleaf_album_merge_confirm_title: 'frameleaf_boards2_words_merge_title',
  frameleaf_album_merge_locked: 'frameleaf_boards2_words_merge_locked',
  frameleaf_album_merge_no_match: 'no_results',
  frameleaf_album_merge_preview_failed: 'frameleaf_boards_collections_unavailable',
  frameleaf_album_merge_search: 'frameleaf_boards_find_collection',
  frameleaf_album_merge_will_hold_both: 'frameleaf_boards2_words_merge_both',
  frameleaf_album_merge_winner_shared: 'frameleaf_boards2_words_merge_shared',
  frameleaf_album_options_locked: 'frameleaf_boards2_words_lock_apply',
  frameleaf_album_options_locked_description: 'frameleaf_boards2_words_lock_help',
  frameleaf_album_share_include_sub_albums: 'frameleaf_boards2_words_inside',
  frameleaf_album_share_include_sub_albums_description: 'frameleaf_boards2_words_inside_help',
  frameleaf_album_transfer_none_album: 'frameleaf_boards2_words_transfer_none',
  frameleaf_album_transfer_summary: 'frameleaf_boards2_words_transfer',
  frameleaf_album_transfer_summary_named: 'frameleaf_boards2_words_transferring',
  frameleaf_albums_count: 'frameleaf_albums_collection_count',
  frameleaf_albums_create_album: 'frameleaf_boards_new_collection',
  frameleaf_albums_edit_album: 'frameleaf_albums_edit_collection',
  frameleaf_albums_lock: 'frameleaf_boards2_words_lock',
  frameleaf_albums_merge_failed: 'frameleaf_boards2_library_failed',
  frameleaf_albums_new_album_in: 'frameleaf_boards_new_collection_inside',
  frameleaf_albums_order_failed: 'frameleaf_boards2_library_failed',
  frameleaf_albums_unlock: 'frameleaf_boards2_words_unlock',
  frameleaf_bulk_add_to_album: 'frameleaf_boards_add_to_collection',
  frameleaf_bulk_add_to_albums_apply: 'frameleaf_boards2_words_add_apply',
  frameleaf_bulk_album_choose: 'frameleaf_creators_collection_choose',
  frameleaf_bulk_album_load_failed: 'frameleaf_boards_collections_unavailable',
  frameleaf_bulk_album_new: 'frameleaf_eagle_new_collection',
  frameleaf_bulk_album_no_matches: 'no_results',
  frameleaf_bulk_album_none: 'frameleaf_boards_no_collections',
  frameleaf_bulk_album_search_or_new: 'frameleaf_boards2_words_search_or_new',
  frameleaf_bulk_album_show_more: 'frameleaf_library_show_more',
  frameleaf_albums_deleted: 'frameleaf_boards2_words_deleted',
  frameleaf_boards_delete_items_stay: 'frameleaf_boards2_words_items_stay',
  frameleaf_boards_scope: 'frameleaf_boards2_show_in_library',
  frameleaf_look_drop_collection: 'frameleaf_boards2_words_drop_collection',
  frameleaf_look_drop_smart: 'frameleaf_boards2_words_drop_smart',
  'frameleaf_sharing.delete_link_body': 'frameleaf_boards2_words_link_delete',
  'frameleaf_sharing.include_sub_albums': 'frameleaf_boards2_words_inside',
  'frameleaf_sharing.include_sub_albums_description': 'frameleaf_boards2_words_inside_help',
  'frameleaf_sharing.preview_album': 'frameleaf_boards2_words_link_preview',
  frameleaf_transfer_drop_hint_album: 'frameleaf_boards_drop_hint',
  frameleaf_transfer_drop_title_this_album: 'frameleaf_boards_drop_title',
  'frameleaf_upload_link.upload_only_description': 'frameleaf_boards2_words_link_upload',
  new_album: 'frameleaf_boards_new_collection',
  set_as_album_cover: 'frameleaf_boards2_words_set_cover',
  unnamed_album: 'frameleaf_boards2_words_unnamed',
  view_album: 'open',
};

const pageAlbum = () => (page.data as { album?: AlbumResponseDto } | undefined)?.album;
const inBoards = () => page.url && libraryUploadScope(new URL(page.url.href), pageAlbum()) === 'design';

/** The word for one of those while the page is in Boards, read again when it changes. */
export const wordOf = (key: string) => {
  const words = COLLECTION_WORDS[key];
  return words && inBoards() ? words : undefined;
};

/** What to say when files would go to a collection the person may only look at: they go to their own Boards. */
export const viewOnly = (id: string | undefined) => {
  if (!id || !authManager.authenticated || !inBoards()) {
    return;
  }
  const open = pageAlbum();
  const album =
    open?.id === id ? open : railSession.albums[LibraryViewScope.Design]?.records.find((record) => record.id === id);
  return album && !canEdit(album, authManager.user.id)
    ? {
        id: 'frameleaf_boards2_library_view_only' as const,
        values: { name: album.albumName || get(t)('frameleaf_boards2_words_unnamed') },
      }
    : undefined;
};
