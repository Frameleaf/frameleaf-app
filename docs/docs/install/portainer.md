---
sidebar_position: 50
title: Portainer
---

# Installing Frameleaf with Portainer

Deploy Frameleaf in Portainer through its **Stacks** editor:

1. In Portainer's left navigation, choose **Stacks**, then select **Add stack**.
2. Enter a stack name (for example, `frameleaf`) and choose **Web Editor** as the build method.
3. Paste the contents of [`docker-compose.yml`](https://github.com/Frameleaf/frameleaf-app/releases/latest/download/docker-compose.yml) from the latest Frameleaf release.
4. Inside the Compose editor, change every `env_file:` entry from `.env` to `stack.env` so containers pick up Portainer's stack variables.
5. Under **Environment variables**, click **Advanced mode**:

<img
  src={require('./img/env-1.webp').default}
  width="50%"
  style={{border: '1px solid #ddd'}}
  alt="Portainer Environment variables Advanced mode toggle"
/>

6. Paste the contents of [`example.env`](https://github.com/Frameleaf/frameleaf-app/releases/latest/download/example.env) from the same Frameleaf release.
7. Switch back to **Simple mode** and update the required settings:
   - Replace `DB_PASSWORD` with a strong password (and adjust any custom database settings if needed).
   - Set `DB_DATA_LOCATION` to an absolute local SSD path for PostgreSQL data.
   - Set `UPLOAD_LOCATION` to an absolute path where uploaded and generated media will live.
8. Select **Deploy the stack**.

:::tip[First-run configuration]
Once containers finish starting, proceed to [Post Installation](/install/post-install.mdx).
:::
