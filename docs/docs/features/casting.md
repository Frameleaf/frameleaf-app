# Casting to a TV

Frameleaf's web application includes experimental support for the Google Cast protocol, letting you send photos and videos directly to compatible screens such as Chromecast devices and Nest Hubs. If you use the mobile apps instead, Google Cast is already integrated into Frameleaf for Android, while the iPhone and iPad app streams to Apple TV via AirPlay.

Photos and videos in [Locked](./locked.md) are never offered for casting.

## Turning on Google Cast in the web app

Web casting is off by default because the browser must fetch Google's Cast SDK scripts from Google's servers when the page initializes. Keeping the feature opt-in prevents third-party script requests unless you actively choose to use it.

Follow these steps to enable web casting:

1. From the sidebar, open **Settings**, then navigate to **Your preferences → Tools & sidebar**.
2. Locate the **Cast to a TV** entry and toggle **Use** on.

If that toggle is disabled or cannot be switched on, your server administrator has restricted casting for your account.

## Prerequisites and constraints

Before the Cast icon appears and playback works reliably, verify that your deployment meets these requirements:

1. **HTTPS access is required** — browsers only expose the Cast menu when Frameleaf is served over HTTPS.
2. **Public DNS and reachability** — your Frameleaf domain must resolve through Google's public DNS resolvers (`8.8.8.8` and `8.8.4.4`) and be reachable over HTTPS by the Cast device.
3. **Compatible media codecs** — videos must use containers and codecs supported by the Google Cast receiver; consult [Google's Cast media guide](https://developers.google.com/cast/docs/media) for the exact format matrix.
