# Maintenance Mode

Maintenance mode pauses normal library traffic so administrators can safely execute high-impact operations such as database restoration.

Enter maintenance mode using either method:

- Click **Start maintenance** under **Settings → Maintenance → Maintenance mode**.
- Run the `enable-maintenance-mode` [server CLI command](./server-commands.md).

## Signing In While Maintenance Mode Is Active {#logging-in-during-maintenance}

Maintenance mode uses a dedicated token-based session. When activated from the web settings page, your browser signs in automatically once the server restarts into maintenance mode.

If your maintenance session expires or you activated maintenance mode from the CLI, recover access in one of three ways:

- Check the server container logs for the 🚧 maintenance login URL. Frameleaf builds this URL from your **Public server URL** (**Settings → Frameleaf Cloud → Remote access**) or your linked Frameleaf Cloud HTTPS address; if neither is configured, the log prints only the relative path (`/maintenance?token=…`), which you can append to your normal server address.
- Re-run `enable-maintenance-mode` via the [server CLI](./server-commands.md) to mint a fresh login URL.
- Run `disable-maintenance-mode` via the [server CLI](./server-commands.md) and restart maintenance mode from **Settings → Maintenance**.
