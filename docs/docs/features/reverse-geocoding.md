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

## Places in the API

Apps can ask the server for more about places. Every answer covers your own library and leaves out archived photos, photos in Trash and, until you enter your PIN, everything Locked or hidden.

| Request                        | Answer                                                                                                                                                                                                                       |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/map/outlines`        | Outlines of the parks and attractions in view. Show the credit that comes with them: "Outlines © OpenStreetMap contributors".                                                                                                |
| `GET /api/map/attractions`     | Attractions you have no photos at, best known first: within 60 km of your photos (a wide park by its edge), near one place, or by name.                                                                                      |
| `GET /api/map/highlights`      | Your highest photo, the one farthest from home, and the town you first visited most recently. Home is your place named Home, in any language Frameleaf speaks, or else the area with the most photos; the answer says which. |
| `GET /api/map/towns`           | Every town and community with photos: where it is, how many items it holds, a cover, and the day of its last photo.                                                                                                          |
| `GET /api/map/place`           | One attraction, town, community or named place: visits by date, who was there, the towns and attractions inside it, and the lowest and highest altitude.                                                                     |
| `GET /api/map/then-and-now`    | Pairs of photos taken within 100 metres and at least ten years apart, the most alike first.                                                                                                                                  |
| `GET /api/memories/{id}/stops` | The places a trip in Memories went through, in order, each with its position and a photo.                                                                                                                                    |

Outlines, attractions and landmarks need reverse geocoding to be on. Frameleaf also suggests landmarks for photos without a location, from photos taken around the same time or that look alike. Each photo is checked when it arrives and again when its location changes. Photos already in the library are checked once, during quiet hours when those are on; a large library can take several nights. Photo and map answers also carry `altitude` (metres above sea level) and `imageDirection` (degrees clockwise from north) when the file records them.

Frameleaf reads both, together with camera details such as the lens maker and flash, when a photo arrives. For photos uploaded before version 1.4.14 that have none of these details, it reads the files once more in the background: during quiet hours when those are on, or straight away when they are off. A large library can take several nights. For videos it fills in only what is recorded for the whole video, not what the camera recorded along the way. A photo you moved, or whose location you removed, does not get the altitude and direction of the place in its file.
