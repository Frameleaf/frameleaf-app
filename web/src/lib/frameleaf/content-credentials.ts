import type { AssetContentCredentialsDetailDto, AssetContentCredentialsSummaryDto } from '@frameleaf/sdk';
import { formatDate, formatDateTime } from '$lib/frameleaf/date-format';

export type ContentCredentialUiState = 'valid' | 'unknown' | 'tampered' | 'unsigned' | 'checking';

export type AiBadgeInfo = {
  kind: 'generated' | 'edited';
  confirmed: boolean;
};

const VALIDATION_STATES = new Set<ContentCredentialUiState>(['valid', 'unknown', 'tampered', 'unsigned']);

/**
 * Derives AI badge state from either an asset's `contentCredentials` summary or a timeline bucket's
 * compact `aiContent` column (`generated` | `edited` | `generated-unconfirmed` | `edited-unconfirmed`).
 * Returns `null` when the file has no AI Content Credentials claim.
 */
export const aiBadgeInfoOf = (input: {
  credentials?: AssetContentCredentialsSummaryDto | null;
  aiContent?: string | null;
}): AiBadgeInfo | null => {
  const { credentials, aiContent } = input;
  if (credentials) {
    if (credentials.isAiGenerated) {
      return { kind: 'generated', confirmed: credentials.isValid };
    }
    if (credentials.isAiEdited) {
      return { kind: 'edited', confirmed: credentials.isValid };
    }
    return null;
  }

  switch (aiContent) {
    case 'generated': {
      return { kind: 'generated', confirmed: true };
    }
    case 'generated-unconfirmed': {
      return { kind: 'generated', confirmed: false };
    }
    case 'edited': {
      return { kind: 'edited', confirmed: true };
    }
    case 'edited-unconfirmed': {
      return { kind: 'edited', confirmed: false };
    }
    default: {
      return null;
    }
  }
};

/** Maps server validation fields to the four UI states of the Content credentials card. */
export const resolveCredentialUiState = (
  detail: AssetContentCredentialsDetailDto | null,
  summary: AssetContentCredentialsSummaryDto | null | undefined,
  loading: boolean,
): ContentCredentialUiState => {
  if (detail) {
    if (detail.validationErrors?.includes('frameleaf.signingFailed')) {
      return 'unsigned';
    }
    const candidate = detail.validationState as ContentCredentialUiState;
    if (VALIDATION_STATES.has(candidate)) {
      return candidate;
    }
    return detail.isValid ? 'valid' : 'tampered';
  }
  if (loading) {
    return 'checking';
  }
  if (summary) {
    // Without full detail, an unconfirmed summary cannot distinguish unknown signer from tampering.
    return summary.isValid ? 'valid' : 'unknown';
  }
  return 'checking';
};

export const formatCredentialTimestamp = (iso: string | null | undefined, localeCode?: string): string | null => {
  if (!iso) {
    return null;
  }
  const formatted = formatDateTime(iso, undefined, localeCode);
  return formatted || null;
};

export const formatCredentialDateOnly = (iso: string | null | undefined, localeCode?: string): string | null => {
  if (!iso) {
    return null;
  }
  const formatted = formatDate(iso, undefined, localeCode);
  return formatted || null;
};
