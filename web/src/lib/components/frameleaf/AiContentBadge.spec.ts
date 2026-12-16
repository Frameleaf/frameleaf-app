import { render, screen } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import '$lib/__mocks__/sdk.mock';
import en from '../../../../../i18n/en.json';
import AiContentBadge from './AiContentBadge.svelte';

describe('AiContentBadge', () => {
  beforeAll(() => {
    addMessages('dev', en);
  });

  it('renders nothing for non-AI credentials or absent values', () => {
    const { container } = render(AiContentBadge, {
      credentials: {
        signer: 'Sony Corporation',
        signedAt: '2026-08-12T09:14:00.000Z',
        claimGenerator: 'Sony α7 IV',
        isAiGenerated: false,
        isAiEdited: false,
        isValid: true,
        hasIngredients: false,
      },
    });
    expect(container.querySelector('.crd-ai')).toBeNull();
  });

  it('renders compact AI chip on tiles from timeline aiContent', () => {
    render(AiContentBadge, { aiContent: 'edited' });

    const badge = screen.getByTestId('tile-ai-badge');
    expect(badge.textContent).toContain('AI');
    expect(badge.getAttribute('title')).toContain(en.frameleaf_content_credentials_ai_edited);
  });

  it('renders wide Made by AI pill in viewer header and marks unconfirmed claims in tooltip', () => {
    render(AiContentBadge, {
      wide: true,
      credentials: {
        signer: 'Unknown Service',
        signedAt: null,
        claimGenerator: 'AI Tool',
        isAiGenerated: true,
        isAiEdited: false,
        isValid: false,
        hasIngredients: false,
      },
    });

    const badge = screen.getByTestId('viewer-ai-badge');
    expect(badge.classList.contains('is-wide')).toBe(true);
    expect(badge.textContent).toContain(en.frameleaf_content_credentials_ai_generated);
    expect(badge.getAttribute('title')).toContain(en.frameleaf_content_credentials_ai_generated_unconfirmed);
  });
});
