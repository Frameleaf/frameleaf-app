# Setting Up an External Library

import ComposeBuilder from '/docs/partials/_compose-builder.mdx';

This walkthrough adds a local directory on your Docker host to Frameleaf as an [External Library](/features/libraries).

## 1. Bind-mount host directories into `frameleaf-server`

<ComposeBuilder query="storage.externalLibraries.0.path=&storage.externalLibraries.0.readOnly=true" />

Add one or more volume entries under `frameleaf-server` in `docker-compose.yml`. Omit `:ro` only if you want Frameleaf to delete external media or write [XMP sidecar](/features/xmp-sidecars) edits back to those folders:

```diff title="docker-compose.yml"
 frameleaf-server:
   volumes:
     - ${UPLOAD_LOCATION}:/data
+    - /home/user/photos1:/home/user/photos1:ro
+    - /mnt/photos2:/mnt/photos2:ro # Optional additional mount
```

Apply the updated mount configuration:

```bash
docker compose up -d
```

## 2. Create and scan the library

:::info[Administrator required]
External library creation and folder mapping require an administrator account.
:::

1. Open **Settings** from the sidebar to enter the Command Center, then select **Libraries**.
2. Click **Add external library**.
3. Give the library a name and assign its **Owner** (cannot be changed later).
4. Under **Import folders**, add `/home/user/photos1` (matching the container mount path).
5. Select **Create library**—creating the library does not trigger a scan automatically.
6. Choose the newly created library in the list and select **Scan library**.

## 3. Verify background processing

1. Open **Settings → Computers & background work → Background work**.
2. Confirm that library scan, thumbnail generation, and metadata extraction jobs are running.
