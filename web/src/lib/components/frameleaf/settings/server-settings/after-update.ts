import { UpgradeCheckFindingReason, UpgradeCheckState, type UpgradeCheckResponseDto } from '@frameleaf/sdk';

/**
 * FL-2032: what the library check after the last update is said as, on the Overview and in its report:
 * `drive` when all that is wrong is one drive that can't be reached, which is then named.
 */
export type AfterUpdateState = 'none' | 'checking' | 'ok' | 'drive' | 'different';

export const afterUpdateState = (
  check: Pick<UpgradeCheckResponseDto, 'state' | 'checking' | 'findings'>,
): AfterUpdateState => {
  if (check.checking) {
    return 'checking';
  }
  if (check.state !== UpgradeCheckState.Attention) {
    return check.state === UpgradeCheckState.Ok ? 'ok' : 'none';
  }
  return check.findings.length === 1 && check.findings[0].reason === UpgradeCheckFindingReason.DriveMissing
    ? 'drive'
    : 'different';
};

/** How long after the check the Overview still says that everything is where it was. */
const RECENT_MS = 7 * 86_400_000;
export const checkedRecently = (checkedAt: string | null, now = Date.now()) =>
  !!checkedAt && now - Date.parse(checkedAt) < RECENT_MS;

/** Dismissing a finding holds until the next update: the server keeps ids of `[a-z0-9:-]` only. */
export const afterUpdateDismissalId = (version: string | null) =>
  `after-update:${(version ?? '').toLowerCase().replaceAll(/[^a-z0-9]+/g, '-')}`;
