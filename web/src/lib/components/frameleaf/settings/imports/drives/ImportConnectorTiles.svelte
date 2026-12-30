<script lang="ts">
  /**
   * The cloud-drive parts of the Import page (FL-1016; the approved prototype's `ConnectorTiles`):
   * "Your connected drives" once this account has one, "From a cloud drive" with a tile for each kind
   * the server offers, and (FL-1045, FL-1048) "From a photo service or chat app" with Flickr, and
   * WhatsApp and Telegram.
   *
   * Every reading is this account's own (`GET /import-connections`); nobody sees another person's
   * drives. A kind of drive the server does not list (`GET /import-connections/providers`) has no tile,
   * and neither has one whose sign-in Frameleaf Cloud cannot offer this server yet.
   */
  import DriveLabel from '$lib/components/frameleaf/settings/imports/drives/DriveLabel.svelte';
  import Item from '$lib/components/frameleaf/settings/kit/Item.svelte';
  import ItemList from '$lib/components/frameleaf/settings/kit/ItemList.svelte';
  import type { KitTone } from '$lib/components/frameleaf/settings/kit/Pill.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import {
    cloudDriveUrl,
    DRIVE_IDS,
    DRIVE_SOURCES,
    driveChoice,
    driveIdentity,
    isDriveId,
    SIGN_IN_REQUIRED,
    type DriveId,
    type DriveSource,
  } from '$lib/frameleaf/cloud-drives';
  import { formatDate } from '$lib/frameleaf/date-format';
  import { exportPageUrl } from '$lib/frameleaf/service-imports';
  import { locale } from '$lib/stores/preferences.store';
  import {
    getImportConnectionProviders,
    getImportConnections,
    getImportSignIn,
    type ImportConnectionResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiCheck,
    mdiChevronRight,
    mdiImageMultipleOutline,
    mdiMessageImageOutline,
    mdiShieldCheckOutline,
  } from '@mdi/js';
  import type { Translations } from 'svelte-i18n';
  import { onMount } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import { t } from '$lib/frameleaf/american';

  let providers = $state<string[]>([]);
  /** The drives whose sign-in works from this server (`GET /import-connections/{provider}/sign-in`). */
  const canSignIn = new SvelteSet<DriveId>();
  let connections = $state<ImportConnectionResponseDto[]>([]);

  onMount(async () => {
    // Each is its own question: a server that cannot list connections still offers its tiles.
    try {
      const answer = await getImportConnectionProviders();
      providers = answer?.providers ?? [];
    } catch {
      providers = [];
    }
    // ponytail: also hides them on a server not linked to a Frameleaf account, which cannot tell whether
    // Cloud offers them; show `not-linked` too once the provider apps are registered (FL-1747).
    const signIns = DRIVE_IDS.filter((id) => DRIVE_SOURCES[id].signIn && providers.includes(id));
    for (const id of signIns) {
      void getImportSignIn({ provider: id })
        .then((answer) => answer?.available && canSignIn.add(id))
        .catch(() => {});
    }
    try {
      connections = (await getImportConnections()) ?? [];
    } catch {
      connections = [];
    }
  });

  const offered = $derived(
    DRIVE_IDS.filter(
      (id) => !DRIVE_SOURCES[id].service && providers.includes(id) && (!DRIVE_SOURCES[id].signIn || canSignIn.has(id)),
    ).map((id) => DRIVE_SOURCES[id]),
  );

  type ServiceTile = {
    id: string;
    href: string;
    icon: string;
    title: string;
    body: Translations;
    carries: Translations[];
    kept: Translations;
  };
  const smugmugTile: ServiceTile = {
    id: 'smugmug',
    href: cloudDriveUrl({ source: 'smugmug', step: 'connect' }),
    icon: DRIVE_SOURCES.smugmug.icon,
    title: DRIVE_SOURCES.smugmug.name,
    body: DRIVE_SOURCES.smugmug.blurbKey,
    carries: DRIVE_SOURCES.smugmug.carries,
    kept: 'frameleaf_drive_kept',
  };
  const services = $derived<ServiceTile[]>([
    {
      id: 'flickr',
      href: exportPageUrl('flickr'),
      icon: mdiImageMultipleOutline,
      title: 'Flickr',
      body: 'frameleaf_flickr_blurb',
      carries: [
        'frameleaf_flickr_carries_albums',
        'frameleaf_flickr_carries_titles',
        'frameleaf_flickr_carries_tags',
        'frameleaf_flickr_carries_places',
      ],
      kept: 'frameleaf_export_unchanged',
    },
    ...(providers.includes('smugmug') ? [smugmugTile] : []),
    {
      id: 'chats',
      href: exportPageUrl('chat-export'),
      icon: mdiMessageImageOutline,
      title: 'WhatsApp and Telegram',
      body: 'frameleaf_chat_blurb',
      carries: ['frameleaf_chat_carries_albums', 'frameleaf_chat_carries_dates'],
      kept: 'frameleaf_export_unchanged',
    },
  ]);
  const drives = $derived(connections.filter((connection) => isDriveId(connection.provider)));

  const day = (value: string) => formatDate(new Date(value), { day: 'numeric', month: 'long' }, $locale);
  const isToday = (value: string) => new Date(value).toDateString() === new Date().toDateString();
  const titleOf = (source: DriveSource) => (source.titleKey ? $t(source.titleKey) : source.name);

  type Row = {
    connection: ImportConnectionResponseDto;
    source: DriveSource;
    name: string;
    detail: string;
    tone: KitTone;
    status: string;
    note?: string;
    attention: boolean;
  };
  const rows = $derived(
    drives.map((connection): Row => {
      const source = DRIVE_SOURCES[connection.provider as keyof typeof DRIVE_SOURCES];
      const identity = driveIdentity(connection);
      const attention = connection.status === SIGN_IN_REQUIRED;
      const last = connection.lastScanAt;
      let tone: KitTone = 'off';
      let status = $t('frameleaf_drive_row_new');
      let note: string | undefined;
      if (attention) {
        tone = 'warn';
        status =
          source.signIn || source.id === 'smugmug'
            ? $t('frameleaf_drive_row_sign_in')
            : $t('frameleaf_drive_row_password');
        note = last ? $t('frameleaf_drive_row_stale', { values: { date: day(last) } }) : undefined;
      } else if (last && connection.dailyCheck) {
        tone = 'good';
        status = isToday(last)
          ? $t('frameleaf_drive_row_checked_today')
          : $t('frameleaf_drive_row_checked', { values: { date: day(last) } });
      } else if (last) {
        status = $t('frameleaf_drive_row_once');
        note = $t('frameleaf_drive_row_once_note', { values: { date: day(last) } });
      }
      const folders = source.picks ? connection.roots.length : driveChoice(connection.roots).folders.length;
      return {
        connection,
        source,
        name: source.id === 'webdav' ? identity.label || source.name : source.name,
        detail:
          folders > 0
            ? $t('frameleaf_drive_row_detail', {
                values: { account: identity.account, count: folders },
              })
            : identity.account,
        tone,
        status,
        note,
        attention,
      };
    }),
  );
