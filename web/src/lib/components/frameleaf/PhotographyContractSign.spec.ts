import { PhotographyContractEventType, PhotographyContractSignatureType } from '@frameleaf/sdk';
import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { readFileSync } from 'node:fs';
import en from '$i18n/en.json';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { confirmFrameleaf } from '$lib/frameleaf/confirm';
import PhotographyContractSign from './PhotographyContractSign.svelte';
import PhotographyContracts from './PhotographyContracts.svelte';

vi.mock('$lib/frameleaf/confirm', () => ({ confirmFrameleaf: vi.fn() }));

const token = 'a'.repeat(64);
const contract = {
  studio: { name: 'Cedar & Light', email: 'studio@example.test', color: '#577059' },
  name: 'Portrait agreement',
  body: 'Cedar & Light will photograph Morgan Ellis.',
  documentSha256: 'b'.repeat(64),
  signed: false,
  signerName: null,
  signedAt: null,
  history: [],
};
const template = {
  id: '00000000-0000-4000-8000-000000000001',
  name: 'Portrait',
  body: 'Hi {client_name}, {total}',
  updatedAt: '2027-01-01T00:00:00.000Z',
};

beforeAll(() => addMessages('dev', en));
beforeEach(() => {
  vi.clearAllMocks();
  sdkMock.isHttpError.mockImplementation((error) => typeof (error as { status?: number })?.status === 'number');
});

it('signs with the typed name and the hash of the text shown, then offers the signed copy', async () => {
  sdkMock.photographyPublicContract.mockResolvedValue(contract);
  sdkMock.photographySignContract.mockResolvedValue({
    ...contract,
    signed: true,
    signerName: 'Morgan Ellis',
    signedAt: '2027-01-01T00:00:00.000Z',
    history: [{ type: PhotographyContractEventType.Signed, at: '2027-01-01T00:00:00.000Z' }],
  });
  render(PhotographyContractSign, { token });
  const button = await screen.findByRole('button', { name: 'Sign agreement' });
  expect(button).toBeDisabled();
  await fireEvent.input(screen.getByLabelText('Full name'), { target: { value: 'Morgan Ellis' } });
  expect(button).toBeDisabled();
  await fireEvent.click(screen.getByLabelText(en.frameleaf_clients_contract_consent));
  expect(button).toBeEnabled();
  await fireEvent.click(button);
  await waitFor(() =>
    expect(sdkMock.photographySignContract).toHaveBeenCalledExactlyOnceWith({
      token,
      photographyContractSignDto: {
        name: 'Morgan Ellis',
        signatureType: PhotographyContractSignatureType.Typed,
        consent: true,
        documentSha256: contract.documentSha256,
      },
    }),
  );
  expect(await screen.findByText('Agreement signed')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Download signed agreement' })).toHaveAttribute(
    'href',
    `/api/photography/sign/${token}/pdf`,
  );
});

it('needs a drawing before a drawn signature can be sent', async () => {
  sdkMock.photographyPublicContract.mockResolvedValue(contract);
  render(PhotographyContractSign, { token });
  await fireEvent.input(await screen.findByLabelText('Full name'), { target: { value: 'Morgan' } });
  await fireEvent.click(screen.getByLabelText(en.frameleaf_clients_contract_consent));
  await fireEvent.click(screen.getByLabelText('Draw my signature'));
  expect(screen.getByRole('button', { name: 'Sign agreement' })).toBeDisabled();
});

it('explains an expired or voided link', async () => {
  sdkMock.photographyPublicContract.mockRejectedValue({ status: 404 });
  render(PhotographyContractSign, { token });
  expect(await screen.findByText('This agreement link is unavailable')).toBeInTheDocument();
  expect(screen.getByText('Ask the studio for a new link.')).toBeInTheDocument();
});

