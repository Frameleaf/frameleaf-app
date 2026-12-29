<script lang="ts">
  import { formatDateTime } from '$lib/frameleaf/date-format';
  import AssetCollage from './AssetCollage.svelte';
  import QrCode from './QrCode.svelte';
  import SharedLinkStats from './SharedLinkStats.svelte';
  import Toggle from './Toggle.svelte';
  import { formatCount } from '$lib/frameleaf/number-format';
  import { sharedLinkBadges, relativeTime, type SharedLinkBadgeId } from '$lib/frameleaf/shared-link-badges';
  import { loadAlbumLinkCoverIds, sharedLinkCover, type SharedLinkCover } from '$lib/frameleaf/shared-link-cover';
  import {
    asDirectImageUrl,
    asUrl,
    handleCreateSharedLink,
    handleUpdateSharedLink,
  } from '$lib/services/shared-link.service';
  import { effectiveLinkExpiryDays } from '$lib/frameleaf/link-expiry';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import { look } from '$lib/frameleaf/look.svelte';
  import { writeToClipboard } from '$lib/utils';
  import {
    AlbumKind,
    getAlbumDescendantCount,
    getAllSharedLinks,
    getSharedSpaceAlbums,
    SharedLinkType,
    type SharedLinkResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAlertCircleOutline,
    mdiAlertOutline,
    mdiCheck,
    mdiClockOutline,
    mdiContentCopy,
    mdiDownloadOutline,
    mdiEyeOffOutline,
    mdiEyeOutline,
    mdiImageOutline,
    mdiInformationOutline,
    mdiLinkVariant,
    mdiLockOutline,
    mdiOpenInNew,
    mdiQrcode,
    mdiUpload,
  } from '@mdi/js';
  import { onDestroy } from 'svelte';
  import { t } from '$lib/frameleaf/boards-words';

  /**
   * The fields and the "Link ready" step of a shared link, without a dialog of their own, so the
   * same form serves the link dialog (`SharedLinkForm`) and the share sheet, which shows it in
   * place. The surface that holds it draws the buttons: a submit button for `formId` while
   * `created` is unset, and Done once it is set.
   *
   * Create or edit a shared link: the design's `SharedLinkForm` (`SharedLinkForm.jsx:88-509`).
   *
   * As in the design, a new link does not show camera and location details unless asked
   * (`SharedLinkForm.jsx:108`). Downloads stay tied to metadata, as upstream: the server serves
   * originals byte for byte, embedded EXIF and GPS included, so a link that hides metadata must
   * not offer downloads. With metadata off by default, download is off by default too.
   * Creating ends on the design's "Link ready" step (address, Copy, QR code, Open) in place of
   * the legacy QR modal; editing saves and closes.
   *
   * "Show metadata" comes before "Allow downloads", which depends on it and is dimmed until it is
   * on. The "Link ready" step fades in, the new address is highlighted for a moment, and Copy
   * shows a tick once the address is on the clipboard.
   *
   * The layout is the design's (sharing.css:303-527): the fields beside a preview card that stays
   * in view, one column under 1000px, the three options as one bordered group of switch rows.
   */
  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;

  type Preset = { id: string; ms: number | null; value?: number; unit?: 'minute' | 'hour' | 'day' | 'month' | 'year' };
  const PRESETS: Preset[] = [
    { id: '30m', ms: 30 * MINUTE, value: 30, unit: 'minute' },
    { id: '1h', ms: HOUR, value: 1, unit: 'hour' },
    { id: '6h', ms: 6 * HOUR, value: 6, unit: 'hour' },
    { id: '1d', ms: DAY, value: 1, unit: 'day' },
    { id: '7d', ms: 7 * DAY, value: 7, unit: 'day' },
    { id: '30d', ms: 30 * DAY, value: 30, unit: 'day' },
    { id: '3mo', ms: 90 * DAY, value: 3, unit: 'month' },
    { id: '1y', ms: 365 * DAY, value: 1, unit: 'year' },
    { id: 'never', ms: null },
  ];

  let {
    active = true,
    target,
    link,
    formId,
    compact = false,
    created = $bindable(),
    saving = $bindable(false),
    uploadOnly = $bindable(false),
    onSaved,
  }: {
    /** The form starts afresh from `link` (or empty) each time this turns true. */
    active?: boolean;
    target?: {
      type: SharedLinkType;
      albumId?: string;
      assetIds?: string[];
      name: string;
      /** For an album, the items its preview shows (its cover), since the form does not load the album. */
      previewAssetIds?: string[];
      /** For an album, how many items it holds. */
      count?: number;
      /** The album is a shared space, so a new link shows the albums in it as well. */
      isSpace?: boolean;
    };
    link?: SharedLinkResponseDto;
    /** The id the form element carries, for a submit button drawn outside it. */
    formId: string;
    /** Inside another sheet that already shows the items: no heading line and no second collage. */
    compact?: boolean;
    /** The link just created: the "Link ready" step shows while it is set. */
    created?: SharedLinkResponseDto;
    saving?: boolean;
    /** FL-887: the link only takes uploads (album links); the surface names its title and button after it. */
    uploadOnly?: boolean;
    /** Called when an existing link has been saved. */
    onSaved?: () => void;
  } = $props();

  const editing = $derived(!!link);
  const type = $derived(link?.type ?? target?.type ?? SharedLinkType.Individual);
  const albumId = $derived(link?.album?.id ?? target?.albumId);
  /**
   * A new album link's cover items, read once as the form opens so the preview is the collage its
   * card will have. Until they arrive, and if they cannot be read, the album's own cover stands in.
   */
  let albumCoverIds = $state<string[] | undefined>();
  // Not $state: only tells a late answer from the one the open form is waiting for.
  let albumCoverRequest = 0;
  const readAlbumCover = async () => {
    const request = ++albumCoverRequest;
    albumCoverIds = undefined;
    // Only a new album link, and only where its collage shows: an existing link carries its own
    // cover, a selection is known outright, and the share sheet draws no collage here.
    if (link || compact || target?.type !== SharedLinkType.Album || !target.albumId) {
      return;
    }
    try {
      const coverIds = await loadAlbumLinkCoverIds(target.albumId, target.previewAssetIds?.[0]);
      if (request === albumCoverRequest && coverIds.length > 0) {
        albumCoverIds = coverIds;
      }
    } catch {
      // The album's own cover stays.
    }
  };

  /**
   * What the link shows, for the preview (`linkAssets`, SharedLinkForm.jsx:172): its first items and
   * how many there are. An existing link says both itself; an album about to be shared is shown by
   * the cover and count its caller passes, then by the cover items read above; a selection is known
   * outright.
   */
  const shared = $derived.by((): SharedLinkCover => {
    if (link) {
      return sharedLinkCover(link);
    }
    if (target?.type === SharedLinkType.Album) {
      const coverIds = albumCoverIds ?? target.previewAssetIds ?? [];
      return { ids: coverIds, count: target.count ?? coverIds.length };
    }
    return { ids: target?.assetIds ?? [], count: target?.assetIds?.length ?? 0 };
  });
  const previewIds = $derived(shared.ids);
  const name = $derived(target?.name ?? (link?.album ? link.album.albumName : ''));
  const ids = $props.id();

  let description = $state('');
  let password = $state('');
  let showPassword = $state(false);
  let removePassword = $state(false);
  let slug = $state('');
  let allowDownload = $state(false);
  // FL-826: the owner can limit photo downloads through the link to web size.
  let webSizeOnly = $state(false);
  let includeSubAlbums = $state(false);
  /** What the albums its maker put in a shared space hold. ponytail: an item in two of them counts twice. */
  let spaceItems = $state(0);
  const itemCount = $derived(shared.count + (!link && includeSubAlbums ? spaceItems : 0));
  let descendantCount = $state(0);
  let descendantRequest = 0;
  let allowUpload = $state(false);
  let showMetadata = $state(false);
  let preset = $state('never');
  // FL-922: the person's own default for new links, else the server's; none means links never expire.
  // The form is mounted, closed, by every surface that can share; where the server's settings have not
  // been read (FL-1812: that threw, and took the whole surface with it) there is no server default.
  const serverDefaultDays = () => {
    try {
      return serverConfigManager.value.sharedLinkDefaultExpiryDays;
    } catch {
      return null;
    }
  };
  const defaultDays = $derived(
    effectiveLinkExpiryDays(
      authManager.authenticated ? authManager.preferences.sharedLinks.defaultExpiryDays : null,
      serverDefaultDays(),
    ),
  );
  /** The preset that default is, or a custom date for a number of days the list doesn't offer. */
  const defaultPreset = $derived(
    defaultDays ? (PRESETS.find((item) => item.ms === defaultDays * DAY)?.id ?? 'custom') : undefined,
  );
  let customAt = $state('');
  /*
   * FL-887: an upload-only link's own choices (mock screen 6): when it ends, whether it asks for the visitor's
   * name, and how many items it takes.
   */
  const UPLOAD_ENDS = [
    { id: '1', days: 1, label: () => $t('frameleaf_upload_link.ends_1_day') },
    { id: '7', days: 7, label: () => $t('frameleaf_upload_link.ends_1_week') },
    { id: '30', days: 30, label: () => $t('frameleaf_upload_link.ends_1_month') },
    { id: 'date', days: 0, label: () => $t('frameleaf_upload_link.ends_date') },
  ];
  const UPLOAD_LIMITS = [50, 200, 500];
  let uploadEnds = $state('7');
  let uploadEndDate = $state('');
  let askUploaderName = $state(true);
  let uploadLimit = $state('200');
  // A limit set some other way keeps its place among the choices, in order.
  const uploadLimitChoices = $derived.by(() => {
    const saved = link?.uploadLimit;
    if (!saved || UPLOAD_LIMITS.includes(saved)) {
      return UPLOAD_LIMITS;
    }
    return [
      ...UPLOAD_LIMITS.filter((count) => count < saved),
      saved,
      ...UPLOAD_LIMITS.filter((count) => count > saved),
    ];
  });
  let error = $state('');
  let showQr = $state(false);
  let copyStatus = $state('');
  let addressInput = $state<HTMLInputElement>();
  /** The person's own links, to say live whether a custom address is free (SharedLinkForm.jsx:126). */
  let ownLinks = $state<SharedLinkResponseDto[] | undefined>();
  /** An address the server refused on save because another link, possibly someone else's, holds it. */
  let refusedSlug = $state('');

  const SLUG_PATTERN = /^[a-z0-9-]{3,48}$/;
  /** While typing: lowercase, spaces to dashes, nothing else (`typingSlug`, SharedLinkForm.jsx:69). */
  const typingSlug = (value: string) =>
    value
      .toLowerCase()
      .replaceAll(/[\s_]+/g, '-')
      .replaceAll(/[^a-z0-9-]/g, '')
      .replaceAll(/-{2,}/g, '-')
      .slice(0, 48);
  /** On leaving the field, stray dashes at either end go too (`normalizeSlug`). */
  const normalizeSlug = (value: string) => typingSlug(value).replaceAll(/^-+|-+$/g, '');

  /** `slugAvailability` (shared-links-data.mjs:73-87), checked against the person's own links. */
  const availability = $derived.by((): 'empty' | 'invalid' | 'taken' | 'available' | 'unknown' => {
    const value = slug.trim();
    if (!value) {
      return 'empty';
    }
    // An address a link already had is left alone, even one made before these rules.
    if (link && value === link.slug) {
      return 'available';
    }
    if (!SLUG_PATTERN.test(value)) {
      return 'invalid';
    }
    if (value === refusedSlug) {
      return 'taken';
    }
    if (!ownLinks) {
      return 'unknown';
    }
    return ownLinks.some((other) => other.id !== link?.id && (other.slug === value || other.id === value))
      ? 'taken'
      : 'available';
  });
  const slugMessage = $derived(
    {
      empty: $t('frameleaf_sharing.slug_hint'),
      unknown: $t('frameleaf_sharing.slug_hint'),
      invalid: $t('frameleaf_sharing.slug_invalid'),
      taken: $t('frameleaf_sharing.slug_taken'),
      available: $t('frameleaf_sharing.slug_available'),
    }[availability],
  );

  const loadOwnLinks = async () => {
    try {
      ownLinks = (await getAllSharedLinks({})) ?? [];
    } catch {
      // Without the list the field cannot say whether an address is free; the server still checks on save.
      ownLinks = undefined;
    }
  };

  // The dialog stays open between the steps, so the "Link ready" address takes focus itself.
  $effect(() => {
    if (created && addressInput) {
      addressInput.focus();
    }
  });

  const presetLabel = (item: Preset) =>
    item.id === 'never'
      ? $t('never')
      : $t('frameleaf_sharing.expires_in', {
          values: {
            duration: formatCount(item.value as number, $locale, {
              style: 'unit',
              unit: item.unit,
              unitDisplay: 'long',
            }),
          },
        });

  const isSpace = $derived(target?.isSpace ?? link?.album?.kind === AlbumKind.Space);
  const loadDescendantCount = async () => {
    const request = ++descendantRequest;
    descendantCount = 0;
    spaceItems = 0;
    const id = link?.album?.id ?? target?.albumId;
    if (type !== SharedLinkType.Album || !id) {
      return;
    }
    try {
      // A space's link shows the albums its maker put there, and only when they ask for it (FL-2485).
      const own = isSpace && look.isV2 ? (await getSharedSpaceAlbums({ id })).albums : [];
      const linked = own.filter(({ linkedBy }) => linkedBy?.id === authManager.user.id);
      const count = isSpace ? linked.length : (await getAlbumDescendantCount({ id }))?.count;
      if (request === descendantRequest) {
        descendantCount = count ?? 0;
        spaceItems = linked.reduce((sum, { assetCount }) => sum + assetCount, 0);
      }
    } catch {
      if (request === descendantRequest) {
        descendantCount = 0;
      }
    }
  };

  const includeLabel = $derived(
    $t(isSpace ? 'frameleaf_sharing.include_space_albums' : 'frameleaf_sharing.include_sub_albums'),
  );

  const resetFromLink = () => {
    description = link?.description ?? '';
    password = '';
    showPassword = false;
    removePassword = false;
    slug = link?.slug ?? '';
    allowDownload = link ? link.allowDownload && link.showMetadata : false;
    webSizeOnly = !!link?.webSizeOnly;
    includeSubAlbums = link ? !!link.includeSubAlbums : isSpace && look.isV2;
    allowUpload = link ? link.allowUpload : false;
    showMetadata = link ? link.showMetadata : false;
    uploadOnly = !!link?.uploadOnly;
    uploadEnds = link?.uploadOnly ? 'date' : '7';
    uploadEndDate = link?.uploadOnly && link.expiresAt ? linkEndDate(link.expiresAt) : '';
    askUploaderName = link ? !!link.askUploaderName : true;
    uploadLimit = link ? (link.uploadLimit ? String(link.uploadLimit) : 'none') : '200';
    // FL-922: a new link starts on the person's default expiry, else the server's.
    preset = link ? (link.expiresAt ? 'custom' : 'never') : (defaultPreset ?? 'never');
    customAt = link?.expiresAt
      ? toLocalInputValue(link.expiresAt)
      : !link && defaultPreset === 'custom' && defaultDays
        ? toLocalInputValue(new Date(Date.now() + defaultDays * DAY).toISOString())
        : '';
    error = '';
    created = undefined;
    showQr = false;
    copyStatus = '';
    refusedSlug = '';
    ownLinks = undefined;
    void loadOwnLinks();
    void readAlbumCover();
    void loadDescendantCount();
  };

  let wasActive = false;
  $effect(() => {
    if (active && !wasActive) {
      resetFromLink();
    }
    wasActive = active;
  });

  /** The local day an end falls on, as the End date field holds it. */
  function linkEndDate(iso: string): string {
    return toLocalInputValue(iso).slice(0, 10);
  }

  function toLocalInputValue(iso: string): string {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) {
      return '';
    }
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  // Originals carry their embedded metadata, so hiding metadata turns downloads off (upstream rule).
  $effect(() => {
    if (!showMetadata && allowDownload) {
      allowDownload = false;
    }
  });

  const expiryFromNow = () => {
    if (preset === 'never') {
      return null;
    }
    if (preset === 'custom') {
      const at = Date.parse(customAt);
      return Number.isFinite(at) ? new Date(at).toISOString() : null;
    }
    const found = PRESETS.find((item) => item.id === preset);
    return found?.ms ? new Date(Date.now() + found.ms).toISOString() : null;
  };
  /**
   * FL-887: when an upload-only link ends: a number of days from now, or the end of the day picked.
   * FL-2311: the day the link already ends on keeps its exact end, so saving an unchanged link (or changing
   * only its other settings) never moves the end to 23:59 that day and keeps it open hours longer.
   */
  const uploadExpiryFromNow = () => {
    if (uploadEnds === 'date' && link?.uploadOnly && link.expiresAt && uploadEndDate === linkEndDate(link.expiresAt)) {
      return link.expiresAt;
    }
    if (uploadEnds === 'date') {
      const at = uploadEndDate ? new Date(`${uploadEndDate}T23:59:59`) : undefined;
      return at && Number.isFinite(at.getTime()) ? at.toISOString() : null;
    }
    const days = UPLOAD_ENDS.find((item) => item.id === uploadEnds)?.days ?? 7;
    return new Date(Date.now() + days * DAY).toISOString();
  };

  /** For the preview. Saving counts a preset from the moment of saving, however long the form sat open. */
  const expiresAt = $derived.by(expiryFromNow);

  const expiryHint = $derived(
    (expiresAt
      ? $t('frameleaf_sharing.expires_at', {
          values: { date: formatDateTime(expiresAt, { dateStyle: 'medium', timeStyle: 'short' }, $locale) },
        })
      : $t('frameleaf_sharing.never_expires_hint')) +
      // FL-922: says where the starting choice came from, while it is still the choice.
      (!link && defaultDays && defaultPreset !== 'custom' && preset === defaultPreset
        ? ' ' +
          $t('frameleaf_link_expiry_form_default', {
            values: { after: $t('frameleaf_link_expiry_days', { values: { count: defaultDays } }) },
          })
        : ''),
  );

  const createdUrl = $derived(created ? asUrl(created) : '');
  /** FL-788: a link to one photo also offers its image file's address, for embedding elsewhere. */
  const createdImageUrl = $derived(created ? asDirectImageUrl(created) : '');

  /* ---- AL-25: the preview aside (SharedLinkForm.jsx:137-171, 486-505) ---- */
  /** FL-2249: an upload-only link ends on its own choice (1 day, 1 week, …), not on the ordinary link's expiry. */
  const previewExpiresAt = $derived(uploadOnly ? uploadExpiryFromNow() : expiresAt);
  const hasPassword = $derived(editing ? (removePassword ? false : password ? true : !!link?.password) : !!password);
  const previewBadges = $derived(
    sharedLinkBadges(
      uploadOnly
        ? {
            expiresAt: previewExpiresAt,
            password: null,
            allowDownload: false,
            allowUpload: true,
            showMetadata: false,
          }
        : { expiresAt, password: hasPassword ? 'set' : null, allowDownload, allowUpload, showMetadata },
    ),
  );
  const badgeIcons: Record<SharedLinkBadgeId, string> = {
    expired: mdiClockOutline,
    password: mdiLockOutline,
    download: mdiDownloadOutline,
    upload: mdiUpload,
    metadata: mdiInformationOutline,
    expiry: mdiClockOutline,
  };
  const expiresLabel = (at: string) =>
    $t('frameleaf_sharing.badge_expires', { values: { when: relativeTime(at, Date.now(), $locale ?? undefined) } });
  const badgeLabel = (id: SharedLinkBadgeId, at?: string) => {
    switch (id) {
      case 'expired': {
        return $t('expired');
      }
      case 'password': {
        return $t('password');
      }
      case 'download': {
        return $t('frameleaf_sharing.badge_downloads');
      }
      case 'upload': {
        return $t('frameleaf_sharing.badge_uploads');
      }
      case 'metadata': {
        return $t('frameleaf_sharing.badge_metadata');
      }
      case 'expiry': {
        return expiresLabel(at ?? new Date().toISOString());
      }
    }
  };
  /** The address the link will have: its custom one once free, or the one it already has. */
  const previewUrl = $derived.by(() => {
    const free = availability === 'available' && slug.trim();
    if (free) {
      // the address the new slug would give, not the link's current one
      return asUrl({ ...link, slug: free, key: link?.key ?? '', url: null } as SharedLinkResponseDto);
    }
    return link ? asUrl(link) : '';
  });
  const expirySummary = $derived(
    previewExpiresAt
      ? $t('frameleaf_sharing.summary_expires', { values: { label: expiresLabel(previewExpiresAt) } })
      : $t('frameleaf_sharing.summary_never_expires'),
  );
  /** FL-2249: an upload-only link shows visitors nothing, so its summary says that, not what an ordinary link shows. */
  const viewerSummary = $derived(
    uploadOnly
      ? [$t('frameleaf_upload_link.upload_only_description'), expirySummary].join(' ')
      : [
          $t(
            showMetadata
              ? 'frameleaf_sharing.summary_items_with_metadata'
              : 'frameleaf_sharing.summary_items_without_metadata',
            { values: { count: itemCount } },
          ),
          $t(
            allowDownload
              ? allowUpload
                ? 'frameleaf_sharing.summary_download_upload'
                : 'frameleaf_sharing.summary_download_only'
              : allowUpload
                ? 'frameleaf_sharing.summary_upload_only'
                : 'frameleaf_sharing.summary_no_download',
          ),
          $t(hasPassword ? 'frameleaf_sharing.summary_password' : 'frameleaf_sharing.summary_no_password'),
          expirySummary,
        ].join(' '),
  );

  /** The Copy button shows a tick for a moment once the address is on the clipboard. */
  const COPIED_MS = 1500;
  let copied = $state(false);
  let copiedTimer: ReturnType<typeof setTimeout> | undefined;
  onDestroy(() => clearTimeout(copiedTimer));

  async function copyCreated() {
    try {
      await writeToClipboard(createdUrl);
      copyStatus = $t('frameleaf_sharing.link_copied');
      copied = true;
      clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => (copied = false), COPIED_MS);
    } catch {
      copyStatus = $t('frameleaf_sharing.copy_unavailable');
    }
  }

  async function copyCreatedImage() {
    try {
      await writeToClipboard(createdImageUrl);
      copyStatus = $t('frameleaf_sharing.image_link_copied');
    } catch {
      copyStatus = $t('frameleaf_sharing.copy_unavailable');
    }
  }

  const onSlugTaken = () => {
    refusedSlug = slug.trim();
    error = $t('frameleaf_sharing.slug_taken');
  };

  async function submitUploadOnly() {
    const savedExpiry = uploadExpiryFromNow();
    if (!savedExpiry || (!editing && Date.parse(savedExpiry) <= Date.now())) {
      error = $t('frameleaf_upload_link.invalid_date');
      return;
    }
    const options = {
      uploadOnly: true,
      askUploaderName,
      uploadLimit: uploadLimit === 'none' ? null : Number(uploadLimit),
      allowUpload: true,
      allowDownload: false,
      showMetadata: false,
      expiresAt: savedExpiry,
    };
    saving = true;
    error = '';
    try {
      if (editing && link) {
        if (await handleUpdateSharedLink(link, options, { onSlugTaken })) {
          onSaved?.();
        }
      } else {
        const saved = await handleCreateSharedLink({ type, albumId, ...options }, { onSlugTaken });
        if (saved) {
          created = saved;
        }
      }
    } finally {
      saving = false;
    }
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (uploadOnly) {
      await submitUploadOnly();
      return;
    }
    if (availability === 'invalid' || availability === 'taken') {
      error = slugMessage;
      return;
    }
    // A new link must expire in the future (SharedLinkForm.jsx:185-193); an existing, already
    // expired link can still be edited without moving its date.
    if (preset === 'custom' && (!expiresAt || (!editing && Date.parse(expiresAt) <= Date.now()))) {
      error = $t('frameleaf_sharing.invalid_expiry');
      return;
    }
    const savedExpiry = expiryFromNow();
    saving = true;
    error = '';
    try {
      if (editing && link) {
        const success = await handleUpdateSharedLink(
          link,
          {
            description,
            slug: slug.trim() || null,
            allowDownload,
            webSizeOnly: allowDownload && webSizeOnly,
            ...(type === SharedLinkType.Album && { includeSubAlbums }),
            allowUpload,
            showMetadata,
            expiresAt: savedExpiry,
            password: removePassword ? null : password || undefined,
          },
          { onSlugTaken },
        );
        if (success) {
          onSaved?.();
        }
      } else {
        const saved = await handleCreateSharedLink(
          {
            type,
            albumId,
            assetIds: target?.assetIds,
            description,
            slug: slug.trim() || null,
            allowDownload,
            webSizeOnly: allowDownload && webSizeOnly,
            ...(type === SharedLinkType.Album && { includeSubAlbums }),
            allowUpload,
            showMetadata,
            expiresAt: savedExpiry,
            password: password || null,
          },
          { onSlugTaken },
        );
        if (saved) {
          created = saved;
        }
      }
    } finally {
      // The password value never leaves this pending submission; drop it now
      // whether or not the save succeeded.
      password = '';
      saving = false;
    }
  }
