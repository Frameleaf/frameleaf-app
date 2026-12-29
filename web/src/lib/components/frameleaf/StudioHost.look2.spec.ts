import { LookView, StudioProjectAccess } from '@frameleaf/sdk';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import type { Component } from 'svelte';
import { tick } from 'svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import TestWrapper from '$lib/components/TestWrapper.svelte';
import { pinnedFreecutRevision } from '$lib/frameleaf/studio/engine-loader';
import {
  emptyStudioCapabilities,
  type StudioEngineModule,
  type StudioHostContext,
  type StudioHostServices,
} from '$lib/frameleaf/studio/host-contract';
import StudioHost from './StudioHost.svelte';
import ViewSwitch from './look2/ViewSwitch.svelte';

const view = vi.hoisted(() => ({
  isV2: true,
  isAdvanced: false,
  shell: undefined as object | undefined,
  set: vi.fn(),
}));
vi.mock('$lib/frameleaf/look.svelte', () => ({ look: view }));

let phone = false;

async function open(onBack = vi.fn()) {
  const sent: StudioHostContext[] = [];
  let services!: StudioHostServices;
  const mount: StudioEngineModule['mount'] = async (_element, context, given) => {
    sent.push(context);
    services = given;
    return { update: (next) => void sent.push(next), dispose: vi.fn() };
  };
  const componentProps = {
    project: { id: 'film', name: 'Lake trip', graph: { tracks: [] } },
    assets: [],
    auth: { userId: 'owner', name: 'Person', avatarUrl: null, locale: 'en' },
    capabilities: { ...emptyStudioCapabilities(), gpuWorker: true, renderWorker: true },
    services: {},
    onBack,
    onExport: vi.fn(),
    dirty: false,
    accessLost: false,
    session: null,
    saveStatus: 'saved',
    access: StudioProjectAccess.Owner,
    onRename: vi.fn(),
    onExportBundle: vi.fn(),
    loadEngine: async () => ({
      status: 'available',
      module: { engineRevision: pinnedFreecutRevision, features: [], mount },
    }),
  };
  const Wrapper = TestWrapper as unknown as Component<{ component: unknown; componentProps: object }>;
  const page = render(Wrapper, { component: StudioHost, componentProps });
  return { ...page, sent, last: () => sent.at(-1)!, services: () => services, onBack };
}

describe('Studio in Frameleaf 2.0 (FL-2495)', () => {
  beforeAll(async () => {
    await init({ fallbackLocale: 'en-US' });
    register('en-US', () => import('$i18n/en.json'));
    await waitLocale('en-US');
  });
  beforeEach(() => {
    phone = false;
    Object.assign(view, { isV2: true, isAdvanced: false, shell: undefined });
    view.set.mockReset();
    vi.stubGlobal('matchMedia', () => ({
      matches: phone,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('opens the storyboard in Everyday and the full editor in Advanced', async () => {
    const everyday = await open();
    await waitFor(() => expect(everyday.last()).toMatchObject({ storyboard: true, mode: 'basic' }));
    expect(everyday.queryByRole('radio', { name: 'Basic' })).toBeNull();
    cleanup();

    view.isAdvanced = true;
    const advanced = await open();
    await waitFor(() => expect(advanced.last()).toMatchObject({ storyboard: true, mode: 'advanced' }));
  });

  it('keeps the classic Studio as it is', async () => {
    view.isV2 = false;
    const page = await open();
    await waitFor(() => expect(page.last()).toMatchObject({ storyboard: false }));
    expect(await page.findByRole('radio', { name: 'Basic' })).toBeInTheDocument();
    expect(page.queryByRole('button', { name: 'Undo' })).toBeNull();
    expect(page.last().strings).not.toHaveProperty('storyTrim');
  });

  it('undoes and redoes from the bar, as far as the editor can', async () => {
    const page = await open();
    const undo = await page.findByRole('button', { name: 'Undo' });
    expect(undo).toBeDisabled();
    page.services().reportHistory?.({ canUndo: true, canRedo: false });
    await tick();
    await fireEvent.click(undo);
    await waitFor(() => expect(page.last().historyRequest).toEqual({ id: 1, kind: 'undo' }));
    await fireEvent.click(undo);
    await waitFor(() => expect(page.last().historyRequest).toEqual({ id: 2, kind: 'undo' }));
    expect(page.getByRole('button', { name: 'Redo' })).toBeDisabled();
  });

  it('edits on a phone in Everyday, and says what Advanced needs there', async () => {
    phone = true;
    view.shell = { ViewSwitch };
    const everyday = await open();
    await waitFor(() => expect(everyday.last()).toMatchObject({ mode: 'basic' }));
    const says = /Advanced needs a tablet or a computer/;
    expect(everyday.queryByText(says)).toBeNull();
    // Pressing Advanced says so and changes nothing, here or on the person's other devices.
    await fireEvent.click(everyday.getByRole('button', { name: 'Advanced' }));
    expect(everyday.getByText(says)).toBeVisible();
    expect(view.set).not.toHaveBeenCalled();
    await fireEvent.click(everyday.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(everyday.queryByText(says)).toBeNull());
    cleanup();

    // Someone who uses Advanced elsewhere gets the storyboard too, and is told.
    view.isAdvanced = true;
    const advanced = await open();
    await waitFor(() => expect(advanced.last()).toMatchObject({ mode: 'basic' }));
    expect(await advanced.findByText(says)).toBeVisible();
  });
});
