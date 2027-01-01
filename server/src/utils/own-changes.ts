/** How long after someone's own change only exact answers will do: what they asked for may still be finishing. */
export const OWN_CHANGE_MS = 60_000;

/**
 * When each person last asked this server to change something. What they see next has to include it, however costly to
 * count, while work going on behind them does not have to show at once (`libraryRead`).
 * ponytail: per process, as the kept reads it guards are; one timestamp per account.
 */
const changedAt = new Map<string, number>();

export const noteOwnChange = (userId: string, at = Date.now()) => void changedAt.set(userId, at);

export const changedOwnSince = (userIds: string[], takenAt: number, now = Date.now(), graceMs = OWN_CHANGE_MS) =>
  userIds.some((id) => {
    const at = changedAt.get(id);
    return at !== undefined && (at >= takenAt || now - at < graceMs);
  });