it('sends a contract from a template, asking only for the fields it uses', async () => {
  sdkMock.photographyContractTemplates.mockResolvedValue({ items: [template], fields: [] });
  sdkMock.photographyContracts.mockResolvedValue({ items: [], mailReady: true });
  sdkMock.photographyCreateContract.mockResolvedValue({ id: 'created' } as never);
  sdkMock.photographySendContract.mockResolvedValue({ id: 'created' } as never);
  render(PhotographyContracts);
  await fireEvent.click(await screen.findByRole('button', { name: 'Send contract' }));
  expect(screen.queryByLabelText('Session date')).not.toBeInTheDocument();
  await fireEvent.input(screen.getByLabelText('Client'), { target: { value: 'Morgan' } });
  await fireEvent.input(screen.getByLabelText('Email'), { target: { value: 'morgan@example.test' } });
  await fireEvent.input(screen.getByLabelText('Total'), { target: { value: '$350' } });
  await fireEvent.submit(screen.getByLabelText('Client').closest('form')!);
  await waitFor(() => expect(sdkMock.photographySendContract).toHaveBeenCalledExactlyOnceWith({ id: 'created' }));
  expect(sdkMock.photographyCreateContract).toHaveBeenCalledExactlyOnceWith({
    photographyContractCreateDto: {
      templateId: template.id,
      clientName: 'Morgan',
      clientEmail: 'morgan@example.test',
      total: '$350',
    },
  });
});

it('asks before deleting a template, and says the contracts made from it are kept (FL-2115)', async () => {
  const made = {
    ...contract,
    id: 'made',
    templateId: template.id,
    clientName: 'Morgan',
    clientEmail: 'm@example.test',
  };
  sdkMock.photographyContractTemplates.mockResolvedValue({ items: [template], fields: [] });
  sdkMock.photographyContracts.mockResolvedValue({ items: [{ ...made, status: 'sent' }], mailReady: true } as never);
  vi.mocked(confirmFrameleaf).mockReset().mockResolvedValueOnce(false).mockResolvedValue(true);
  render(PhotographyContracts);
  await fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
  expect(confirmFrameleaf).toHaveBeenCalledWith(
    expect.objectContaining({
      title: `Delete “${template.name}”?`,
      prompt: expect.stringContaining('1 contract was made from it and keeps its own text and signature.'),
    }),
  );
  expect(sdkMock.photographyDeleteContractTemplate).not.toHaveBeenCalled();
  await fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  await waitFor(() =>
    expect(sdkMock.photographyDeleteContractTemplate).toHaveBeenCalledExactlyOnceWith({ id: template.id }),
  );
});

it('asks before voiding a contract (FL-2115)', async () => {
  const sent = { ...contract, id: 'sent', templateId: null, clientName: 'Morgan', clientEmail: 'm@example.test' };
  sdkMock.photographyContractTemplates.mockResolvedValue({ items: [template], fields: [] });
  sdkMock.photographyContracts.mockResolvedValue({ items: [{ ...sent, status: 'sent' }], mailReady: true } as never);
  vi.mocked(confirmFrameleaf).mockReset().mockResolvedValueOnce(false).mockResolvedValue(true);
  render(PhotographyContracts);
  await fireEvent.click(await screen.findByRole('button', { name: 'Void' }));
  expect(sdkMock.photographyVoidContract).not.toHaveBeenCalled();
  await fireEvent.click(screen.getByRole('button', { name: 'Void' }));
  await waitFor(() => expect(sdkMock.photographyVoidContract).toHaveBeenCalledExactlyOnceWith({ id: 'sent' }));
});

it('draws the clear-drawing control in the light theme tokens the page is painted in, at AA contrast (FL-2059)', async () => {
  sdkMock.photographyPublicContract.mockResolvedValue(contract);
  render(PhotographyContractSign, { token });
  await fireEvent.click(await screen.findByLabelText(en.frameleaf_clients_contract_draw));
  const clear = screen.getByRole('button', { name: en.frameleaf_clients_contract_clear });
  // In a dark app theme the page's light surfaces used to meet the dark theme's near-white text.
  expect(clear.closest(".frameleaf[data-theme='light']")).not.toBeNull();
  const tokens = readFileSync('src/lib/frameleaf/tokens.css', 'utf8');
  const light = tokens.slice(tokens.indexOf(".frameleaf[data-theme='light'] {"));
  const text = /--fl-text:\s*(#[\da-f]{6});/.exec(light)![1];
  const raised = /--fl-raised:\s*(#[\da-f]{6});/.exec(
    readFileSync('src/lib/components/frameleaf/PhotographyContractSign.svelte', 'utf8'),
  )![1];
  const luminance = (hex: string) =>
    [1, 3, 5]
      .map((at) => Number.parseInt(hex.slice(at, at + 2), 16) / 255)
      .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
      .reduce((sum, c, index) => sum + c * [0.2126, 0.7152, 0.0722][index], 0);
  const [dark, bright] = [luminance(text), luminance(raised)].sort((a, b) => a - b);
  expect((bright + 0.05) / (dark + 0.05)).toBeGreaterThanOrEqual(4.5);
});
