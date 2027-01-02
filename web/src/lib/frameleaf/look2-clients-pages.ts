import type { Translations } from 'svelte-i18n';
import type { PageIconName } from '$lib/frameleaf/page-icons';
import type { ClientsSection, OrdersPart, StudioSection } from '$lib/frameleaf/photography/pages';

/** How 2.0 groups the Clients pages in its sidebar. Every page about the business is in exactly one group. */
export const clientsGroups: { name: Translations | null; pages: ('shoots' | StudioSection)[] }[] = [
  { name: null, pages: ['shoots', 'booking-types', 'inquiries'] },
  {
    name: 'frameleaf_clients2_group_money',
    pages: ['contracts', 'invoices', 'payment-links', 'payments', 'print-store'],
  },
  {
    name: 'frameleaf_clients2_group_studio',
    pages: ['website', 'branding', 'watermarks', 'campaigns', 'publishing', 'settings'],
  },
];

/** Each page's icon in that sidebar. */
export const clientsIcons: Record<'shoots' | StudioSection, PageIconName> = {
  shoots: 'clients',
  'booking-types': 'bookings',
  inquiries: 'inquiries',
  contracts: 'contracts',
  invoices: 'invoices',
  'payment-links': 'sharedLinks',
  payments: 'payments',
  'print-store': 'printStore',
  website: 'website',
  branding: 'create',
  watermarks: 'watermarks',
  campaigns: 'campaigns',
  publishing: 'publishing',
  settings: 'settings',
};

type StepPage = { section: Exclude<ClientsSection, StudioSection>; name: Translations };
export type ShootStep = { id: string; name: Translations; part?: OrdersPart; pages: StepPage[] };

/** The four steps along the top of a shoot. A step with more than one page shows them as chips. */
export const shootSteps: ShootStep[] = [
  {
    id: 'photos',
    name: 'photos',
    pages: [
      { section: 'shoots', name: 'frameleaf_clients2_page_all_photos' },
      { section: 'intake', name: 'frameleaf_clients2_page_arrange' },
    ],
  },
  {
    id: 'picks',
    name: 'frameleaf_clients2_step_picks',
    pages: [
      { section: 'workflow', name: 'frameleaf_clients2_page_package' },
      { section: 'galleries', name: 'frameleaf_photography_section_gallery' },
      { section: 'presentation', name: 'frameleaf_photography_section_presentation' },
    ],
  },
  { id: 'edit', name: 'frameleaf_photography_flow_edit', part: 'edit', pages: [{ section: 'orders', name: 'edit' }] },
  {
    id: 'deliver',
    name: 'frameleaf_photography_flow_deliver',
    part: 'deliver',
    pages: [{ section: 'orders', name: 'frameleaf_photography_flow_deliver' }],
  },
];

export const stepAt = (section: ClientsSection, part: OrdersPart) =>
  shootSteps.find(({ pages, ...step }) =>
    section === 'orders' ? step.part === part : pages.some((page) => page.section === section),
  );

/** What a page of a shoot is called while the shoot itself is still being read. */
export const shootPageName = (section: ClientsSection, part: OrdersPart): Translations =>
  section === 'shoots'
    ? 'frameleaf_photography_shoots'
    : (stepAt(section, part)?.pages.find((page) => page.section === section)?.name ?? 'frameleaf_photography_shoots');