</script>

{#if rows.length > 0}
  <Section title={$t('frameleaf_drive_yours_title')} description={$t('frameleaf_drive_yours_description')}>
    <ItemList>
      {#each rows as row (row.connection.id)}
        <Item
          icon={row.source.icon}
          name={row.name}
          detail={row.detail}
          tone={row.tone}
          status={row.status}
          note={row.note}
        >
          {#snippet measure()}
            <strong class="count"
              >{$t('frameleaf_drive_row_photos', { values: { count: row.connection.importedItems } })}</strong
            >
          {/snippet}
          {#snippet action()}
            <a
              class="open"
              class:primary={row.attention}
              href={cloudDriveUrl({
                source: row.source.id,
                connection: row.connection.id,
                step: row.attention ? 'connected' : undefined,
              })}
              aria-label={$t(row.attention ? 'frameleaf_drive_fix_named' : 'frameleaf_drive_open_named', {
                values: { name: row.name },
              })}
            >
              {row.attention ? $t('frameleaf_drive_fix') : $t('frameleaf_drive_open')}
              <Icon icon={mdiChevronRight} size="18" aria-hidden />
            </a>
          {/snippet}
        </Item>
      {/each}
    </ItemList>
  </Section>
{/if}

{#if offered.length > 0}
  <Section title={$t('frameleaf_drive_cloud_title')} description={$t('frameleaf_drive_cloud_description')}>
    <div class="tiles">
      {#each offered as source (source.id)}
        <a class="tile" href={cloudDriveUrl({ source: source.id, step: 'connect' })}>
          <span class="tile-icon" aria-hidden="true"><Icon icon={source.icon} size="24" /></span>
          <span class="tile-text">
            <span class="tile-title">
              <strong>{titleOf(source)}</strong>
              <DriveLabel>{$t('frameleaf_drive_beta')}</DriveLabel>
            </span>
            <span class="tile-body">{$t(source.blurbKey)}</span>
            <span class="carries">
              {#each source.carries as key (key)}
                <span><Icon icon={mdiCheck} size="14" aria-hidden />{$t(key)}</span>
              {/each}
            </span>
            <span class="kept">
              <Icon icon={mdiShieldCheckOutline} size="16" aria-hidden />{$t('frameleaf_drive_kept')}
            </span>
          </span>
          <span class="chevron" aria-hidden="true"><Icon icon={mdiChevronRight} size="24" /></span>
        </a>
      {/each}
    </div>
  </Section>
{/if}

<Section title={$t('frameleaf_services_title')} description={$t('frameleaf_services_description')}>
  <div class="tiles is-services">
    {#each services as tile (tile.id)}
      <a class="tile" href={tile.href}>
        <span class="tile-icon" aria-hidden="true"><Icon icon={tile.icon} size="24" /></span>
        <span class="tile-text">
          <span class="tile-title">
            <strong>{tile.title}</strong>
            <DriveLabel>{$t('frameleaf_drive_beta')}</DriveLabel>
          </span>
          <span class="tile-body">{$t(tile.body)}</span>
          <span class="carries">
            {#each tile.carries as key (key)}
              <span><Icon icon={mdiCheck} size="14" aria-hidden />{$t(key)}</span>
            {/each}
          </span>
          <span class="kept">
            <Icon icon={mdiShieldCheckOutline} size="16" aria-hidden />{$t(tile.kept)}
          </span>
        </span>
        <span class="chevron" aria-hidden="true"><Icon icon={mdiChevronRight} size="24" /></span>
      </a>
    {/each}
  </div>
</Section>

<style>
  .count {
    font-size: var(--fl-font-callout);
    font-weight: 600;
  }
  .open {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-1);
    min-height: 36px;
    padding: 0 var(--fl-space-3);
    color: var(--fl-text);
    font-size: var(--fl-font-callout);
    text-decoration: none;
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control, 8px);
  }
  .open.primary {
    color: var(--fl-accent-text);
    font-weight: 600;
    background: var(--fl-accent);
    border-color: var(--fl-accent);
  }
  .tiles {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: var(--fl-space-3);
    margin: 0;
    padding: 0 0 var(--fl-space-6);
    list-style: none;
  }
  /* Two tiles, then the third across the full width. */
  .tiles.is-services > .tile:last-child:nth-child(odd) {
    grid-column: 1 / -1;
  }
  .tile {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: start;
    column-gap: var(--fl-space-4);
    padding: var(--fl-space-5);
    color: var(--fl-text);
    text-align: start;
    text-decoration: none;
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    transition:
      background var(--fl-motion-fast) var(--fl-ease),
      border-color var(--fl-motion-fast) var(--fl-ease);
  }
  a.tile:hover {
    background: color-mix(in srgb, var(--fl-text) 6%, var(--fl-raised));
    border-color: color-mix(in srgb, var(--fl-text) 24%, var(--fl-border));
  }
  a.tile:focus-visible,
  .open:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .tile-icon {
    display: grid;
    place-items: center;
    width: 44px;
    height: 44px;
    color: var(--fl-accent);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-space-3);
  }
  .chevron {
    display: inline-flex;
    align-self: center;
    color: var(--fl-muted);
  }
  .tile-text {
    display: grid;
    grid-template-rows: auto auto 1fr auto;
    align-content: start;
    gap: var(--fl-space-2);
    min-width: 0;
    height: 100%;
  }
  .tile-title {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: 24px;
  }
  .tile-title strong {
    font-size: var(--fl-font-size);
    font-weight: 600;
  }
  .tile-body {
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.45;
  }
  .carries {
    display: flex;
    flex-wrap: wrap;
    align-self: start;
    gap: var(--fl-space-1) var(--fl-space-4);
    margin-top: var(--fl-space-1);
    font-size: var(--fl-font-small);
  }
  .carries > span,
  .kept {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
  }
  .carries :global(svg) {
    flex-shrink: 0;
    color: var(--fl-accent);
  }
  .kept {
    margin-top: var(--fl-space-1);
    padding-top: var(--fl-space-3);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    border-top: 1px solid var(--fl-border);
  }
  .kept :global(svg) {
    flex-shrink: 0;
  }
  @container kit (max-width: 760px) {
    .tiles {
      grid-template-columns: 1fr;
    }
  }
  @container kit (max-width: 620px) {
    .tiles {
      padding-bottom: var(--fl-space-4);
    }
    /* Icon, name and arrow on one line; the rest uses the tile's full width. */
    .tile {
      align-items: center;
      gap: var(--fl-space-3);
      padding: var(--fl-space-4);
    }
    .tile-text {
      display: contents;
    }
    .tile-title {
      grid-row: 1;
      grid-column: 2;
    }
    .chevron {
      grid-row: 1;
      grid-column: 3;
    }
    .tile-body,
    .carries,
    .kept {
      grid-column: 1 / -1;
      margin-top: 0;
    }
  }
</style>
