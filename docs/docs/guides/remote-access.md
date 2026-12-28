# Accessing Frameleaf Remotely

Choose from Frameleaf's built-in remote access or self-managed networking approaches to reach your server safely outside your home LAN.

## Secure address on your home network (free)

Every Frameleaf server gets a secure `https://` address for use at home. It needs no licence, no Cloud plan and no linked Frameleaf account, and it is on by default.

The address looks like `https://192-168-1-10.<your-server>.frameleaf.net:2443`, where the first part is your server's address on your home network. It points straight at your server: your photos and your sign-in never pass through Frameleaf Cloud. When you open the sign-in page at the plain `http://` address, Frameleaf checks that the secure address works from your device and switches to it before you type a password. The browser extension and the iCloud bridge use it too: in Save to Frameleaf, type your home address (such as `192.168.1.10:2283`) and it signs in at the secure one. If you already signed in there without HTTPS, open the extension's Settings and choose **Use the secure address**; you stay signed in and items still waiting are kept.

- **What it needs** — your server must be able to reach Frameleaf Cloud (outbound only), and its HTTPS port must be published. The standard Compose files publish `2443`, and Frameleaf Manager publishes `2443` or the next free port on its own. To use another, set `FRAMELEAF_HOST_HTTPS_PORT` (with Manager, on the Manager container; `0` turns it off) and the secure address follows it. Nothing is opened on your router.
- **Your server's home address** — Frameleaf Manager finds it and tells the server on its own, including when your router gives the server a new address. Set `FRAMELEAF_LOCAL_URL` only to use a different address, or when the server runs without Manager and cannot find its address.
- **Home only** — this address answers devices on your home network and nothing else. To reach your server from elsewhere, use one of the options below.
- **Certificate** — your server asks Let's Encrypt for the certificate itself and keeps the private key. Frameleaf Cloud only publishes the DNS records that prove the name is yours.
- **A short wait is normal** — Frameleaf issues a limited number of new certificates each week. A new server may be put in line; it tries again on its own, and **Settings → Frameleaf Cloud → Remote access → Local HTTPS** shows where it stands.
- **Routers that block it** — some routers refuse to resolve a public name to a home address (often called DNS rebinding protection). The sign-in page then stays on the `http://` address and says so, and the browser extension asks you to turn on **Allow a local server without HTTPS** instead. Allow `frameleaf.net` in the router's rebinding settings, or use a different DNS server on the device.
- **Turning it off** — switch off **Settings → Frameleaf Cloud → Remote access → Local HTTPS**. Your server stops answering on the address and tells Frameleaf Cloud to remove the name. If you also use managed remote access, that keeps working.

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
