import { fireEvent, render, screen } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { assetFactory } from '@test-data/factories/asset-factory';
import en from '../../../../../i18n/en.json';
import DetailPanelContentCredentials from './DetailPanelContentCredentials.svelte';

describe('DetailPanelContentCredentials', () => {
  beforeAll(() => {
    addMessages('dev', en);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    authManager.reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders nothing when the asset has no content credentials', () => {
    const asset = assetFactory.build({ id: 'asset-no-cc', contentCredentials: undefined });
    const { container } = render(DetailPanelContentCredentials, { asset });

    expect(container.querySelector('section')).toBeNull();
    expect(sdkMock.getAssetContentCredentials).not.toHaveBeenCalled();
  });

  it('hides the section on a shared link that withholds metadata', () => {
    vi.spyOn(authManager, 'isSharedLink', 'get').mockReturnValue(true);
    const asset = assetFactory.build({
      id: 'asset-shared-hidden',
      hasMetadata: false,
      contentCredentials: {
        signer: 'Sony Corporation',
        signedAt: '2026-08-12T09:14:00.000Z',
        claimGenerator: 'Sony α7 IV',
        isAiGenerated: false,
        isAiEdited: false,
        isValid: true,
        hasIngredients: false,
      },
    });
    const { container } = render(DetailPanelContentCredentials, { asset });

    expect(container.querySelector('section')).toBeNull();
    expect(sdkMock.getAssetContentCredentials).not.toHaveBeenCalled();
  });

  it('renders valid AI-edited credentials, download note, and expandable history and ingredients', async () => {
    sdkMock.getAssetContentCredentials.mockResolvedValue({
      signer: 'Frameleaf (Home archive)',
      signedAt: '2026-11-03T20:40:00.000Z',
      claimGenerator: 'Frameleaf Enhance & upscale',
      isAiGenerated: false,
      isAiEdited: true,
      isValid: true,
      validationState: 'valid',
      validationErrors: [],
      aiDescription: 'Made larger and sharper with AI',
      hasIngredients: true,
      activeManifest: {},
      ingredients: [
        {
          title: 'summit-edited.jpg',
          format: 'image/jpeg',
          relationship: 'parentOf',
          signer: 'Photo Editor Corp',
          signedAt: '2026-08-15T10:00:00.000Z',
          claimGenerator: 'Photo Editor',
          isAiGenerated: false,
          isAiEdited: false,
          actions: [],
          ingredients: [
            {
              title: 'summit-raw.jpg',
              format: 'image/jpeg',
              relationship: 'parentOf',
              signer: 'Apple Inc.',
              signedAt: '2026-08-14T09:00:00.000Z',
              claimGenerator: 'iPhone 16 Pro',
              isAiGenerated: false,
              isAiEdited: false,
              actions: [],
              ingredients: [],
            },
          ],
        },
      ],
      history: [
        { kind: 'capture', label: 'Taken with an iPhone 16 Pro', when: '2026-08-14T09:00:00.000Z', detail: null },
        {
          kind: 'ai',
          label: 'Made larger and sharper with AI in Frameleaf',
          when: '2026-11-03T20:40:00.000Z',
          detail: 'Frameleaf Enhance & upscale',
        },
      ],
      originalPreservesCredentials: true,
    });

    const asset = assetFactory.build({
      id: 'asset-ai-edited',
      hasMetadata: true,
      contentCredentials: {
        signer: 'Frameleaf (Home archive)',
        signedAt: '2026-11-03T20:40:00.000Z',
        claimGenerator: 'Frameleaf Enhance & upscale',
        isAiGenerated: false,
        isAiEdited: true,
        isValid: true,
        hasIngredients: true,
      },
    });

    render(DetailPanelContentCredentials, { asset });

    expect(await screen.findByText(en.frameleaf_content_credentials_valid_title)).toBeTruthy();
    expect(screen.getByTestId('content-credentials-state').dataset.state).toBe('valid');
    expect(screen.getByTestId('content-credentials-ai').textContent).toContain(
      en.frameleaf_content_credentials_ai_edited,
    );
    expect(screen.getByTestId('content-credentials-ai').textContent).toContain('Made larger and sharper with AI.');
    expect(screen.getByText('Frameleaf (Home archive)')).toBeTruthy();
    expect(screen.getByText('Frameleaf Enhance & upscale')).toBeTruthy();
    expect(screen.getByTestId('content-credentials-download-note').textContent).toContain(
      en.frameleaf_content_credentials_download_note,
    );

    const toggle = screen.getByTestId('content-credentials-history-toggle');
    expect(screen.queryByTestId('content-credentials-history')).toBeNull();
    await fireEvent.click(toggle);

    expect(screen.getByTestId('content-credentials-history').textContent).toContain('Taken with an iPhone 16 Pro');
    expect(screen.getByTestId('content-credentials-ingredients').textContent).toContain('summit-edited.jpg');
    expect(screen.getByTestId('content-credentials-ingredients').textContent).toContain('summit-raw.jpg');
  });

  it('does not label an intact file as tampered when detail loading fails with isValid false', async () => {
    sdkMock.getAssetContentCredentials.mockRejectedValue(new Error('network error'));

    const asset = assetFactory.build({
      id: 'asset-detail-failed',
      hasMetadata: true,
      contentCredentials: {
        signer: 'Unknown Signer',
        signedAt: '2026-09-01T11:20:00.000Z',
        claimGenerator: 'Camera Tool',
        isAiGenerated: false,
        isAiEdited: false,
        isValid: false,
        hasIngredients: false,
      },
    });

    render(DetailPanelContentCredentials, { asset });

    expect(await screen.findByText(en.frameleaf_content_credentials_unknown_title)).toBeTruthy();
    expect(screen.getByTestId('content-credentials-state').dataset.state).toBe('unknown');
    expect(screen.queryByText(en.frameleaf_content_credentials_tampered_title)).toBeNull();
  });

  it('shows unknown signer warning and marks AI disclosure as unconfirmed', async () => {
    sdkMock.getAssetContentCredentials.mockResolvedValue({
      signer: 'PhotoTools Pro',
      signedAt: '2026-09-01T11:20:00.000Z',
      claimGenerator: 'PhotoTools Pro 4',
      isAiGenerated: true,
      isAiEdited: false,
      isValid: false,
      validationState: 'unknown',
      validationErrors: ['signingCredential.untrusted'],
      aiDescription: null,
      hasIngredients: false,
      activeManifest: {},
      ingredients: [],
      history: [],
      originalPreservesCredentials: true,
    });

    const asset = assetFactory.build({
      id: 'asset-unknown',
      hasMetadata: true,
      contentCredentials: {
        signer: 'PhotoTools Pro',
        signedAt: '2026-09-01T11:20:00.000Z',
        claimGenerator: 'PhotoTools Pro 4',
        isAiGenerated: true,
        isAiEdited: false,
        isValid: false,
        hasIngredients: false,
      },
    });

    render(DetailPanelContentCredentials, { asset });

    expect(await screen.findByText(en.frameleaf_content_credentials_unknown_title)).toBeTruthy();
    expect(screen.getByTestId('content-credentials-state').dataset.state).toBe('unknown');
    expect(screen.getByTestId('content-credentials-ai').textContent).toContain(
      en.frameleaf_content_credentials_ai_unconfirmed_note,
    );
  });

  it('shows tampered warning and appends unsigned-change step in history', async () => {
    sdkMock.getAssetContentCredentials.mockResolvedValue({
      signer: 'Example Camera Corp',
      signedAt: '2026-10-20T14:10:00.000Z',
      claimGenerator: 'Example Camera 1.0',
      isAiGenerated: false,
      isAiEdited: false,
      isValid: false,
      validationState: 'tampered',
      validationErrors: ['assertion.dataHash.mismatch'],
      aiDescription: null,
      hasIngredients: false,
      activeManifest: {},
      ingredients: [],
      history: [{ kind: 'capture', label: 'Example Camera 1.0', when: '2026-10-20T14:10:00.000Z', detail: null }],
      originalPreservesCredentials: true,
    });

    const asset = assetFactory.build({
      id: 'asset-tampered',
      hasMetadata: true,
      contentCredentials: {
        signer: 'Example Camera Corp',
        signedAt: '2026-10-20T14:10:00.000Z',
        claimGenerator: 'Example Camera 1.0',
        isAiGenerated: false,
        isAiEdited: false,
        isValid: false,
        hasIngredients: false,
      },
    });

    render(DetailPanelContentCredentials, { asset });

    expect(await screen.findByText(en.frameleaf_content_credentials_tampered_title)).toBeTruthy();
    expect(screen.getByTestId('content-credentials-state').dataset.state).toBe('tampered');
    await fireEvent.click(screen.getByTestId('content-credentials-history-toggle'));
    expect(screen.getByTestId('content-credentials-history').textContent).toContain(
      en.frameleaf_content_credentials_tampered_step,
    );
  });
});
