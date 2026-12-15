import { defaults, getBaseUrl } from '@frameleaf/sdk';
import { PhotographyError } from './errors';
import type { Watermark } from './workflow-api';

export const shootStages = ['Imported', 'Selected', 'Edited', 'Proofing', 'Delivered'] as const;
export const shootTypes = [
  'Family portrait',
  'Wedding',
  'Portrait',
  'Editorial',
  'Commercial',
  'Event',
  'Personal',
] as const;
export type Shoot = {
  id: string;
  albumId: string | null;
  name: string;
  client: string;
  type: (typeof shootTypes)[number];
  date: string;
  stage: (typeof shootStages)[number];
  unavailable: boolean;
  coverAssetId: string | null;
  /**
   * The cover's thumbhash once its thumbnail exists; null when the server has none (a RAW it cannot
   * develop). Optional: a server from before this field leaves it out, and the cover is requested as before.
   */
  coverThumbhash?: string | null;
  assetCount: number | null;
  /** The shoot brief (approved design, 2026-11-04: Intake › Shoot brief). */
  notes?: string;
  deliveryTarget?: string | null;
  defaultArtist?: string;
  defaultCopyright?: string;
};
export type Workspace = { revision: string | null; shoots: Shoot[] };
/** The shoot's cover asset when it can be shown: no request is made for one the server says has no thumbnail. */
export const shootCover = (shoot: Pick<Shoot, 'coverAssetId' | 'coverThumbhash' | 'unavailable'>) =>
  shoot.coverAssetId && !shoot.unavailable && shoot.coverThumbhash !== null ? shoot.coverAssetId : null;
export type Photo = {
  id: string;
  fileName: string;
  rating: number | null;
  canRate: boolean;
  stackCount: number;
  currentRevisionId: string | null;
  /** FL-863: the photo's faces for culling; absent when it has none. */
  eyes?: PhotoEyes;
};
export type PhotoEyes = {
  faceCount: number;
  closedCount: number;
  softCount: number;
  unscoredCount: number;
  /** The worst checked face's eye quality (0-1), null until one is checked. */
  quality: number | null;
  /** FL-1637: `box` is where the face is, as fractions of the image; absent from an older server. */
  faces: Array<{
    closed: boolean;
    soft: boolean;
    checked: boolean;
    box?: { x: number; y: number; width: number; height: number };
  }>;
};
/**
 * FL-1637: where a face box's label goes: above the box (problem faces, so a group's labels do not cover each
 * other) or below it (good faces), switching sides when the preview has no room for it there, and inside the box's
 * top edge when neither side has room (a face that fills the preview). `previewHeight` is the
 * drawn preview's height in px; 0 before it is measured, when a 200px preview is assumed.
 */
export const eyeLabelPlace = (
  problem: boolean,
  box: { y: number; height: number },
  previewHeight: number,
): 'above' | 'below' | 'inside' => {
  const label = 24; // the label's height with its gap, at the xs font size
  const height = previewHeight || 200;
  const roomAbove = box.y * height >= label;
  const roomBelow = (1 - box.y - box.height) * height >= label;
  if (!roomAbove && !roomBelow) {
    return 'inside';
  }
  return (problem ? roomAbove : !roomBelow) ? 'above' : 'below';
};
/** FL-1637: the eye chips above the contact sheet, one at a time. */
export const eyeFilters = ['closed', 'soft', 'open'] as const;
export type EyeFilter = (typeof eyeFilters)[number];
/** Whether a photo matches an eye chip; `open` means every face was checked and is open and sharp. */
export const matchesEyes = (photo: Pick<Photo, 'eyes'>, filter: EyeFilter | '') => {
  const eyes = photo.eyes;
  if (!filter) {
    return true;
  }
  if (!eyes) {
    return false;
  }
  return filter === 'closed'
    ? eyes.closedCount > 0
    : filter === 'soft'
      ? eyes.softCount > 0
      : eyes.closedCount === 0 && eyes.softCount === 0 && eyes.unscoredCount === 0;
};
/**
 * FL-1637: the photos "Reject closed eyes" marks Rejected: the selection when there is one, else every photo in
 * view, keeping only the ones with closed eyes that the photographer can rate and hasn't rejected yet.
 */
