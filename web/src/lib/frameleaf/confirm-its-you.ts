/**
 * An action the server refused with 403 `confirmation_required` needs a sign-in from the last 10 minutes. Someone who
 * signs in with the administrator's own provider may have no password to type, so they are offered a new sign-in
 * there. The refused action isn't repeated: it can be destructive, so they come back to the page and start it again.
 */
import { getPublicConfig } from '@frameleaf/sdk';
import { t } from 'svelte-i18n';
import { get } from 'svelte/store';
import {
  clearRememberMePreference,
  setOAuthContinue,
  setRememberMePreference,
} from '$lib/frameleaf/auth-session-preference';
import { confirmFrameleaf } from '$lib/frameleaf/confirm';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { Route } from '$lib/route';
import { oauth } from '$lib/utils';

/** `fallback` shows the caller's own error, when this account cannot confirm with the provider here. */
export const offerProviderSignIn = async (fallback: () => void): Promise<void> => {
  try {
    const { oauth: provider, frameleaf } = await getPublicConfig();
    if (!provider.enabled || frameleaf.signInRequired || !authManager.user.oauthId) {
      fallback();
      return;
    }
    const $t = get(t);
    const confirmed = await confirmFrameleaf({
      title: $t('frameleaf_confirm_you_title'),
      prompt: $t('frameleaf_confirm_you_body'),
      confirmText: provider.buttonText || $t('frameleaf_logs_sign_in_again'),
    });
    if (!confirmed) {
      return;
    }
    // a page cannot read whether this browser was to be remembered, so the new sign-in ends with the browser
    if (!setRememberMePreference(false) || !setOAuthContinue(location.href)) {
      fallback();
      return;
    }
    // on failure `authorize` has said so
    if (!(await oauth.authorize(new URL(Route.login(), location.origin), undefined, true))) {
      clearRememberMePreference();
    }
  } catch {
    fallback();
  }
};
