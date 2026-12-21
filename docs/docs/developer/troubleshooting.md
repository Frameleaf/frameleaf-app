# Developer Troubleshooting

:::tip Community support
Need help resolving a local build or runtime snag? Start a thread in [GitHub Discussions](https://github.com/Frameleaf/frameleaf-app/discussions).
:::

## Common Local Environment Issues {#known-issues}

### Developing on Windows {#running-on-windows}

Native Windows filesystem and container quirks can cause permission and file-watching issues. When possible, develop on Linux or run Docker inside **WSL2** with the repository cloned directly onto the Linux WSL2 filesystem rather than `/mnt/c/`.

### PostgreSQL Bind Mounts on NTFS {#ntfs-mounted-volumes}

Both `docker-compose.dev.yml` and `docker-compose.prod.yml` persist PostgreSQL data to host directories. Because PostgreSQL runs `chown` on its data directory during boot, NTFS mounts fail with ownership errors—store `UPLOAD_LOCATION` and PostgreSQL volumes on a POSIX filesystem (such as ext4 inside WSL2) or review [this Docker forum discussion](https://forums.docker.com/t/data-directory-var-lib-postgresql-data-pgdata-has-wrong-ownership/17963/24) for workarounds.
