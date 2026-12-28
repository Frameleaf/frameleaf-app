---
title: Reverse Geocoding
---

# Local Reverse Geocoding

Frameleaf resolves GPS coordinates to human-readable place names entirely on your own server via local [reverse geocoding](https://en.wikipedia.org/wiki/Reverse_geocoding) backed by [GeoNames](https://www.geonames.org/) data. The geographical dataset loads into PostgreSQL during minor-version upgrades so coordinate lookups never leave your network.

## Automatic location extraction

Whenever metadata extraction processes a photo or video containing latitude and longitude coordinates, Frameleaf resolves and stores its City, State/region, and Country locally.

### Communities inside a city

Where GeoNames knows the communities of a city, such as Bowness and Inglewood in Calgary, Frameleaf also stores the nearest one within 2 km. The community is kept beside the city and never replaces it. In Australia, a suburb is the city of its photos, so those photos have no separate community.

Photos you already have get theirs in the background after an upgrade. A photo whose city you typed yourself has a community only when that city is the one Frameleaf would have found there.

## Manual place-name overrides

From the viewer's info panel, an asset's owner can choose **Edit location** to enter a custom City, State or region, and Country alongside its coordinates. Manually entered place names are preserved across future metadata re-extractions; clearing a text field erases that override.

Dragging the map pin without editing the text fields returns naming responsibility to automatic reverse geocoding for the new coordinates. Coordinates can be repositioned on the map, though existing GPS coordinates cannot be stripped outright from that panel.

## Where resolved locations appear

Resolved and custom place names display in the asset details card, power geographic queries in [Search](/features/searching.md), and populate the **Places** filter so you can slice your library by city, state, or country.