</script>

{#if created}
  <div class="slf-created fl-reveal">
    {#if created.uploadOnly}
      <p>{$t('frameleaf_upload_link.created_lead')}</p>
      {#if created.expiresAt}
        <p class="slf-muted">
          {created.uploadLimit
            ? $t('frameleaf_upload_link.created_ends', {
                values: {
                  ends: formatDateTime(created.expiresAt, { dateStyle: 'full' }, $locale),
                  count: created.uploadLimit,
                },
              })
            : $t('frameleaf_upload_link.created_ends_no_limit', {
                values: { ends: formatDateTime(created.expiresAt, { dateStyle: 'full' }, $locale) },
              })}
        </p>
      {/if}
    {:else}
      <p>
        {created.password
          ? $t('frameleaf_sharing.link_ready_body_password', { values: { name: created.description || name } })
          : $t('frameleaf_sharing.link_ready_body', { values: { name: created.description || name } })}
      </p>
    {/if}
    <label>
      {$t('frameleaf_sharing.link_address')}
      <input
        bind:this={addressInput}
        readonly
        value={createdUrl}
        onfocus={(event) => event.currentTarget.select()}
        aria-describedby="{ids}-created-status"
      />
    </label>
    <div class="slf-created-actions">
      <button type="button" onclick={() => void copyCreated()}>
        {#if copied}
          <span class="slf-copied"><Icon icon={mdiCheck} size="18" /></span>
        {:else}
          <Icon icon={mdiContentCopy} size="18" />
        {/if}
        {$t('frameleaf_sharing.copy')}
      </button>
      {#if createdImageUrl}
        <button type="button" onclick={() => void copyCreatedImage()}>
          <Icon icon={mdiImageOutline} size="18" />
          {$t('frameleaf_sharing.copy_image_link')}
        </button>
      {/if}
      <button type="button" aria-pressed={showQr} onclick={() => (showQr = !showQr)}>
        <Icon icon={mdiQrcode} size="18" />
        {$t('frameleaf_sharing.qr_code')}
      </button>
      <a class="button" href={createdUrl} target="_blank" rel="noopener noreferrer">
        <Icon icon={mdiOpenInNew} size="18" />
        {$t('open')}
      </a>
    </div>
    {#if showQr}
      <div class="slf-qr">
        <QrCode
          value={createdUrl}
          label={$t('view_qr_code')}
          copyLabel={$t('copy_link')}
          downloadLabel={$t('download')}
          errorLabel={$t('frameleaf_sharing.qr_error')}
          fileName={created.slug || undefined}
          showActions={false}
        />
      </div>
    {/if}
    <span id="{ids}-created-status" class="slf-status" role="status" aria-live="polite">{copyStatus}</span>
  </div>
{:else}
  {#if !compact}
    <p class="slf-target">
      {type === SharedLinkType.Album
        ? $t('album_with_link_access')
        : $t('frameleaf_sharing.items_selected', { values: { count: itemCount } })}
      {#if name}<strong>{name}</strong>{/if}
    </p>
  {/if}

  <div class="slf-grid" class:is-compact={compact}>
    <form id={formId} class="slf-fields" aria-busy={saving} onsubmit={submit} novalidate>
      {#if type === SharedLinkType.Album}
        <div class="slf-toggles">
          <div class="slf-toggle">
            <span>
              <strong>{$t('frameleaf_upload_link.upload_only')}</strong>
              <small id="{ids}-upload-only-hint">{$t('frameleaf_upload_link.upload_only_description')}</small>
            </span>
            <span class="slf-toggle-control">
              <Toggle
                label={$t('frameleaf_upload_link.upload_only')}
                bind:checked={uploadOnly}
                onLabel={$t('enabled')}
                offLabel={$t('disabled')}
                describedBy="{ids}-upload-only-hint"
              />
            </span>
          </div>
        </div>
      {/if}

      {#if uploadOnly}
        <p class="slf-lead">{$t('frameleaf_upload_link.create_lead', { values: { album: name } })}</p>

        <fieldset class="slf-upload-ends">
          <legend>{$t('frameleaf_upload_link.ends')}</legend>
          <div class="slf-segments" role="radiogroup" aria-describedby="{ids}-upload-ends-hint">
            {#each UPLOAD_ENDS as item (item.id)}
              <label class="slf-segment" class:is-selected={uploadEnds === item.id}>
                <input type="radio" name="{ids}-upload-ends" value={item.id} bind:group={uploadEnds} />
                {item.label()}
              </label>
            {/each}
          </div>
          {#if uploadEnds === 'date'}
            <label>
              {$t('frameleaf_upload_link.end_date')}
              <input
                type="date"
                bind:value={uploadEndDate}
                min={toLocalInputValue(new Date().toISOString()).slice(0, 10)}
              />
            </label>
          {/if}
          <small id="{ids}-upload-ends-hint">{$t('frameleaf_upload_link.ends_help')}</small>
        </fieldset>

        <div class="slf-toggles">
          <div class="slf-toggle">
            <span>
              <strong>{$t('frameleaf_upload_link.ask_name')}</strong>
              <small id="{ids}-ask-name-hint">{$t('frameleaf_upload_link.ask_name_help')}</small>
            </span>
            <span class="slf-toggle-control">
              <Toggle
                label={$t('frameleaf_upload_link.ask_name')}
                bind:checked={askUploaderName}
                onLabel={$t('enabled')}
                offLabel={$t('disabled')}
                describedBy="{ids}-ask-name-hint"
              />
            </span>
          </div>
        </div>

        <div class="slf-field">
          <label for="{ids}-upload-limit">{$t('frameleaf_upload_link.limit')}</label>
          <select
            id="{ids}-upload-limit"
            class="slf-limit"
            bind:value={uploadLimit}
            aria-describedby="{ids}-upload-limit-hint"
          >
            <option value="none">{$t('frameleaf_upload_link.limit_none')}</option>
            {#each uploadLimitChoices as count (count)}
              <option value={String(count)}>{$t('frameleaf_upload_link.limit_items', { values: { count } })}</option>
            {/each}
          </select>
          <small id="{ids}-upload-limit-hint">{$t('frameleaf_upload_link.limit_help')}</small>
        </div>

        {#if error}
          <p class="slf-error" role="alert">
            <Icon icon={mdiAlertCircleOutline} size="16" aria-hidden={true} />
            {error}
          </p>
        {/if}
      {:else}
        <label>
          {$t('description')}
          <input
            bind:value={description}
            maxlength="500"
            data-initial-focus
            placeholder={$t('frameleaf_sharing.description_placeholder')}
          />
        </label>

        <div class="slf-field">
          <label for="{ids}-password">{$t('password')}</label>
          <div class="slf-password">
            <input
              id="{ids}-password"
              type={showPassword ? 'text' : 'password'}
              autocomplete="new-password"
              bind:value={password}
              maxlength="120"
              disabled={removePassword}
              aria-describedby="{ids}-password-hint"
              placeholder={editing && link?.password && !removePassword
                ? $t('frameleaf_sharing.password_set_hint')
                : $t('frameleaf_sharing.password_placeholder')}
            />
            <button
              type="button"
              class="icon fl-control"
              aria-pressed={showPassword}
              aria-label={showPassword ? $t('hide_password') : $t('show_password')}
              title={showPassword ? $t('hide_password') : $t('show_password')}
              onclick={() => (showPassword = !showPassword)}
            >
              <Icon icon={showPassword ? mdiEyeOffOutline : mdiEyeOutline} size="18" />
            </button>
          </div>
          {#if editing && link?.password}
            <label class="slf-inline">
              <input type="checkbox" bind:checked={removePassword} />
              {$t('frameleaf_sharing.remove_password')}
            </label>
          {/if}
          <small id="{ids}-password-hint">{$t('frameleaf_sharing.password_hint')}</small>
        </div>

        <div class="slf-field">
          <label for="{ids}-slug">{$t('frameleaf_sharing.custom_address')}</label>
          <div class="slf-slug">
            <span aria-hidden="true">/s/</span>
            <input
              id="{ids}-slug"
              value={slug}
              maxlength="48"
              spellcheck="false"
              autocapitalize="off"
              placeholder={$t('frameleaf_sharing.slug_placeholder')}
              aria-describedby="{ids}-slug-hint"
              aria-invalid={availability === 'invalid' || availability === 'taken'}
              oninput={(event) => {
                slug = typingSlug(event.currentTarget.value);
                event.currentTarget.value = slug;
              }}
              onblur={() => (slug = normalizeSlug(slug))}
            />
          </div>
          <small id="{ids}-slug-hint" class="slf-slug-status" data-status={availability} role="status">
            {slugMessage}
          </small>
          {#if editing && link && (slug.trim() || null) !== (link.slug || null)}
            <p class="slf-warning" role="status">
              <Icon icon={mdiAlertOutline} size="16" aria-hidden={true} />
              {$t('frameleaf_sharing.slug_change_warning')}
            </p>
          {/if}
        </div>

        <!--
        One bordered group of rows, each with the app's own switch (Toggle), which also says its
        state in words. Metadata first: downloads depend on it, so the switch that unlocks them
        comes before them.
      -->
        <div class="slf-toggles">
          <div class="slf-toggle">
            <span>
              <strong>{$t('show_metadata')}</strong>
              <small id="{ids}-metadata-hint">{$t('frameleaf_sharing.show_metadata_description')}</small>
            </span>
            <span class="slf-toggle-control">
              <Toggle
                label={$t('show_metadata')}
                bind:checked={showMetadata}
                onLabel={$t('enabled')}
                offLabel={$t('disabled')}
                describedBy="{ids}-metadata-hint"
              />
            </span>
          </div>
          <div class="slf-toggle slf-dependent" class:is-off={!showMetadata}>
            <span>
              <strong>{$t('frameleaf_sharing.allow_download')}</strong>
              <small id="{ids}-download-hint">
                {showMetadata
                  ? $t('frameleaf_sharing.allow_download_description')
                  : $t('frameleaf_sharing.download_needs_metadata')}
              </small>
            </span>
            <span class="slf-toggle-control">
              <Toggle
                label={$t('frameleaf_sharing.allow_download')}
                bind:checked={allowDownload}
                onLabel={$t('enabled')}
                offLabel={$t('disabled')}
                disabled={!showMetadata}
                describedBy="{ids}-download-hint"
              />
            </span>
          </div>
          {#if allowDownload}
            <div class="slf-toggle">
              <span>
                <strong>{$t('frameleaf_sharing.web_size_only')}</strong>
                <small id="{ids}-web-size-hint">{$t('frameleaf_sharing.web_size_only_description')}</small>
              </span>
              <span class="slf-toggle-control">
                <Toggle
                  label={$t('frameleaf_sharing.web_size_only')}
                  bind:checked={webSizeOnly}
                  onLabel={$t('enabled')}
                  offLabel={$t('disabled')}
                  describedBy="{ids}-web-size-hint"
                />
              </span>
            </div>
          {/if}
          <div class="slf-toggle">
            <span>
              <strong>{$t('frameleaf_sharing.allow_upload')}</strong>
              <small id="{ids}-upload-hint">{$t('frameleaf_sharing.allow_upload_description')}</small>
            </span>
            <span class="slf-toggle-control">
              <Toggle
                label={$t('frameleaf_sharing.allow_upload')}
                bind:checked={allowUpload}
                onLabel={$t('enabled')}
                offLabel={$t('disabled')}
                describedBy="{ids}-upload-hint"
              />
            </span>
          </div>
          {#if type === SharedLinkType.Album && (descendantCount > 0 || includeSubAlbums)}
            <div class="slf-toggle">
              <span>
                <strong>{includeLabel}</strong>
                <small id="{ids}-sub-albums-hint"
                  >{$t(
                    isSpace
                      ? 'frameleaf_sharing.include_space_albums_description'
                      : 'frameleaf_sharing.include_sub_albums_description',
                  )}</small
                >
              </span>
              <span class="slf-toggle-control">
                <Toggle
                  label={includeLabel}
                  bind:checked={includeSubAlbums}
                  onLabel={$t('enabled')}
                  offLabel={$t('disabled')}
                  describedBy="{ids}-sub-albums-hint"
                />
              </span>
            </div>
          {/if}
        </div>

        <div class="slf-expiry">
          <label>
            {$t('frameleaf_sharing.expires')}
            <select bind:value={preset}>
              {#each PRESETS as item (item.id)}
                <option value={item.id}>{presetLabel(item)}</option>
              {/each}
              <option value="custom">{$t('frameleaf_sharing.custom_expiry')}</option>
            </select>
          </label>
          {#if preset === 'custom'}
            <label>
              {$t('frameleaf_sharing.expiry_date_time')}
              <input type="datetime-local" bind:value={customAt} min={toLocalInputValue(new Date().toISOString())} />
            </label>
          {/if}
        </div>
        <small>{expiryHint}</small>

        {#if error}
          <p class="slf-error" role="alert">
            <Icon icon={mdiAlertCircleOutline} size="16" aria-hidden={true} />
            {error}
          </p>
        {/if}

        {#if editing && link}
          <div class="slf-qr">
            <QrCode
              value={asUrl(link)}
              label={$t('view_qr_code')}
              copyLabel={$t('copy_link')}
              downloadLabel={$t('download')}
              errorLabel={$t('frameleaf_sharing.qr_error')}
              fileName={link.slug || undefined}
              showActions={true}
            />
          </div>
        {/if}
      {/if}
    </form>

    <aside class="slf-preview" aria-label={$t('frameleaf_sharing.link_preview')}>
      {#if !compact && !uploadOnly}
        <!-- The same cover a card on the Shared links page has. An upload-only link shows visitors nothing (FL-2249). -->
        <AssetCollage ids={previewIds} count={itemCount} large />
      {/if}
      <div class="slf-preview-body">
        <strong>{description.trim() || name}</strong>
        <small>
          {type === SharedLinkType.Album
            ? $t('frameleaf_sharing.preview_album', { values: { name } })
            : $t('frameleaf_sharing.preview_individual')} · {$t('frameleaf_sharing.individual_items', {
            values: { count: itemCount },
          })}
        </small>
        <p class="slf-url">
          <Icon icon={mdiLinkVariant} size="16" aria-hidden={true} />
          {#if previewUrl}
            <span>{previewUrl}</span>
          {:else}
            <span class="slf-muted">{$t('frameleaf_sharing.preview_address_pending')}</span>
          {/if}
        </p>
        <ul class="slf-badges" aria-label={$t('frameleaf_sharing.link_details')}>
          {#each previewBadges as badge (badge.id)}
            <li class="slf-badge" data-tone={badge.tone}>
              <Icon icon={badgeIcons[badge.id]} size="14" aria-hidden={true} />
              {badgeLabel(badge.id, badge.at)}
            </li>
          {/each}
        </ul>
        <p class="slf-summary">{viewerSummary}</p>
        <!-- FL-915: a saved link's views, downloads and last visit, beside its preview. -->
        {#if link}<SharedLinkStats {link} />{/if}
      </div>
    </aside>
  </div>
{/if}

<style>
  /* FL-887: the upload-only link's choices (mock screen 6), with the mock's generous spacing. */
  .slf-lead {
    color: var(--fl-muted);
    line-height: 1.6;
  }
  .slf-upload-ends {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-3);
    margin: 0;
    padding: 0;
    border: 0;
  }
  .slf-upload-ends legend {
    margin-bottom: var(--fl-space-3);
    font-weight: 560;
  }
  .slf-segments {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-1);
    padding: var(--fl-space-1);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .slf-segment {
    position: relative;
    padding: var(--fl-space-2) var(--fl-space-4);
    border-radius: var(--fl-radius-control);
    cursor: pointer;
  }
  .slf-segment input {
    position: absolute;
    opacity: 0;
    pointer-events: none;
  }
  .slf-segment.is-selected {
    background: var(--fl-panel);
    font-weight: 600;
  }
  .slf-segment:focus-within {
    outline: 2px solid var(--fl-accent);
  }
  .slf-limit {
    max-width: 16rem;
  }

  /* The form beside its preview (sharing.css:303-308); one column under 1000px (sharing.css:1275-1281). */
  .slf-grid {
    display: grid;
    grid-template-columns: minmax(0, 1.15fr) minmax(260px, 0.85fr);
    gap: var(--fl-space-6);
    align-items: start;
  }
  .slf-grid.is-compact {
    grid-template-columns: minmax(0, 1fr);
  }
  @media (max-width: 1000px) {
    .slf-grid {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  /* The preview card stays in view while a long form scrolls beside it (sharing.css:478-490). */
  .slf-preview {
    position: sticky;
    top: 0;
    display: flex;
    flex-direction: column;
    background: var(--fl-raised);
    border-radius: var(--fl-radius-card);
    overflow: hidden;
    --fl-collage-aspect: 16 / 9;
    --fl-collage-gap: var(--fl-panel);
  }
  :global(.frameleaf[data-theme='light']) .slf-preview {
    border: 1px solid var(--fl-border);
  }
  .slf-grid.is-compact .slf-preview {
    position: static;
  }
  @media (max-width: 1000px) {
    .slf-preview {
      position: static;
    }
  }
  .slf-preview-body {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-2);
    padding: var(--fl-space-4) var(--fl-space-4);
    min-width: 0;
  }
  .slf-preview-body > strong {
    font-size: 15px;
    font-weight: 580;
    overflow-wrap: anywhere;
  }
  .slf-preview-body > small {
    margin-top: calc(-1 * var(--fl-space-1));
    font-size: var(--fl-font-small);
  }
  .slf-url {
    display: flex;
    align-items: flex-start;
    gap: var(--fl-space-2);
    margin: var(--fl-space-half) 0;
    font-size: var(--fl-font-small);
    overflow-wrap: anywhere;
    word-break: break-all;
  }
  .slf-url :global(svg) {
    flex-shrink: 0;
    margin-top: 1px; /* fl-tokens-allow: hairline under the 2px step */
    color: var(--fl-muted);
  }
  .slf-muted {
    color: var(--fl-muted);
  }
  .slf-badges {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
  }
  .slf-badge {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    font-size: var(--fl-font-micro);
    line-height: 1;
    color: var(--fl-muted);
    background: var(--fl-raised);
    border-radius: var(--fl-radius-pill);
    padding: var(--fl-space-2) var(--fl-space-3);
  }
  .slf-badge[data-tone='danger'] {
    color: var(--fl-danger);
    background: color-mix(in srgb, var(--fl-danger), transparent 86%);
  }
  .slf-badge[data-tone='info'] {
    color: var(--fl-teal);
    background: color-mix(in srgb, var(--fl-teal), transparent 86%);
  }
  .slf-summary {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.55;
  }
  .slf-slug-status[data-status='available'] {
    color: var(--fl-teal);
  }
  .slf-slug-status[data-status='invalid'],
  .slf-slug-status[data-status='taken'] {
    color: var(--fl-danger);
  }
  .slf-target {
    color: var(--fl-muted);
    font-size: 0.875rem;
  }
  /* Beside the form the preview card already names what is shared, as in the design. */
  @media (min-width: 1001px) {
    .slf-target {
      display: none;
    }
  }
  .slf-fields {
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }
  label {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-2);
    font-size: 0.875rem;
  }
  input,
  select {
    background: var(--fl-raised);
    color: var(--fl-text);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius);
    padding: var(--fl-space-2) var(--fl-space-3);
  }
  /* A label, its field and the note under it (sharing.css:319-324). */
  .slf-field {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-2);
    font-size: 0.875rem;
  }
  .slf-password {
    display: flex;
    gap: 0.5rem;
  }
  .slf-password input {
    flex: 1;
  }
  .slf-password button {
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius);
    color: var(--fl-text);
  }
  .slf-inline {
    flex-direction: row;
    align-items: center;
    gap: 0.5rem;
  }
  small {
    color: var(--fl-muted);
  }
  /* A caution and a refusal, each a tinted note with its icon (sharing.css:372-396). */
  .slf-warning,
  .slf-error {
    display: flex;
    align-items: flex-start;
    gap: var(--fl-space-2);
    margin: var(--fl-space-1) 0 0;
    padding: var(--fl-space-3);
    border-radius: var(--fl-radius-control);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  .slf-warning {
    color: var(--fl-warning);
    background: color-mix(in srgb, var(--fl-warning), transparent 88%);
  }
  .slf-error {
    color: var(--fl-danger);
    background: color-mix(in srgb, var(--fl-danger), transparent 88%);
  }
  .slf-warning :global(svg),
  .slf-error :global(svg) {
    flex-shrink: 0;
    margin-top: 1px; /* fl-tokens-allow: hairline under the 2px step */
  }
  /* The options as one bordered group of rows (sharing.css:397-433). */
  .slf-toggles {
    display: flex;
    flex-direction: column;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    overflow: hidden;
  }
  .slf-toggle {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-4);
    padding: var(--fl-space-3) var(--fl-space-4);
  }
  .slf-toggle + .slf-toggle {
    border-top: 1px solid var(--fl-border);
  }
  .slf-toggle strong {
    font-size: var(--fl-font-size);
    font-weight: 540;
  }
  .slf-toggle small {
    font-size: var(--fl-font-small);
  }
  /* Downloads follow "Show metadata": dimmed while that is off, so the dependency is visible. */
  .slf-dependent {
    transition: opacity var(--fl-motion-fast) var(--fl-ease);
  }
  .slf-dependent.is-off {
    opacity: 0.5;
  }
  /* "Expires" beside its date and time where both fit, one under the other where they do not. */
  .slf-expiry {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
    gap: var(--fl-space-3);
  }
  .slf-qr {
    display: flex;
    justify-content: center;
    padding: 0.5rem 0;
  }
  .slf-toggle > span:first-child {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-1);
    min-width: 0;
  }
  /* The switch keeps its width, state word included; the text beside it wraps. */
  .slf-toggle-control {
    flex: none;
  }
  .slf-slug {
    display: flex;
    align-items: stretch;
    gap: var(--fl-space-2);
  }
  /* The fixed start of the address, boxed like the field it leads into (sharing.css:339-349). */
  .slf-slug span {
    display: inline-flex;
    align-items: center;
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: color-mix(in srgb, var(--fl-raised), var(--fl-canvas) 40%);
    color: var(--fl-muted);
    font-family: inherit;
    font-variant-numeric: tabular-nums;
    font-size: var(--fl-font-small);
  }
  .slf-slug input {
    flex: 1;
  }
  .slf-password button.icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: var(--fl-control-height);
  }
  .slf-created {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }
  .slf-created p {
    margin: 0;
  }
  /* The new address is ringed in the accent for a moment, so the eye lands on what was made. */
  .slf-created input {
    animation: slf-address-ready calc(var(--fl-motion-slow) * 5) var(--fl-ease) both;
  }
  @keyframes slf-address-ready {
    from {
      box-shadow: 0 0 0 3px var(--fl-accent-soft);
      border-color: var(--fl-accent);
    }
  }
  .slf-copied {
    display: inline-flex;
    color: var(--fl-accent);
    animation: fl-pop-in var(--fl-duration-pop) var(--fl-spring) both;
  }
  .slf-created-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .slf-created-actions button,
  .slf-created-actions .button,
  button[type='button']:not(.icon) {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    min-height: 40px;
    padding: 0 1rem;
    background: var(--fl-raised);
    color: var(--fl-text);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius);
    text-decoration: none;
  }
  .slf-created-actions button[aria-pressed='true'] {
    border-color: var(--fl-accent);
  }
  .slf-status {
    color: var(--fl-muted);
    font-size: 0.875rem;
    min-height: 1.25rem;
  }
</style>
