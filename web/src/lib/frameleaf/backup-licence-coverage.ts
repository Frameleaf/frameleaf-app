import { CloudBackupLicenceUnknownReason, type CloudBackupLicenceCoverageResponseDto } from '@frameleaf/sdk';

const CONFIRMED = 'frameleaf_lic_cover_confirmed_body' as const;

/** Labels for Cloud's current scope. A local key or old backup receipt is not coverage evidence. */
export const backupLicenceCoverage = (
  coverage: CloudBackupLicenceCoverageResponseDto | null | undefined,
  locale: string,
  linked = true,
) => {
  if (coverage?.scope === 'all') {
    return {
      key: 'frameleaf_lic_everyone' as const,
      tone: 'good' as const,
      body: CONFIRMED,
      known: true,
      values: undefined,
    };
  }
  if (coverage?.scope === 'none') {
    return {
      key: 'frameleaf_lic_no_accounts' as const,
      tone: 'off' as const,
      body: CONFIRMED,
      known: true,
      values: undefined,
    };
  }
  if (coverage?.scope === 'users' && coverage.accounts.length > 0) {
    return {
      key: 'frameleaf_lic_only' as const,
      tone: 'warn' as const,
      body: CONFIRMED,
      known: true,
      values: {
        name: new Intl.ListFormat(locale, { style: 'long', type: 'conjunction' }).format(
          coverage.accounts.map((account) => account.name),
        ),
      },
    };
  }
  // Nothing to ask Cloud about yet: an unlinked server is a step to take, not a failed check (FL-2106).
  if (!linked) {
    return {
      key: 'admin.frameleaf_cloud_ml_gate_title' as const,
      tone: 'off' as const,
      body: 'frameleaf_lic_cover_unlinked_body' as const,
      known: false,
      values: undefined,
    };
  }
  // FL-2355: Cloud answered, so say what to do next rather than "not checked".
  if (linked && coverage?.unknownReason === CloudBackupLicenceUnknownReason.NoPlan) {
    return {
      key: 'frameleaf_cloud_landing_needs_plan' as const,
      tone: 'off' as const,
      body: 'frameleaf_lic_cover_no_plan_body' as const,
      known: false,
      values: undefined,
    };
  }
  if (linked && coverage?.unknownReason === CloudBackupLicenceUnknownReason.NotSetUp) {
    return {
      key: 'frameleaf_cc_cloud_not_set_up' as const,
      tone: 'off' as const,
      body: 'frameleaf_lic_cover_not_set_up_body' as const,
      known: false,
      values: undefined,
    };
  }
  // No local account matches an opaque Cloud fingerprint: never substitute the administrator.
  return {
    key: 'frameleaf_lic_cover_unknown' as const,
    tone: 'off' as const,
    body: 'frameleaf_lic_cover_unknown_body' as const,
    known: false,
    values: undefined,
  };
};
