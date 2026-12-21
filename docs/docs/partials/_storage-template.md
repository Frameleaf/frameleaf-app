Administrators can define custom folder and filename patterns for uploaded assets, paired with per-user [storage labels](/administration/user-management/#set-storage-label-for-user).

:::tip
Take a synchronized backup of both PostgreSQL and your media storage before reorganizing files on disk. Review [what to preserve](/administration/backup-and-restore#what-to-preserve).
:::

Configure your pattern using the template editor under **Settings → Storage & originals → Originals & folder structure**. Combine built-in placeholder variables with literal path text; if two assets resolve to the same filename, Frameleaf appends a numeric suffix automatically instead of overwriting either file.

All date and time placeholders evaluate in the server's configured local timezone.

```bash title="Default storage template"
{{y}}/{{y}}-{{MM}}-{{dd}}/{{filename}}
```

To enable or customize the template:

1. Open **Settings → Storage & originals → Originals & folder structure** and enable **Enable storage template engine**. Keep hash verification active unless you fully understand the trade-offs.
2. Pick a built-in preset or author a custom Handlebars expression using the listed tokens, verifying the live path preview.
3. Click **Save changes**.

:::info
Template edits apply immediately to future uploads. To move existing uploaded files into the updated folder structure, trigger the **Storage organization** job under **Settings → Computers & background work → Background work**.
:::

:::tip
When an asset belongs to multiple albums, `{{album}}` resolves to the most recently created album. Handlebars escapes HTML characters by default (`&` becomes `&amp;`); use triple braces (`{{{album}}}`) to emit raw characters, as explained in the [Handlebars escaping reference](https://handlebarsjs.com/guide/expressions.html#html-escaping).
:::

Whenever you adjust your pattern later, running the **Storage organization** job migrates existing assets cleanly to the new layout.

You can branch on album membership with `{{#if album}}`, `{{else}}`, and `{{/if}}`. The expression below places album photos under their album directory and uncategorized assets under `Other/<month>`:

```handlebars
{{y}}/{{#if album}}{{album}}{{else}}Other{{/if}}/{{MM}}/{{filename}}
```
