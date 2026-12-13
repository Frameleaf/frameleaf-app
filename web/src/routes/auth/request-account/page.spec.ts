import { createAccountRequest, isHttpError } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
import en from '../../../../../i18n/en.json';
import Page from './+page.svelte';

vi.mock('@frameleaf/sdk', async (original) => ({
  ...(await original<object>()),
  createAccountRequest: vi.fn(),
  isHttpError: vi.fn(() => false),
}));
vi.mock('$lib/managers/server-config-manager.svelte', () => ({
  serverConfigManager: { value: { accountRequests: true } },
}));

const config = serverConfigManager.value as { accountRequests?: boolean };

beforeEach(() => {
  vi.clearAllMocks();
  addMessages('dev', en);
  config.accountRequests = true;
});

const fill = async ({ name = '', email = '', message = '' }) => {
  await fireEvent.input(screen.getByLabelText(en.frameleaf_account_request_name), { target: { value: name } });
  await fireEvent.input(screen.getByLabelText(en.frameleaf_account_request_email), { target: { value: email } });
  if (message) {
    await fireEvent.input(screen.getByLabelText(en.frameleaf_account_request_message), { target: { value: message } });
  }
};
const send = () => fireEvent.click(screen.getByRole('button', { name: en.frameleaf_account_request_send }));

describe('Request an account (FL-876)', () => {
  it('asks for a name, an email and an optional message, and never a password', () => {
    const { container } = render(Page);
    expect(screen.getByRole('heading', { level: 1, name: en.frameleaf_account_request_title })).toBeInTheDocument();
    expect(screen.getByLabelText(en.frameleaf_account_request_email)).toHaveAttribute('type', 'email');
    expect(screen.getByText(en.frameleaf_account_request_email_hint)).toBeInTheDocument();
    expect(screen.getByText('0 of 300')).toBeInTheDocument();
    expect(container.querySelector('input[type="password"]')).toBeNull();
    expect(screen.getByRole('link', { name: en.frameleaf_two_step_back_to_sign_in })).toHaveAttribute(
      'href',
      '/auth/login',
    );
  });

  it('says what to fix before sending anything', async () => {
    render(Page);
    await fill({ email: 'not-an-address' });
    await send();
    expect(screen.getByText(en.frameleaf_account_request_name_problem)).toBeInTheDocument();
    expect(screen.getByText(en.frameleaf_account_request_email_problem)).toBeInTheDocument();
    expect(screen.getByLabelText(en.frameleaf_account_request_name)).toHaveAttribute('aria-invalid', 'true');
    expect(createAccountRequest).not.toHaveBeenCalled();
  });

  it('sends the request and says the same thing whatever happens next', async () => {
    let finish: () => void = () => {};
    vi.mocked(createAccountRequest).mockReturnValue(
      new Promise<void>((resolve) => (finish = resolve)) as ReturnType<typeof createAccountRequest>,
    );
    render(Page);
    await fill({ name: ' Sam Rivera ', email: 'sam.rivera@example.test', message: 'Hi Taylor' });
    expect(screen.getByText('9 of 300')).toBeInTheDocument();
    await send();

    expect(await screen.findByRole('button', { name: en.frameleaf_account_request_sending })).toBeDisabled();
    expect(createAccountRequest).toHaveBeenCalledWith({
      accountRequestCreateDto: { name: 'Sam Rivera', email: 'sam.rivera@example.test', message: 'Hi Taylor' },
    });
    finish();

    expect(await screen.findByText(en.frameleaf_account_request_sent_title)).toBeInTheDocument();
    expect(screen.getByText('sam.rivera@example.test').tagName).toBe('STRONG');
    expect(screen.getByText(en.frameleaf_account_request_sent_note)).toBeInTheDocument();
  });

  it('keeps what was typed when the request did not go through', async () => {
    vi.mocked(createAccountRequest).mockRejectedValue(new Error('offline'));
    render(Page);
    await fill({ name: 'Sam Rivera', email: 'sam.rivera@example.test' });
    await send();

    expect(await screen.findByText(en.frameleaf_account_request_failed)).toBeInTheDocument();
    expect(screen.getByLabelText(en.frameleaf_account_request_name)).toHaveValue('Sam Rivera');
    expect(screen.getByRole('button', { name: en.frameleaf_account_request_send })).toBeEnabled();
  });

  it('says to wait when too many requests came from here', async () => {
    vi.mocked(createAccountRequest).mockRejectedValue({ status: 429 });
    vi.mocked(isHttpError).mockReturnValueOnce(true);
    render(Page);
    await fill({ name: 'Sam Rivera', email: 'sam@nas' });
    await send();

    expect(await screen.findByText(en.frameleaf_account_request_too_many)).toBeInTheDocument();
    expect(createAccountRequest).toHaveBeenCalled();
  });

  it('takes a name of up to 100 characters, not counting spaces around it', async () => {
    vi.mocked(createAccountRequest).mockResolvedValue(undefined as never);
    render(Page);
    await fill({ name: 'a'.repeat(101), email: 'sam.rivera@example.test' });
    await send();
    expect(screen.getByText('Use a name of up to 100 characters.')).toBeInTheDocument();
    expect(createAccountRequest).not.toHaveBeenCalled();

    await fill({ name: ` ${'a'.repeat(100)} `, email: 'sam.rivera@example.test' });
    await send();
    await waitFor(() => expect(createAccountRequest).toHaveBeenCalledTimes(1));
  });

  it('says requests are turned off when the server is not taking them', () => {
    config.accountRequests = false;
    render(Page);
    expect(screen.getByRole('heading', { level: 1, name: en.frameleaf_account_request_off_title })).toBeInTheDocument();
    expect(screen.getByText(en.frameleaf_account_request_off_note)).toBeInTheDocument();
    expect(screen.queryByLabelText(en.frameleaf_account_request_name)).not.toBeInTheDocument();
  });

  it('turns to the same page when requests were turned off after it opened', async () => {
    vi.mocked(createAccountRequest).mockRejectedValue({ status: 404 });
    vi.mocked(isHttpError).mockReturnValue(true);
    render(Page);
    await fill({ name: 'Sam Rivera', email: 'sam.rivera@example.test' });
    await send();
    await waitFor(() => expect(screen.getByText(en.frameleaf_account_request_off_title)).toBeInTheDocument());
  });
});
