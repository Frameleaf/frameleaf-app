# OAuth Authentication

Frameleaf supports single sign-on through external identity providers using [OpenID Connect][oidc] (OIDC) on top of OAuth 2.0.

:::tip
If your identity provider rejects the `frameleaf-auth:///oauth-callback` custom URI scheme, configure the server's HTTPS forwarding endpoint described under [Mobile Redirect URI](#mobile-redirect-uri).
:::

## Supported Providers {#overview}

Any standards-compliant OIDC provider works with Frameleaf, including:

- [Authentik](https://docs.goauthentik.io/add-secure-apps/providers/oauth2/)
- [Authelia](https://www.authelia.com/configuration/identity-providers/openid-connect/clients/)
- [Keycloak](https://www.keycloak.org)
- [Google Identity](https://developers.google.com/identity/openid-connect/openid-connect)
- [Okta](https://www.okta.com/openid-connect/)

## Identity Provider Prerequisites {#prerequisites}

Create a dedicated OIDC client application in your identity provider before enabling OAuth inside Frameleaf:

1. **Client settings:**
   - **Provider protocol:** `OpenID Connect` / `OAuth2`
   - **Client type:** `Confidential`
   - **Application type:** `Web`
   - **Grant type:** `Authorization Code` (with PKCE `S256` where supported)

2. **Allowed redirect URIs:**
   Register every web origin you use to open Frameleaf plus the mobile callback URI:
   - Mobile app: `frameleaf-auth:///oauth-callback` (required for iOS and Android unless using Mobile Redirect URI Override)
   - Web sign-in: `http://DOMAIN:PORT/auth/login`
   - Web account linking: `http://DOMAIN:PORT/user-settings`

   Representative URI sets:
   - **Localhost:** `http://localhost:2283/auth/login`, `http://localhost:2283/user-settings`
   - **LAN IP:** `http://192.168.0.200:2283/auth/login`, `http://192.168.0.200:2283/user-settings`
   - **Public HTTPS:** `https://photos.example.com/auth/login`, `https://photos.example.com/user-settings`
   - **Mobile:** `frameleaf-auth:///oauth-callback`

3. **Backchannel logout (optional):**
   If your provider supports OIDC backchannel logout, register `http://DOMAIN:PORT/api/oauth/backchannel-logout`.

## Verified Email Requirement {#verified-email-addresses}

Frameleaf matches an incoming OAuth sign-in to an existing account by email—or auto-registers a new account—only when the provider asserts `email_verified` as boolean `true` (or string `"true"`). Sign-ins with missing or unverified email claims are rejected with an explanatory message.

:::note Upgrading with providers that omit `email_verified`
Providers such as Microsoft Entra ID may not emit `email_verified` by default. Unlinked users cannot match by email or auto-register until you configure a claim mapping for `email_verified`. Accounts already linked by provider subject ID continue signing in normally.
:::

## Callback Validation and Refused Sign-Ins {#refused-and-expired-sign-ins}

An OAuth callback completes only in the browser or mobile app that initiated it and before the provider's authorization code expires. Failed callbacks return HTTP `400` with a fixed, sanitized error message without creating a session:

- Provider refusal or user cancellation (`error=` query parameter): _"The identity provider did not approve the sign-in"_
- Mismatched `state` or `iss`: _"This sign-in was started somewhere else or has expired"_
- Reused, expired, or PKCE-mismatched code (`invalid_grant`): _"This sign-in link has expired or was already used"_

Raw provider error parameters are never echoed onto the sign-in screen, and post-login `continue` redirects stay strictly on the same server origin. Callbacks opened in another tab of the same browser remain valid for 15 minutes.

## Confirming Sensitive Actions {#confirming-sensitive-actions}

Restoring a backup, starting maintenance mode and removing a person need a sign-in from the last 10 minutes. The web app and older mobile apps are asked for it only when an administrator turns on **Apply to older apps too** under **Settings → Access & security**. An administrator who signs in through your provider, including one with no Frameleaf password, confirms by signing in there again. Frameleaf then returns to the same page so they can start the action again. This new web sign-in lasts until the browser is closed.

Frameleaf asks the provider for a new sign-in with `prompt=login` and `max_age=0`, and measures the 10 minutes from the `auth_time` claim in the ID token. A single sign-on that skips the provider's sign-in page keeps the time of the original sign-in. If your provider doesn't send `auth_time`, its sign-ins can't confirm these actions; the administrator needs a Frameleaf password or a linked Frameleaf account instead.

## Configuring OAuth in Frameleaf {#enable-oauth}

Open **Settings → Access & security → Sign-in methods** and configure your OIDC client fields:

| Setting                                              | Type    | Default                | Purpose                                                                                                                                  |
| ---------------------------------------------------- | ------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Enabled                                              | boolean | `false`                | Turns OAuth sign-in on or off                                                                                                            |
| `issuer_url`                                         | URL     | _(required)_           | Provider OpenID Connect discovery URL                                                                                                    |
| `client_id`                                          | string  | _(required)_           | OAuth client identifier                                                                                                                  |
| `client_secret`                                      | string  | _(required)_           | OAuth client secret                                                                                                                      |
| `scope`                                              | string  | `openid email profile` | Space-separated OIDC scopes                                                                                                              |
| `id_token_signed_response_alg`                       | string  | `RS256`                | Expected ID token signing algorithm (e.g., `RS256`, `HS256`); leave blank to accept algorithms advertised in provider discovery metadata |
| `userinfo_signed_response_alg`                       | string  | `none`                 | Expected UserInfo signing algorithm (`RS256`, `HS256`, etc.)                                                                             |
| `prompt`                                             | string  | _(empty)_              | Optional authorization prompt directive (`select_account`, `login`, `consent`)                                                           |
| `end_session_endpoint`                               | URL     | _(empty)_              | Custom HTTP(S) logout endpoint URL                                                                                                       |
| Request timeout                                      | number  | `30000` (30 s)         | Milliseconds to wait for OIDC HTTP requests before failing                                                                               |
| Storage Label Claim                                  | string  | `preferred_username`   | Claim supplying initial storage label¹                                                                                                   |
| Role Claim                                           | string  | `frameleaf_role`       | Claim supplying initial role (`user` or `admin`)¹                                                                                        |
| Storage Quota Claim                                  | string  | `frameleaf_quota`      | Claim supplying initial storage quota¹                                                                                                   |
| Default Storage Quota (GiB)                          | number  | `0`                    | Fallback quota when the quota claim is absent (`0` or empty = unlimited)                                                                 |
| Button Text                                          | string  | `Login with OAuth`     | Label shown on the OAuth button                                                                                                          |
| Auto Register                                        | boolean | `true`                 | Automatically create a Frameleaf account on first OAuth sign-in                                                                          |
| [Auto Launch](#auto-launch)                          | boolean | `false`                | Redirect straight to the OAuth provider instead of showing the login form                                                                |
| [Mobile Redirect URI Override](#mobile-redirect-uri) | URL     | _(empty)_              | HTTPS callback override for providers that reject custom URI schemes                                                                     |

:::note Claim evaluation¹
Storage label, role, and quota claims are read once during initial user provisioning and are not continuously resynchronized afterward.
:::

:::info Issuer URL discovery
Provide a base issuer URL or full discovery URL returning valid JSON, such as:

- `https://accounts.google.com/.well-known/openid-configuration`
- `http://localhost:9000/application/o/frameleaf/.well-known/openid-configuration`

Frameleaf appends `/.well-known/openid-configuration` automatically if omitted.
:::

## Auto Launch {#auto-launch}

Enabling **Auto Launch** sends visitors directly from the login page to your OAuth provider. To reach the standard login screen anyway, navigate to `/auth/login?autoLaunch=0` (or press your browser's Back button). Conversely, append `?autoLaunch=1` to `/auth/login` when linking from an external portal (such as Nextcloud's External Sites app) to trigger immediate SSO on demand.

## Mobile Redirect URI {#mobile-redirect-uri}

Frameleaf's mobile apps listen on the [custom URL scheme](https://developer.apple.com/documentation/xcode/defining-a-custom-url-scheme-for-your-app) `frameleaf-auth:///oauth-callback`. For providers that accept only `https://` redirect URIs, route mobile callbacks through Frameleaf's server forwarder:

1. Register `https://DOMAIN/api/oauth/frameleaf-mobile-redirect` (for example `https://photos.example.com/api/oauth/frameleaf-mobile-redirect`) in your identity provider. Frameleaf validates and redirects requests on this route to `frameleaf-auth:///oauth-callback`.
2. Enable **Mobile Redirect URI Override** in Frameleaf's OAuth settings and enter that exact URL.

Any override URL that does not match this server's forwarding route is rejected during mobile sign-in. Inspect the exact expected URL under **Settings → Access & security → Sign-in methods → Mobile app callback**.

## Provider Examples {#example-configuration}

<details>
<summary>Authelia</summary>

### Authelia Configuration

The snippet below configures OIDC in Authelia with an optional LDAP attribute (`frameleafquota`) exposed as the `frameleaf_quota` claim:

```yaml title="configuration.yml"
authentication_backend:
  ldap:
    attributes:
      extra:
        frameleafquota:
          name: frameleaf_quota
          multi_valued: false
          value_type: integer
identity_providers:
  oidc:
    claims_policies:
      frameleaf_policy:
        custom_claims:
          frameleaf_quota:
            attribute: frameleaf_quota
    scopes:
      frameleaf_scope:
        claims: [frameleaf_quota]
    clients:
      - client_id: frameleaf
        client_name: Frameleaf
        client_secret: '$pbkdf2-sha512$310000$<replace-with-generated-secret-hash>'
        public: false
        require_pkce: true
        pkce_challenge_method: S256
        redirect_uris:
          - https://photos.example.com/auth/login
          - https://photos.example.com/user-settings
          - frameleaf-auth:///oauth-callback
        scopes: [openid, profile, email, frameleaf_scope]
        claims_policy: frameleaf_policy
        response_types: [code]
        grant_types: [authorization_code]
        id_token_signed_response_alg: RS256
        userinfo_signed_response_alg: RS256
        token_endpoint_auth_method: client_secret_post
```

Matching Frameleaf OAuth settings:

| Field                              | Example Value                                                    |
| ---------------------------------- | ---------------------------------------------------------------- |
| Issuer URL                         | `https://auth.example.com`                                       |
| Client ID                          | `frameleaf`                                                      |
| Client Secret                      | `<your plaintext secret>`                                        |
| Token Endpoint Auth Method         | `client_secret_post`                                             |
| Scope                              | `openid email profile frameleaf_scope`                           |
| ID Token Signed Response Algorithm | `RS256`                                                          |
| Userinfo Signed Response Algorithm | `RS256`                                                          |
| End Session Endpoint               | `https://auth.example.com/logout?rd=https://photos.example.com/` |
| Storage Label Claim                | `uid`                                                            |
| Storage Quota Claim                | `frameleaf_quota`                                                |
| Default Storage Quota (GiB)        | `0` (unlimited)                                                  |
| Button Text                        | `Sign in with Authelia` (optional)                               |
| Auto Register                      | Enabled (optional)                                               |
| Auto Launch                        | Enabled (optional)                                               |
| Mobile Redirect URI Override       | Disabled                                                         |

</details>

<details>
<summary>Authentik</summary>

### Authentik Configuration

Configure an Authentik OAuth2/OpenID Provider:

1. Under **Protocol settings**, select **Confidential** as the **Client type**.
2. In **Redirect URIs/Origins (RegEx)**, enter one URI per line for each Frameleaf origin (such as `https://photos.example.com/auth/login` and `https://photos.example.com/user-settings`) along with the mobile callback from [Mobile Redirect URI](#mobile-redirect-uri).
3. Copy the generated **Client ID** and **Client Secret** into Frameleaf.

Matching Frameleaf OAuth settings:

| Field                        | Example Value                                            |
| ---------------------------- | -------------------------------------------------------- |
| Issuer URL                   | `https://authentik.example.com/application/o/frameleaf/` |
| Client ID                    | `<Authentik Client ID>`                                  |
| Client Secret                | `<Authentik Client Secret>`                              |
| Scope                        | `openid email profile`                                   |
| Signing Algorithm            | `RS256`                                                  |
| Storage Label Claim          | `preferred_username`                                     |
| Storage Quota Claim          | `frameleaf_quota`                                        |
| Default Storage Quota (GiB)  | `0` (unlimited)                                          |
| Button Text                  | `Sign in with Authentik` (optional)                      |
| Auto Register                | Enabled (optional)                                       |
| Auto Launch                  | Enabled (optional)                                       |
| Mobile Redirect URI Override | Disabled                                                 |

</details>

<details>
<summary>Google</summary>

### Google OAuth Configuration

In Google Cloud Console, add these three entries under **Authorised redirect URIs** and save (Google propagation can take 5 minutes to several hours):

1. `https://photos.example.com/auth/login`
2. `https://photos.example.com/user-settings`
3. `https://photos.example.com/api/oauth/frameleaf-mobile-redirect`

Matching Frameleaf OAuth settings:

| Field                        | Example Value                                                    |
| ---------------------------- | ---------------------------------------------------------------- |
| Issuer URL                   | `https://accounts.google.com`                                    |
| Client ID                    | `<Google OAuth Client ID>.apps.googleusercontent.com`            |
| Client Secret                | `<Google OAuth Client Secret>`                                   |
| Scope                        | `openid email profile`                                           |
| Signing Algorithm            | `RS256`                                                          |
| Storage Label Claim          | `preferred_username`                                             |
| Storage Quota Claim          | `frameleaf_quota`                                                |
| Default Storage Quota (GiB)  | `0` (unlimited)                                                  |
| Button Text                  | `Sign in with Google` (optional)                                 |
| Auto Register                | Enabled (optional)                                               |
| Auto Launch                  | Enabled                                                          |
| Mobile Redirect URI Override | Enabled (required for Google)                                    |
| Mobile Redirect URI          | `https://photos.example.com/api/oauth/frameleaf-mobile-redirect` |

</details>

<details>
<summary>Keycloak</summary>

### Keycloak Configuration

Register a `frameleaf` OpenID Connect client in your Keycloak realm:

1. **General settings:** Select OpenID Connect and set **Client ID** to `frameleaf`.
2. **Access settings:** Set **Root URL**, **Home URL**, and **Admin URL** to your server origin (e.g., `https://photos.example.com`). Add `https://photos.example.com/auth/login`, `https://photos.example.com/user-settings`, and your [Mobile Redirect URI](#mobile-redirect-uri) to **Valid redirect URIs**. Set **Valid post logout redirect URIs** and **Web origins** to `+`.
3. **Capability config:** Match the options illustrated below:

<img src={require('./img/keycloak-capability-config.webp').default} width="100%" title="Keycloak Client Capability Configuration" />

Matching Frameleaf OAuth settings:

| Field                        | Example Value                                     |
| ---------------------------- | ------------------------------------------------- |
| Issuer URL                   | `https://<KEYCLOAK_DOMAIN>/realms/<YOUR_REALM>`   |
| Client ID                    | `frameleaf`                                       |
| Client Secret                | Copied from **Clients → frameleaf → Credentials** |
| Scope                        | `openid email profile`                            |
| Signing Algorithm            | `RS256`                                           |
| Storage Label Claim          | `preferred_username`                              |
| Role Claim                   | `frameleaf_role`                                  |
| Storage Quota Claim          | `frameleaf_quota`                                 |
| Default Storage Quota (GiB)  | `0` (unlimited)                                   |
| Button Text                  | `Sign in with Keycloak` (recommended)             |
| Auto Register                | Enabled (optional)                                |
| Auto Launch                  | Enabled (optional)                                |
| Mobile Redirect URI Override | Disabled                                          |

Map Keycloak client roles to the `frameleaf_role` claim via a protocol mapper.

Fresh Frameleaf installs default to `frameleaf_role` and `frameleaf_quota`, while existing installations preserve their previously saved claim mappings (and file-backed configs keep their configured values). Update both the identity provider mapper and Frameleaf settings together when adopting new claim names.

</details>

[oidc]: https://openid.net/connect/
