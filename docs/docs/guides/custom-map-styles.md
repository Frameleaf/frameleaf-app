---
title: Custom Map Styles
---

# Configuring Custom Map Styles

Frameleaf lets you override the default map appearance or point the map view at your own tile provider using a MapLibre-compatible `style.json` document. Use Frameleaf's default [light style](https://tiles.frameleaf.cloud/v1/style/light.json) and [dark style](https://tiles.frameleaf.cloud/v1/style/dark.json) as starting templates.

## Applying custom style URLs

1. Open **Settings → Server & updates → Maps & places** and switch **Map look** to **Custom**.
2. Expand **Advanced** and paste your JSON style URLs into **Light map style address** and/or **Dark map style address** so Frameleaf uses matching styles in light and dark themes.
3. Select **Save changes** and refresh the map view.

## Creating a custom style with MapTiler

If you prefer a visual editor over editing JSON by hand, MapTiler can host and publish a custom vector style:

1. Register for a free account at [cloud.maptiler.com](https://cloud.maptiler.com).
2. Click **New Map**, pick a starter theme, and choose **Customize** (or open any **Standard Map** and customize it directly).
3. Adjust palette colors and toggle optional layers (such as administrative boundaries, terrain, or waterways) in the style editor.
4. Click **Save** in the upper-right corner and give your style a distinct name.
5. Click **Publish** to make the style reachable over HTTPS, reviewing MapTiler's side-by-side preview before confirming.

![MapTiler publication dialog](img/map-styles-publish.webp)

6. Accept MapTiler's confirmation prompt (no other apps depend on the new style yet).
7. Click your map's title in the top-left corner to open its **details** page, then copy the JSON URL under **Use vector style** (which includes your MapTiler API key) and paste it into Frameleaf's map settings.
