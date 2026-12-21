import { LicenseKind, LicenseState } from '@frameleaf/sdk';
import { fireEvent, render, screen } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import en from '../../../../../../../i18n/en.json';
import CloudLanding from './CloudLanding.svelte';
import { cloudNeeds } from './cloud-landing';

const cloud = vi.hoisted(() => ({
  status: null as unknown,
  license: null as unknown,
  backupCoverage: null as unknown,
  checkIn: vi.fn(),
}));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/managers/cloud-manager.svelte', () => ({
  cloudManager: {
    listen: () => () => {},
    checkIn: cloud.checkIn,
    get status() {
      return cloud.status;
    },
    get backupCoverage() {
      return cloud.backupCoverage;
    },
    get license() {
      return cloud.license;
    },
  },
}));

describe('Frameleaf Cloud landing (FL-367)', () => {
  beforeAll(() => addMessages('dev', en));

  it('says when Frameleaf Cloud is turned off and sends nothing', () => {
    cloud.status = { state: 'not_configured', configured: false, remoteAccessEnabled: false };
    render(CloudLanding);
    expect(screen.getByRole('heading', { name: 'Frameleaf Cloud is turned off for this server' })).toBeInTheDocument();
    expect(screen.queryByText('What you have')).not.toBeInTheDocument();
    expect(screen.getByText('What you need for each feature')).toBeInTheDocument();
  });

  it('puts check-ins that fail first, and says remote access may not work (FL-2030)', () => {
    cloud.status = {
      state: 'linked',
      configured: true,
      remoteAccessEnabled: true,
      relinkRequested: false,
      cloneSuspected: false,
      heartbeatFailures: 3,
      lastContactAt: '2026-12-01T09:12:00.000Z',
      linkedAt: '2026-03-03T00:00:00.000Z',
    };
    cloud.license = {
      state: LicenseState.Active,
      plan: { kind: LicenseKind.Plan, state: LicenseState.Active, expiresAt: '2027-03-03T00:00:00.000Z' },
      entitlements: {},
    };
    render(CloudLanding);
    expect(screen.getByRole('heading', { name: 'Frameleaf Cloud can’t hear from this server' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check in now' })).toBeInTheDocument();
    expect(screen.getByText('May not work')).toBeInTheDocument();
  });

  it('still says the plan has ended once a check-in worked', async () => {
    const linked = {
      state: 'linked',
      configured: true,
      remoteAccessEnabled: true,
      relinkRequested: false,
      cloneSuspected: false,
      lastContactAt: '2026-12-01T09:12:00.000Z',
      linkedAt: '2026-03-03T00:00:00.000Z',
    };
    cloud.status = { ...linked, heartbeatFailures: 3 };
    cloud.license = {
      state: LicenseState.Expired,
      plan: { kind: LicenseKind.Plan, state: LicenseState.Expired, expiresAt: '2026-11-03T00:00:00.000Z' },
      entitlements: {},
    };
    cloud.checkIn.mockImplementation(() => {
      cloud.status = { ...linked, heartbeatFailures: 0 };
      return Promise.resolve();
    });
    render(CloudLanding);
    await fireEvent.click(screen.getByRole('button', { name: 'Check in now' }));
    expect(await screen.findByRole('heading', { name: 'Your plan has ended' })).toBeInTheDocument();
  });

  it('lists what a linked server has, with a plan and a licence', () => {
    cloud.status = {
      state: 'linked',
      configured: true,
      remoteAccessEnabled: true,
      account: { id: 'x', label: 'taylor@example.test' },
      linkedAt: '2026-03-03T00:00:00.000Z',
    };
    cloud.license = {
      state: LicenseState.Active,
      plan: { kind: LicenseKind.Plan, state: LicenseState.Active, expiresAt: '2027-03-03T00:00:00.000Z' },
      key: { kind: LicenseKind.Server, state: LicenseState.Active },
      entitlements: {},
    };
    cloud.backupCoverage = {
      scope: 'users',
      accounts: [
        { userId: 'one', name: 'Morgan' },
        { userId: 'two', name: 'Robin' },
      ],
    };
    render(CloudLanding);
    expect(screen.getByText('Selected accounts')).toBeInTheDocument();
    expect(screen.queryByText('One person only')).not.toBeInTheDocument();
    expect(screen.getByText(/Morgan.*Robin/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Linked to Frameleaf, and everything is working' })).toBeInTheDocument();
    expect(screen.getByText('Server licence')).toBeInTheDocument();
    expect(screen.getByText('Plan active')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Needs a license, then $9.99 a month or $99.90 a year per TB, less 7% with a Server license or 5% with an Individual one',
      ),
    ).toBeInTheDocument();
  });

  it('says Frameleaf Cloud ended the link, as Account & link does, not "not linked yet" (FL-2230)', () => {
    cloud.status = {
      state: 'revoked',
      configured: true,
      remoteAccessEnabled: false,
      revoked: { at: '2026-12-01T09:12:00.000Z', reason: '' },
    };
    cloud.license = null;
    cloud.backupCoverage = null;
    render(CloudLanding);
    expect(screen.getByRole('heading', { name: 'Frameleaf Cloud ended this link' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /isn.t linked to Frameleaf yet/ })).not.toBeInTheDocument();
    expect(screen.getByText('Link ended')).toBeInTheDocument();
    expect(screen.queryByText('The first step')).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /Link again/ }).length).toBeGreaterThan(0);
  });
});

describe('what each feature needs', () => {
  it('uses account cover from Cloud and leaves an unchecked Server licence unknown', () => {
    const base = { off: false, linked: true, hasPlan: true, licence: LicenseKind.Server };
    const row = (backupScope?: 'all' | 'users' | 'none') =>
      cloudNeeds({ ...base, backupScope }).find((need) => need.id === 'cloud_backup')?.state;
    expect(row()).toBe('unknown');
    expect(row('none')).toBe('not');
    expect(row('users')).toBe('partly');
    expect(row('all')).toBe('have');
  });
  it('works out each row from what the server has', () => {
    const needs = cloudNeeds({ off: false, linked: true, hasPlan: false, licence: LicenseKind.Server });
    expect(Object.fromEntries(needs.map((need) => [need.id, need.state]))).toEqual({
      apps: 'have',
      remote: 'not',
      cloud_backup: 'not',
      buddy_backup: 'have',
      processing: 'have',
      everything: 'always',
    });
    expect(
      cloudNeeds({ off: true, linked: true, hasPlan: true, licence: null }).every(
        (need) => need.state === 'not' || need.id === 'everything',
      ),
    ).toBe(true);
  });
});
