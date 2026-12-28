/**
 * Unified sign-in (spec 2026-11-11): "confirmed recently", the one freshness rule for sensitive actions
 * (two-step changes, adding a passkey, reading server logs away from home, restoring a backup, removing a
 * person). Within 600 seconds the person proved themselves with a Frameleaf sign-in or one at the server's own
 * OIDC provider (by the provider's `auth_time`), or a local passkey, or they type their password (and
 * authenticator code, when they have one) for the action. It adds no level requirement beyond what the
 * away/administrator rule already demands. The 30-day trusted-browser cookie never counts, so a local password
 * sign-in is never recent by itself.
 */
export const CONFIRMED_RECENTLY_SECONDS = 600;
export const CONFIRMATION_REQUIRED = 'confirmation_required';

/**
 * How a session made by the server's own OIDC provider is recorded in its `methods`. Its `authTime` is always the
 * provider's `auth_time`, so a silent single sign-on is as old as the real sign-in behind it; a provider that sends
 * no `auth_time` proves nothing about when, and is recorded as the epoch (never recent). It is not an `amr` name:
 * it adds nothing to the level.
 */
export const OIDC_METHOD = 'oidc';

const RECENT_LOCAL_METHODS = new Set(['passkey', OIDC_METHOD]);

export const signInIsRecent = (
  signIn:
    { methods: readonly string[]; source: 'local' | 'frameleaf'; authTime?: Date | string | null } | null | undefined,
  now = Date.now(),
): boolean => {
  if (
    !signIn?.authTime ||
    (signIn.source !== 'frameleaf' && !signIn.methods.some((method) => RECENT_LOCAL_METHODS.has(method)))
  ) {
    return false;
  }
  const at = new Date(signIn.authTime).getTime();
  return at <= now && now - at <= CONFIRMED_RECENTLY_SECONDS * 1000;
};

/**
 * `signInIsRecent` for a live session: a Frameleaf sign-in counts only while its Frameleaf tag exists
 * (unlinking removes the tag and keeps the session).
 */
export const sessionIsConfirmedRecently = async (
  session: { id: string; signIn?: Parameters<typeof signInIsRecent>[0] } | undefined,
  hasFrameleafTag: (sessionId: string) => Promise<unknown>,
): Promise<boolean> => {
  if (!session || !signInIsRecent(session.signIn)) {
    return false;
  }
  return session.signIn!.source !== 'frameleaf' || !!(await hasFrameleafTag(session.id));
};
