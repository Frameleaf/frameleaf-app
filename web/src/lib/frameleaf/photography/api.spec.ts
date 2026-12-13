import {
  closedEyesIn,
  eyeLabelPlace,
  loadPhotos,
  loadWorkspace,
  matchesEyes,
  ratePhoto,
  saveWorkspace,
  shootCover,
  type Photo,
  type Workspace,
} from './api';

const transport = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('@frameleaf/sdk', () => ({
  defaults: { fetch: transport.fetch, headers: { 'x-test-header': 'configured' } },
  getBaseUrl: () => '/custom-api',
}));

beforeEach(() => {
  transport.fetch.mockReset();
});
it('reuses configured transport and removes hydrated fields from CAS writes', async () => {
  const stored: Workspace = {
    revision: 'revision',
    shoots: [
      {
        id: 'shoot',
        albumId: 'album',
        name: 'Portrait',
        client: 'Jamie',
        date: '2026-09-30',
        type: 'Portrait',
        stage: 'Imported',
        unavailable: false,
        coverAssetId: null,
        assetCount: 0,
      },
    ],
  };
  transport.fetch.mockResolvedValue(Response.json(stored, { headers: { 'Content-Type': 'application/json' } }));
  await expect(saveWorkspace(stored)).resolves.toEqual(stored);
  const [url, options] = transport.fetch.mock.calls[0];
  expect(url).toBe('/custom-api/photography/shoots');
  expect(options.headers.get('x-test-header')).toBe('configured');
  expect(options.credentials).toBe('include');
  expect(JSON.parse(options.body)).toEqual({
    expectedRevision: 'revision',
    shoots: [
      {
        id: 'shoot',
        albumId: 'album',
        name: 'Portrait',
        client: 'Jamie',
        date: '2026-09-30',
        type: 'Portrait',
        stage: 'Imported',
      },
    ],
  });
});
it('preserves cursor encoding and sends culling to the shoot-scoped endpoint', async () => {
  transport.fetch
    .mockResolvedValueOnce(Response.json({ photos: [], nextCursor: null }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  await loadPhotos('shoot', 'a+/b=');
  expect(transport.fetch.mock.calls[0][0]).toBe('/custom-api/photography/shoots/shoot/photos?cursor=a%2B%2Fb%3D');
  await ratePhoto('shoot', 'asset', -1);
  expect(JSON.parse(transport.fetch.mock.calls[1][1].body)).toEqual({ assetId: 'asset', rating: -1 });
});
it('reports conflicts and failures instead of returning empty or optimistic success', async () => {
  transport.fetch
    .mockResolvedValueOnce(new Response(null, { status: 409 }))
    .mockRejectedValueOnce(new Error('offline'));
  await expect(saveWorkspace({ revision: null, shoots: [] })).rejects.toMatchObject({
    code: 'settings_changed',
    status: 409,
  });
  await expect(loadWorkspace()).rejects.toThrow('offline');
});

it('uses private branding routes and preserves the distinction between omitted and cleared logos', async () => {
  const { loadBrand, saveBrand, loadLogos, logoThumbnailUrl } = await import('./api');
  const brand = {
    name: 'Studio',
    tagline: '',
    email: '',
    phone: '',
    logoInitials: 'S',
    color: '#577059',
    background: '#f5f3ed',
    textColor: '#263329',
    font: 'editorial' as const,
    watermarkColor: '#ffffff',
    watermarkOpacity: 45,
    watermarkPosition: 'bottom-right' as const,
    watermarkSize: 6,
  };
  transport.fetch.mockImplementation(async () => Response.json({ revision: 'new', brand, logoUnavailable: true }));
  await loadBrand();
  expect(transport.fetch.mock.calls[0][0]).toBe('/custom-api/photography/shoots/branding');
  await saveBrand('loaded', brand);
  expect(JSON.parse(transport.fetch.mock.calls[1][1].body)).toEqual({ expectedRevision: 'loaded', brand });
  await saveBrand('loaded', { ...brand, logoAssetId: null });
  expect(JSON.parse(transport.fetch.mock.calls[2][1].body).brand.logoAssetId).toBeNull();
  await loadLogos('a+/b=');
  expect(transport.fetch.mock.calls[3][0]).toBe('/custom-api/photography/shoots/branding/logos?cursor=a%2B%2Fb%3D');
  expect(logoThumbnailUrl('logo')).toBe('/custom-api/photography/shoots/branding/logos/logo/thumbnail');
});

it('requests a shoot cover only when the server has a thumbnail for it, or does not say', () => {
  const shoot = { coverAssetId: 'cover', unavailable: false };
  expect(shootCover({ ...shoot, coverThumbhash: 'AQID' })).toBe('cover');
  // A server from before `coverThumbhash` leaves it out: the cover is requested as before.
  expect(shootCover(shoot)).toBe('cover');
  // The server says there is no thumbnail yet (a RAW it cannot develop): no request.
  expect(shootCover({ ...shoot, coverThumbhash: null })).toBeNull();
  expect(shootCover({ ...shoot, unavailable: true, coverThumbhash: 'AQID' })).toBeNull();
  expect(shootCover({ coverAssetId: null, unavailable: false, coverThumbhash: null })).toBeNull();
});

describe('eye checks (FL-1637)', () => {
  const eyes = (closed: number, soft: number, unscored = 0) => ({
    faceCount: closed + soft + unscored + 1,
    closedCount: closed,
    softCount: soft,
    unscoredCount: unscored,
    quality: 0.5,
    faces: [],
  });
  const photo = (id: string, extra: Partial<Photo> = {}): Photo => ({
    id,
    fileName: `${id}.CR3`,
    rating: null,
    canRate: true,
    stackCount: 1,
    currentRevisionId: null,
    ...extra,
  });

  it('puts a face label on the side of its box that has room in the drawn preview', () => {
    const face = { y: 0.13, height: 0.3 };
    // 13px above the face in a short (100px) preview is too little, 39px in a tall one is enough
    expect(eyeLabelPlace(true, face, 100)).toBe('below');
    expect(eyeLabelPlace(true, face, 300)).toBe('above');
    // good faces sit below unless the face reaches the bottom edge
    expect(eyeLabelPlace(false, face, 100)).toBe('below');
    expect(eyeLabelPlace(false, { y: 0.6, height: 0.35 }, 300)).toBe('above');
    // before the preview is measured, a 200px one is assumed
    expect(eyeLabelPlace(true, { y: 0.05, height: 0.2 }, 0)).toBe('below');
    // a face filling the preview has no room either side: the label goes inside its top edge
    expect(eyeLabelPlace(true, { y: 0, height: 0.9 }, 100)).toBe('inside');
  });

  it('matches one chip at a time; all eyes open needs every face checked, open and sharp', () => {
    const closed = photo('closed', { eyes: eyes(1, 1) });
    const soft = photo('soft', { eyes: eyes(0, 1) });
    const open = photo('open', { eyes: eyes(0, 0) });
    const checking = photo('checking', { eyes: eyes(0, 0, 1) });
    const noFaces = photo('none');
    const all = [closed, soft, open, checking, noFaces];
    const ids = (filter: Parameters<typeof matchesEyes>[1]) =>
      all.filter((item) => matchesEyes(item, filter)).map(({ id }) => id);
    expect(ids('')).toEqual(['closed', 'soft', 'open', 'checking', 'none']);
    expect(ids('closed')).toEqual(['closed']);
    expect(ids('soft')).toEqual(['closed', 'soft']);
    expect(ids('open')).toEqual(['open']);
  });

  it('picks closed-eye photos from the selection, else from the view, skipping rejected and others’ photos', () => {
    const one = photo('one', { eyes: eyes(1, 0) });
    const two = photo('two', { eyes: eyes(1, 0), rating: -1 });
    const three = photo('three', { eyes: eyes(0, 1) });
    const four = photo('four', { eyes: eyes(2, 0), canRate: false });
    const five = photo('five', { eyes: eyes(1, 0) });
    const all = [one, two, three, four, five];
    const inView = [one, two, three, four];
    expect(closedEyesIn(inView, all, []).map(({ id }) => id)).toEqual(['one']);
    expect(closedEyesIn(inView, all, ['three', 'five']).map(({ id }) => id)).toEqual(['five']);
    expect(closedEyesIn(inView, all, ['two'])).toEqual([]);
  });
});
