import {
  mdiAccountHeartOutline,
  mdiBrushOutline,
  mdiCalendarOutline,
  mdiClipboardCheckOutline,
  mdiCloudUploadOutline,
  mdiCreditCardOutline,
  mdiEmailOutline,
  mdiFileDocumentOutline,
  mdiFolderDownloadOutline,
  mdiImageMultipleOutline,
  mdiLinkVariant,
  mdiMessageTextOutline,
  mdiPaletteOutline,
  mdiPrinterOutline,
  mdiReceiptTextOutline,
  mdiTune,
  mdiViewDashboardOutline,
  mdiWeb,
} from '@mdi/js';
import type { Translations } from 'svelte-i18n';

type Page = { id: string; name: Translations; icon: string; lead?: Translations };

/** The pages about the business rather than one shoot, in the classic sidebar's order. */
export const studioPages = [
  {
    id: 'contracts',
    name: 'frameleaf_clients_contract_title',
    icon: mdiFileDocumentOutline,
    lead: 'frameleaf_clients_contract_lead',
  },
  {
    id: 'invoices',
    name: 'frameleaf_clients_invoice_title',
    icon: mdiReceiptTextOutline,
    lead: 'frameleaf_clients_invoice_lead',
  },
  { id: 'campaigns', name: 'campaign_title', icon: mdiEmailOutline, lead: 'campaign_lead' },
  {
    id: 'inquiries',
    name: 'frameleaf_studio_site_inquiries',
    icon: mdiMessageTextOutline,
    lead: 'frameleaf_studio_site_inquiries_empty',
  },
  {
    id: 'booking-types',
    name: 'frameleaf_clients_bookings',
    icon: mdiCalendarOutline,
    lead: 'frameleaf_clients_bookings_lead',
  },
  {
    id: 'payment-links',
    name: 'frameleaf_clients_payment_links',
    icon: mdiLinkVariant,
    lead: 'frameleaf_clients_payment_links_lead',
  },
  {
    id: 'payments',
    name: 'frameleaf_clients_payments',
    icon: mdiCreditCardOutline,
    lead: 'frameleaf_clients_payments_lead',
  },
  {
    id: 'print-store',
    name: 'frameleaf_clients_print_store_title',
    icon: mdiPrinterOutline,
    lead: 'frameleaf_clients_print_store_lead',
  },
  { id: 'website', name: 'frameleaf_photography_website', icon: mdiWeb, lead: 'frameleaf_photography_website_lead' },
  {
    id: 'watermarks',
    name: 'frameleaf_photography_watermarks',
    icon: mdiBrushOutline,
    lead: 'frameleaf_photography_watermarks_lead',
  },
  {
    id: 'branding',
    name: 'frameleaf_photography_branding',
    icon: mdiPaletteOutline,
    lead: 'frameleaf_photography_branding_lead',
  },
  {
    id: 'publishing',
    name: 'frameleaf_photography_publishing',
    icon: mdiCloudUploadOutline,
    lead: 'frameleaf_photography_publishing_lead',
  },
  { id: 'settings', name: 'settings', icon: mdiTune, lead: 'frameleaf_clients_settings_lead' },
] as const satisfies Page[];

/** The pages of one shoot after its photographs, in working order. Their names are PhotographyStatus's. */
export const shootPages = [
  { id: 'intake', icon: mdiFolderDownloadOutline, lead: 'frameleaf_photography_intake_lead' },
  { id: 'workflow', icon: mdiAccountHeartOutline, lead: 'frameleaf_photography_workflow_lead' },
  { id: 'orders', icon: mdiClipboardCheckOutline, lead: 'frameleaf_photography_orders_lead' },
  { id: 'galleries', icon: mdiImageMultipleOutline, lead: 'frameleaf_photography_galleries_lead' },
  { id: 'presentation', icon: mdiViewDashboardOutline, lead: 'frameleaf_photography_presentation_lead' },
] as const satisfies Omit<Page, 'name'>[];

export type StudioSection = (typeof studioPages)[number]['id'];
export type ShootSection = (typeof shootPages)[number]['id'];
/** `shoots` is the list of shoots and, with one open, its photographs. */
export type ClientsSection = 'shoots' | StudioSection | ShootSection;
/** 2.0 shows Orders and Delivery as two steps: what to edit, then what to charge for and hand over. */
export type OrdersPart = 'edit' | 'deliver';
export type NextAction = { label: string; icon: string; section: ClientsSection; part?: OrdersPart; rank: number };

export const isShootSection = (value: ClientsSection): value is ShootSection =>
  shootPages.some(({ id }) => id === value);

/** Where in Clients somebody is. A shoot's page needs its shoot. */
export type ClientsPlace = { shoot?: string; section: ClientsSection; part?: OrdersPart };

/**
 * The page an address opens. `inquiries`, `galleries`, `payments` and `booking-types` are in emails and notifications;
 * `website` is too, from before Inquiries had a page of its own, so the Website page is `studio-website`.
 */
export const clientsPlace = (query: Pick<URLSearchParams, 'get'>): ClientsPlace => {
  const shoot = query.get('shoot') ?? undefined;
  const name = query.get('section');
  if (name === 'edit' || name === 'deliver') {
    return shoot ? { shoot, section: 'orders', part: name } : { section: 'shoots' };
  }
  const id = name === 'website' ? 'inquiries' : name === 'studio-website' ? 'website' : name;
  const section = [...studioPages, ...shootPages].find((page) => page.id === id)?.id ?? 'shoots';
  return isShootSection(section) && !shoot ? { section: 'shoots' } : { shoot, section };
};

/** The other way round, as 2.0 writes it. */
export const clientsQuery = ({ shoot, section, part = 'edit' }: ClientsPlace) => {
  const query = new URLSearchParams();
  if (shoot && studioPages.every(({ id }) => id !== section)) {
    query.set('shoot', shoot);
  }
  if (section !== 'shoots') {
    query.set('section', section === 'orders' ? part : section === 'website' ? 'studio-website' : section);
  }
  return query.toString();
};
