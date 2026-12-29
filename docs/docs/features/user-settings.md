# Account and User Settings

Every Frameleaf account has its own settings panel for personalizing profile details, controlling sidebar tools, creating scoped API keys, reviewing active sessions, and managing Locked privacy rules.

To open your settings, click your avatar in the upper-right corner and select **Account settings**, or select **Settings** directly in the sidebar.

Personal preferences (profile, Frameleaf account linking, download defaults, and **Tools & sidebar**) live under **Your preferences**, while security controls (password, Locked folder PIN, API keys, OAuth sign-in provider, signed-in devices, and Locked tags & people) live under **Access & security**.

The same menu switches between [Frameleaf 2.0 and the classic look](/features/frameleaf-2-0.md).

## Personal account controls

All changes in these sections apply exclusively to your own account:

- **Your profile** — upload or remove an avatar image, pick the fallback avatar color, and update your display name or email address. Uploading an unsupported image leaves your previous avatar unchanged.
- **Password** — enter your current password and confirm your new one. **Sign out my other devices** stays enabled by default while keeping your current session active.
- **Locked folder PIN** — set, rotate, or clear the six-digit PIN guarding your Locked view. **Forgot your PIN?** resets it after verifying your account password (if password login is disabled on your server, ask your administrator for help).
- **API keys** — create keys scoped to specific permissions or full access, rename or update permissions later, rotate credentials, or revoke keys. New and rotated secrets appear only once, and rotating invalidates the previous secret immediately.
- **Sign-in provider (OAuth)** — link or unlink your account with the server's configured OAuth provider and jump to the provider's account portal when configured.
- **Signed-in devices** — audit active logins and sign out individual devices or every session other than the current one.
- **Frameleaf account** — link or unlink your Frameleaf Cloud account whenever the administrator has enabled the integration; local sign-in remains available otherwise.
- **Supporter status** — activate or remove a personal supporter key; administrators also manage the server support key as a separate action here.

## Locked tags, people, and pets

Configure which tags, people, and pets stay automatically hidden in Locked, and choose whether rules apply only to your own media or to every item visible to you. Existing rules stay concealed until you unlock with your PIN, and edits can be saved only during an unlocked session:

- Locking a parent tag automatically covers every nested child tag, indicated inline in the list.
- If a referenced tag, person, or pet is later removed, its rule stays listed as unavailable rather than silently unlocking anything until you explicitly remove the rule.
- If another tab or device modifies your rules while you are editing, Frameleaf preserves your unsaved edits on screen and prompts you to reload the latest rules before saving—without blocking unrelated settings changes.
- If your Locked session times out before saving, pending rule changes are discarded and you must unlock again.

:::tip[Password resets]
Administrators can reset a user's password via [User Management](/administration/user-management.mdx), or recover an administrator password using a [Server Command](/administration/server-commands.md).
:::
