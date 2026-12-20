# Accessing Frameleaf Remotely

Choose from Frameleaf's built-in remote access or self-managed networking approaches to reach your server safely outside your home LAN.

## Managed remote access with Frameleaf Cloud

Link your server to a Frameleaf account, then open **Settings → Frameleaf Cloud → Remote access**:

- **Server licence (without a Cloud plan)** — provisions a Frameleaf direct address and TLS certificate so browsers reach your server directly whenever your router allows inbound traffic (via automatic port mapping or **I forward the port myself**). Without a plan, Frameleaf Cloud does not advertise this address, your Public server URL, or the relay to Buddy Backup partners, limiting partner sync to the local LAN.
- **Frameleaf Cloud plan** — enables Frameleaf's relay for networks behind carrier-grade NAT or strict ISP firewalls, adds support for a custom hostname on your own domain, includes a monthly relay allowance, and enables away-from-home connections for the native mobile apps.
- **Self-managed address** — your own domain behind a reverse proxy, a VPN, or Tailscale works without any licence or Cloud plan. Enter it under **Public server URL** so shared links and OAuth sign-in callbacks point to the right address.

Native mobile apps also support direct peer-to-peer WebRTC backups whenever your network allows direct traversal; see [Direct mobile backup](../features/direct-mobile-backup.md).

:::danger[Never expose raw HTTP port 2283 to the public internet]
Port-forwarding `2283` directly exposes unencrypted HTTP traffic and credentials to [man-in-the-middle interception](https://en.wikipedia.org/wiki/Man-in-the-middle_attack). Always terminate TLS or tunnel connections over a VPN.
:::

## Self-hosted option 1: personal VPN (WireGuard or OpenVPN)

A home VPN creates an encrypted tunnel directly into your local network without exposing Frameleaf's HTTP port publicly. For a WireGuard walkthrough, see the [Pi-hole WireGuard guide](https://docs.pi-hole.net/guides/vpn/wireguard/overview/).

**Advantages**

- Minimal attack surface: Frameleaf itself stays unreachable from the public internet.
- WireGuard and OpenVPN are mature, independently audited protocols.

**Trade-offs**

- Requires [Dynamic DNS](https://www.cloudflare.com/learning/dns/glossary/dynamic-dns/) (such as [DuckDNS](https://www.duckdns.org/)) if your ISP assigns dynamic IPs.
- Requires forwarding the VPN port on your router and running a VPN client on every remote device.

## Self-hosted option 2: Tailscale

When you cannot forward ports on your router (or sit behind [NAT](https://en.wikipedia.org/wiki/Network_address_translation)), [Tailscale](https://tailscale.com/) establishes encrypted peer-to-peer WireGuard tunnels automatically.

**Advantages**

- Works without router port forwarding and keeps Frameleaf off the public internet.
- Minimal setup on both server and client devices.

**Trade-offs**

- Requires running the Tailscale daemon on every server and client device, adding client-side privileged software (for example, the past Windows client [security advisory](https://github.com/tailscale/tailscale/security/advisories/GHSA-vqp6-rc3h-83cp)).
- Commercial service with a personal [free tier](https://tailscale.com/pricing/).

## Self-hosted option 3: HTTPS reverse proxy

Running a reverse proxy—either locally on your server or through an edge provider—lets browsers and mobile apps connect over HTTPS using your own domain (or a DDNS hostname) without a VPN client.

- For self-hosted TLS termination, [Nginx](https://docs.nginx.com/nginx/admin-guide/web-server/reverse-proxy/) is widely used (see Frameleaf's [reverse proxy examples](/administration/reverse-proxy.md)).
- Obtain free, trusted TLS certificates via [Let's Encrypt](https://letsencrypt.org/); [self-signed certificates](https://en.wikipedia.org/wiki/Self-signed_certificate) encrypt traffic but trigger browser trust warnings.
- Edge proxies such as [Cloudflare](https://www.cloudflare.com/learning/cdn/glossary/reverse-proxy/) mask your origin IP address and help absorb [DDoS traffic](https://www.cloudflare.com/learning/ddos/what-is-a-ddos-attack/).

**Advantages**

- No extra VPN software required on client devices.
- Supports front-door identity gates such as [Cloudflare Access](https://www.cloudflare.com/zero-trust/products/access/) for browser-only remote access.

**Trade-offs**

- More moving parts (DNS, certificates, proxy headers, and WebSocket forwarding).
- Exposes the web UI and API directly to the internet unless fronted by an access gate.
