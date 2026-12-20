# Inspecting the Database with pgAdmin

This guide adds a temporary [pgAdmin](https://www.pgadmin.org/) container alongside your Frameleaf Compose stack so you can browse tables and run read-only inspection queries from a browser.

## 1. Create an overlay Compose file

Place `docker-compose-pgadmin.yml` in the same folder as your `docker-compose.yml` and replace the placeholder credentials:

```yaml title="docker-compose-pgadmin.yml"
services:
  pgadmin:
    image: dpage/pgadmin4
    container_name: pgadmin4_container
    restart: always
    ports:
      - '8888:80'
    environment:
      PGADMIN_DEFAULT_EMAIL: admin@example.com
      PGADMIN_DEFAULT_PASSWORD: replace-with-strong-password
    volumes:
      - pgadmin-data:/var/lib/pgadmin

volumes:
  pgadmin-data:
```

Launch Frameleaf together with pgAdmin:

```bash
docker compose -f docker-compose.yml -f docker-compose-pgadmin.yml up -d
```

## 2. Register the Frameleaf PostgreSQL server

1. Browse to [http://localhost:8888](http://localhost:8888) and sign in with the `PGADMIN_DEFAULT_EMAIL` and `PGADMIN_DEFAULT_PASSWORD` values above.
2. Right-click **Servers** → **Register → Server...** and enter the connection settings under the **Connection** tab.

:::note[Match your `.env` credentials]
The table below assumes the default values from `example.env`; substitute your own `DB_DATABASE_NAME`, `DB_USERNAME`, and `DB_PASSWORD` if you customized them.
:::

| pgAdmin field        | Default value        |
| -------------------- | -------------------- |
| Host name/address    | `frameleaf_postgres` |
| Port                 | `5432`               |
| Maintenance database | `frameleaf`          |
| Username             | `postgres`           |
| Password             | `postgres`           |

3. Click **Save** to open the connection to Frameleaf's PostgreSQL database.
