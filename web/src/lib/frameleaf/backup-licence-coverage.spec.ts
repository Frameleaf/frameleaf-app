import { CloudBackupLicenceScope, CloudBackupLicenceUnknownReason } from '@frameleaf/sdk';
import { describe, expect, it } from 'vitest';
import { backupLicenceCoverage } from './backup-licence-coverage';

describe('Cloud Backup account cover', () => {
  it('names covered members instead of the signed-in administrator', () => {
    expect(
      backupLicenceCoverage(
        { scope: CloudBackupLicenceScope.Users, accounts: [{ userId: 'member', name: 'Member' }] },
        'en',
      ).values,
    ).toEqual({ name: 'Member' });
    expect(
      backupLicenceCoverage(
        {
          scope: CloudBackupLicenceScope.Users,
          accounts: [
            { userId: 'a', name: 'Ada' },
            { userId: 'b', name: 'Ben' },
          ],
        },
        'en',
      ).values,
    ).toEqual({ name: 'Ada and Ben' });
  });
  it('keeps missing or unresolvable coverage unknown', () => {
    for (const coverage of [
      null,
      { scope: CloudBackupLicenceScope.Unknown, accounts: [] },
      { scope: CloudBackupLicenceScope.Users, accounts: [] },
    ]) {
      expect(backupLicenceCoverage(coverage, 'en')).toMatchObject({
        known: false,
        key: 'frameleaf_lic_cover_unknown',
        tone: 'off',
      });
    }
  });
  // FL-2355: a linked server that Cloud answered gives the real reason, not "not checked".
  it('says a plan is needed when Cloud answers that the account has none', () => {
    expect(
      backupLicenceCoverage(
        {
          scope: CloudBackupLicenceScope.Unknown,
          accounts: [],
          unknownReason: CloudBackupLicenceUnknownReason.NoPlan,
        },
        'en',
      ),
    ).toMatchObject({
      known: false,
      key: 'frameleaf_cloud_landing_needs_plan',
      body: 'frameleaf_lic_cover_no_plan_body',
    });
  });
  it('says Cloud Backup is not set up when Cloud has no storage for this server', () => {
    expect(
      backupLicenceCoverage(
        {
          scope: CloudBackupLicenceScope.Unknown,
          accounts: [],
          unknownReason: CloudBackupLicenceUnknownReason.NotSetUp,
        },
        'en',
      ),
    ).toMatchObject({
      known: false,
      key: 'frameleaf_cc_cloud_not_set_up',
      body: 'frameleaf_lic_cover_not_set_up_body',
    });
  });
  it('asks for the link, not another check, on a server that is not linked', () => {
    expect(backupLicenceCoverage(null, 'en', false)).toMatchObject({
      known: false,
      key: 'admin.frameleaf_cloud_ml_gate_title',
      body: 'frameleaf_lic_cover_unlinked_body',
    });
  });
  it('distinguishes confirmed none from all', () => {
    expect(backupLicenceCoverage({ scope: CloudBackupLicenceScope.None, accounts: [] }, 'en')).toMatchObject({
      known: true,
      key: 'frameleaf_lic_no_accounts',
      tone: 'off',
    });
    expect(backupLicenceCoverage({ scope: CloudBackupLicenceScope.All, accounts: [] }, 'en')).toMatchObject({
      known: true,
      key: 'frameleaf_lic_everyone',
    });
  });
});
