# Reverse Proxy Configuration

Placing a reverse proxy in front of Frameleaf lets you terminate HTTPS, manage domain routing, and integrate with existing network infrastructure. Every proxy hop must forward standard client headers (`Host`, `X-Real-IP`, `X-Forwarded-Proto`, and `X-Forwarded-For`), enable WebSocket upgrades, and allow large request bodies and generous upload timeouts for videos.

:::caution Root path required
Frameleaf must be mounted at the root of a domain or subdomain (for example `https://photos.example.com`). Hosting under a sub-path such as `/photos` is not supported.
:::

:::info Let's Encrypt HTTP-01 challenges
If you renew certificates with the [Let's Encrypt HTTP-01 challenge](https://letsencrypt.org/docs/challenge-types/#http-01-challenge), ensure `/.well-known/frameleaf` still routes to `frameleaf-server` rather than an ACME challenge directory so mobile app discovery continues working.
:::

## Nginx {#nginx-example-config}

Replace `<public_hostname>` with your external domain and `<frameleaf_host>` with the LAN address or container name of your Frameleaf server.

:::caution Enable TLS before exposing externally
The snippet below omits TLS directives for brevity. Serving plain HTTP exposes login credentials on the network; configure an HTTPS server block (`listen 443 ssl`, `ssl_certificate`, `ssl_certificate_key`) with an HTTP-to-HTTPS redirect, or terminate TLS upstream, before exposing Frameleaf beyond your private LAN.
:::

```nginx title="nginx.conf"
server {
  server_name <public_hostname>;

  # Permit large video uploads and stream directly without disk buffering
  client_max_body_size 50000M;
  proxy_request_buffering off;
  client_body_buffer_size 1024k;

  # Preserve host (with port), client IP, and protocol
  proxy_set_header Host $http_host;
  proxy_set_header X-Real-IP $remote_addr;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;

  # HTTP/1.1 keep-alive and WebSocket support
  proxy_http_version 1.1;
  proxy_redirect off;

  # Extended timeouts for large video uploads
  proxy_read_timeout 600s;
  proxy_send_timeout 600s;
  send_timeout 600s;

  location / {
    proxy_pass http://<frameleaf_host>:2283;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
  }

  # Uncomment when using ACME HTTP-01 challenges so mobile discovery still reaches Frameleaf
  # location = /.well-known/frameleaf {
  #   proxy_pass http://<frameleaf_host>:2283;
  # }
}
```

## Caddy {#caddy-example-config}

[Caddy](https://caddyserver.com/) provisions HTTPS certificates automatically and forwards WebSockets and large uploads cleanly out of the box:

```caddyfile title="Caddyfile"
photos.example.org {
  reverse_proxy http://<frameleaf_host>:2283
}
```

## Apache HTTP Server {#apache-example-config}

:::caution Enable TLS before exposing externally
Add a `<VirtualHost *:443>` block with `SSLEngine on`, `SSLCertificateFile`, and `SSLCertificateKeyFile` (plus a redirect from port 80), or terminate TLS upstream, before making this host reachable outside your LAN.
:::

```apacheconf title="frameleaf.conf"
<VirtualHost *:80>
  ServerName photos.example.org
  ProxyRequests Off
  ProxyPreserveHost On
  ProxyPass / http://127.0.0.1:2283/ timeout=600 upgrade=websocket
  ProxyPassReverse / http://127.0.0.1:2283/
</VirtualHost>
```

## Traefik v3 {#traefik-proxy-example-config}

Raise `respondingTimeouts` on the Traefik entrypoint serving Frameleaf (for example `websecure` on port `443`). Traefik's 60-second default frequently aborts large video uploads with HTTP `499`; 600 seconds provides headroom for typical uploads.

```yaml title="traefik.yaml"
entryPoints:
  websecure:
    address: ':443'
    transport:
      respondingTimeouts:
        readTimeout: '600s'
        idleTimeout: '600s'
```

Attach router and service labels to `frameleaf-server` in `docker-compose.yml` (ensuring `frameleaf-server` joins the Docker network Traefik watches):

```yaml title="docker-compose.yml"
services:
  frameleaf-server:
    labels:
      traefik.enable: 'true'
      traefik.http.routers.frameleaf.entrypoints: websecure
      traefik.http.routers.frameleaf.rule: Host(`photos.example.com`)
      traefik.http.services.frameleaf.loadbalancer.server.port: '2283'
```
