import { render, screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { SvelteURL } from 'svelte/reactivity';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import GuardianChildrenPage from './GuardianChildrenPage.svelte';

const mocks = vi.hoisted(() => ({
  url: undefined as unknown as URL,
  goto: vi.fn(),
  getMyChildren: vi.fn(),
  getChildPreferences: vi.fn(),
  updateChildPreferences: vi.fn(),
  setChildPassword: vi.fn(),
  toastPrimary: vi.fn(),
}));

vi.mock('$app/state', () => ({
  page: {
    get url() {
      return mocks.url;
    },
    route: { id: '/(user)/user-settings' },
    params: {},
    data: {},
  },
}));

vi.mock('$app/navigation', () => ({
  goto: (...args: unknown[]) => mocks.goto(...args),
  beforeNavigate: vi.fn(),
}));

vi.mock('@frameleaf/sdk', async (original) => ({
  ...(await original<object>()),
  getMyChildren: (...args: unknown[]) => mocks.getMyChildren(...args),
  getChildPreferences: (...args: unknown[]) => mocks.getChildPreferences(...args),
  updateChildPreferences: (...args: unknown[]) => mocks.updateChildPreferences(...args),
  setChildPassword: (...args: unknown[]) => mocks.setChildPassword(...args),
}));

vi.mock('@frameleaf/ui', async (original) => {
  const actual = await original<Record<string, unknown>>();
  return {
    ...actual,
    toastManager: {
      primary: (...args: unknown[]) => mocks.toastPrimary(...args),
    },
  };
});

const sam = {
  id: 'child-sam',
  name: 'Sam',
  email: '',
  username: 'sam',
  profileImagePath: '',
  avatarColor: 'primary',
  profileChangedAt: '2026-01-01T00:00:00.000Z',
};

const maya = {
  id: 'child-maya',
  name: 'Maya',
  email: 'maya@example.test',
  username: 'maya',
  profileImagePath: '',
  avatarColor: 'pink',
  profileChangedAt: '2026-01-01T00:00:00.000Z',
};

describe('GuardianChildrenPage (FL-2515)', () => {
  beforeEach(() => {
    mocks.url = new SvelteURL('https://example.test/user-settings?area=preferences&section=children');
    mocks.goto.mockReset();
    mocks.getMyChildren.mockReset();
    mocks.getChildPreferences.mockReset();
    mocks.updateChildPreferences.mockReset();
    mocks.setChildPassword.mockReset();
    mocks.toastPrimary.mockReset();
  });

  it('shows an empty notice when the signed-in user is not a guardian of any child', async () => {
    mocks.getMyChildren.mockResolvedValue([]);

    render(GuardianChildrenPage);

    await waitFor(() => expect(screen.getByText('frameleaf_children_empty_title')).toBeInTheDocument());
    expect(mocks.getChildPreferences).not.toHaveBeenCalled();
  });

  it("opens the child's settings and password reset directly when the guardian has one child", async () => {
    const prefs = preferencesFactory.build();
    mocks.getMyChildren.mockResolvedValue([sam]);
    mocks.getChildPreferences.mockResolvedValue(prefs);
    mocks.setChildPassword.mockResolvedValue(undefined);

    render(GuardianChildrenPage);

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Sam' })).toBeInTheDocument());
    expect(screen.getByText('sam')).toBeInTheDocument();
    expect(mocks.getChildPreferences).toHaveBeenCalledWith({ id: 'child-sam' });

    await userEvent.click(screen.getByRole('button', { name: 'frameleaf_userpage_child_password_action' }));
    const passwordInput = screen.getByLabelText('frameleaf_userpage_child_password_new');
    await userEvent.type(passwordInput, 'new-child-pass');
    await userEvent.click(screen.getByRole('button', { name: 'save' }));

    await waitFor(() =>
      expect(mocks.setChildPassword).toHaveBeenCalledWith({
        id: 'child-sam',
        userChildPasswordDto: { password: 'new-child-pass' },
      }),
    );
    expect(mocks.toastPrimary).toHaveBeenCalled();
  });

  it('saves updated child preferences through the guardian route', async () => {
    const prefs = preferencesFactory.build({ memories: { enabled: true, duration: 5 } });
    const updated = preferencesFactory.build({ memories: { enabled: false, duration: 5 } });
    mocks.getMyChildren.mockResolvedValue([sam]);
    mocks.getChildPreferences.mockResolvedValue(prefs);
    mocks.updateChildPreferences.mockResolvedValue(updated);

    render(GuardianChildrenPage);

    await waitFor(() =>
      expect(screen.getByRole('checkbox', { name: 'frameleaf_account_prefs_feature_memories' })).toBeInTheDocument(),
    );
    await userEvent.click(screen.getByRole('checkbox', { name: 'frameleaf_account_prefs_feature_memories' }));
    await userEvent.click(screen.getByRole('button', { name: 'frameleaf_account_prefs_save' }));

    await waitFor(() =>
      expect(mocks.updateChildPreferences).toHaveBeenCalledWith({
        id: 'child-sam',
        userPreferencesUpdateDto: expect.objectContaining({
          memories: expect.objectContaining({ enabled: false }),
        }),
      }),
    );
  });

  it('lists all children when the guardian has more than one and opens the chosen child from ?child=', async () => {
    const prefs = preferencesFactory.build();
    mocks.getMyChildren.mockResolvedValue([sam, maya]);
    mocks.getChildPreferences.mockResolvedValue(prefs);

    render(GuardianChildrenPage);

    await waitFor(() => expect(screen.getByText('frameleaf_children_list_title')).toBeInTheDocument());
    expect(screen.getByRole('link', { name: /Sam/ })).toHaveAttribute(
      'href',
      '/user-settings?area=preferences&section=children&child=child-sam',
    );
    expect(screen.getByRole('link', { name: /Maya/ })).toHaveAttribute(
      'href',
      '/user-settings?area=preferences&section=children&child=child-maya',
    );

    mocks.url.searchParams.set('child', 'child-maya');
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Maya' })).toBeInTheDocument());
    expect(mocks.getChildPreferences).toHaveBeenCalledWith({ id: 'child-maya' });
  });

  it('refuses a ?child= id that does not belong to the signed-in guardian', async () => {
    mocks.url.searchParams.set('child', 'someone-elses-child');
    mocks.getMyChildren.mockResolvedValue([sam]);

    render(GuardianChildrenPage);

    await waitFor(() => expect(screen.getByText('frameleaf_children_forbidden_title')).toBeInTheDocument());
    expect(mocks.getChildPreferences).not.toHaveBeenCalled();
  });
});
