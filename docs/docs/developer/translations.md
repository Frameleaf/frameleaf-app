# Localization and Translations

All Frameleaf UI strings, server notifications, and transactional email templates are translated via pull requests in the [Frameleaf repository](https://github.com/Frameleaf/frameleaf-app). English (`i18n/en.json`) serves as the canonical web catalog, with each target locale stored in its own JSON file under `i18n/`.

## Adding or Updating Translations {#contributing-translations}

1. Fork the repository and create a branch for your translation updates.
2. Edit the target locale files under `i18n/`, matching keys defined in `i18n/en.json`. Every language exposed in Settings must stay 100% complete across all English keys: `en`, `fr`, `es`, `de`, `it`, `pt`, `nl`, `pl`, `sv`, `da`, and `nb_NO`. Whenever a pull request adds or rewords a user-facing string, ship all ten translations in the same PR.
3. Open a pull request summarizing the languages and strings updated.

**Translation rules:**

- Preserve argument names, rich-text tags, and `select` option keys untouched.
- Translate whole sentences rather than concatenating fragments, using natural plural forms for each language.
- Leave product names (such as `Frameleaf`), URLs, and code snippets in English and uninflected.
- Use European Portuguese for `pt` and Norwegian Bokmål for `nb_NO`.

Verify web catalog completeness and message syntax with:

```bash
pnpm --filter frameleaf-web exec vitest run src/lib/i18n.spec.ts src/lib/i18n-catalogues.spec.ts
```

### Server Notifications and Transactional Emails

- **Account notifications:** Canonical English templates live in `server/src/utils/notification-locale.ts`, and translations live in `server/src/utils/notification-translations.json` (note the hyphenated `nb-NO` key for Bokmål). Notification templates use simple `{placeholder}` substitution rather than ICU syntax. Keep every offered locale updated and verify with `notification-locale.spec.ts`. Selecting a language during setup or in Settings saves the account's notification language; accounts without an explicit choice inherit the first non-English language opened in the app.
- **Server emails:** English strings live in `server/src/emails/translations/en.json`, with translations in `server/src/emails/translations/locales.json` using the same locale keys and `{placeholder}` format as notifications. Update all offered locales together and verify with `email.repository.spec.ts`. Custom administrator email copy and studio client gallery emails are delivered verbatim.

## ICU Message Syntax {#international-message-format}

Web translations format plurals, numbers, and dates using [ICU MessageFormat](https://unicode-org.github.io/icu/userguide/format_parse/messages/), parsed at runtime by [`intl-messageformat`](https://www.npmjs.com/package/intl-messageformat). Use the interactive examples in the [FormatJS documentation](https://formatjs.io/docs/intl-messageformat/) to validate complex plural or select expressions.