export const closedEyesIn = (inView: Photo[], all: Photo[], selected: string[]) => {
  const chosen = new Set(selected);
  return (chosen.size > 0 ? all.filter((photo) => chosen.has(photo.id)) : inView).filter(
    (photo) => photo.canRate && photo.rating !== -1 && matchesEyes(photo, 'closed'),
  );
};
export type PhotoPage = { nextCursor: string | null; photos: Photo[] };

// Reuse the configured SDK transport, headers and base URL until SDK generation adds these new routes.
const request = async <T>(path: string, method = 'GET', body?: unknown): Promise<T> => {
  const headers = new Headers(defaults.headers as HeadersInit);
  headers.set('Accept', 'application/json');
  if (body !== undefined) {
    headers.set('Content-Type', 'application/json');
  }
  const response = await (defaults.fetch ?? fetch)(`${getBaseUrl()}/photography/shoots${path}`, {
    method,
    headers,
    credentials: 'include',
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    throw new PhotographyError(response.status === 409 ? 'settings_changed' : 'request_failed', response.status);
  }
  return response.status === 204 ? (undefined as T) : response.json();
};
export const loadWorkspace = () => request<Workspace>('');
/** A shoot without a `stage` keeps the one it has. */
export const saveWorkspace = (
  workspace: Omit<Workspace, 'shoots'> & { shoots: (Omit<Shoot, 'stage'> & { stage?: Shoot['stage'] })[] },
) =>
  request<Workspace>('', 'PUT', {
    expectedRevision: workspace.revision,
    shoots: workspace.shoots.map(
      ({ id, albumId, name, client, type, date, stage, notes, deliveryTarget, defaultArtist, defaultCopyright }) => ({
        id,
        albumId,
        name,
        client,
        type,
        date,
        stage,
        ...(notes !== undefined && { notes }),
        ...(deliveryTarget !== undefined && { deliveryTarget }),
        ...(defaultArtist !== undefined && { defaultArtist }),
        ...(defaultCopyright !== undefined && { defaultCopyright }),
      }),
    ),
  });
export const loadPhotos = (id: string, cursor?: string | null) =>
  request<PhotoPage>(`/${encodeURIComponent(id)}/photos${cursor ? '?cursor=' + encodeURIComponent(cursor) : ''}`);
export const ratePhoto = (id: string, assetId: string, rating: number | null) =>
  request<void>(`/${encodeURIComponent(id)}/rating`, 'PATCH', { assetId, rating });

export type Brand = {
  name: string;
  tagline: string;
  email: string;
  phone: string;
  logoInitials: string;
  logoAssetId: string | null;
  color: string;
  background: string;
  textColor: string;
  font: 'editorial' | 'modern' | 'classic';
  watermarkColor: string;
  watermarkOpacity: number;
  watermarkPosition: 'bottom-right' | 'bottom-left' | 'center' | 'top-right';
  watermarkSize: number;
  watermarkPresets?: { id: string; name: string; version: number; watermark: Watermark }[];
  webWatermarkPresetId?: string | null;
  proofWatermarkPresetId?: string | null;
  exportWatermarkPresetId?: string | null;
};
export type Branding = { revision: string | null; brand: Brand; logoUnavailable: boolean };
/** The font stack each brand typography choice previews with. */
export const brandFonts: Record<Brand['font'], string> = {
  editorial: 'Georgia, serif',
  modern: 'system-ui, sans-serif',
  classic: 'Palatino, Georgia, serif',
};
export type LogoPage = { nextCursor: string | null; logos: { id: string; fileName: string }[] };
export const loadBrand = () => request<Branding>('/branding');
export const saveBrand = (
  revision: string | null,
  brand: Omit<Brand, 'logoAssetId'> & { logoAssetId?: string | null },
) => request<Branding>('/branding', 'PUT', { expectedRevision: revision, brand });
export const loadLogos = (cursor?: string | null) =>
  request<LogoPage>(`/branding/logos${cursor ? '?cursor=' + encodeURIComponent(cursor) : ''}`);
export const logoThumbnailUrl = (id: string) =>
  `${getBaseUrl()}/photography/shoots/branding/logos/${encodeURIComponent(id)}/thumbnail`;
