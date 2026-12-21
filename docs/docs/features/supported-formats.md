---
title: Supported Media Formats
---

# Supported Image and Video Formats

Frameleaf natively ingests a broad catalog of still-image, RAW, and video containers. The tables below summarize the most common formats; consult [`server/src/utils/mime-types.ts`](https://github.com/Frameleaf/frameleaf-app/blob/main/server/src/utils/mime-types.ts) for the exhaustive MIME-type registry.

## Still image formats

| Format      | File extensions                                             | Status    | Remarks                           |
| ----------- | ----------------------------------------------------------- | --------- | --------------------------------- |
| `APNG`      | `.apng`                                                     | Supported | Animated PNG                      |
| `AVIF`      | `.avif`, `.avifs`                                           | Supported | AV1 still image container         |
| `BMP`       | `.bmp`                                                      | Supported | Windows bitmap                    |
| `GIF`       | `.gif`                                                      | Supported | Static and animated GIF           |
| `HEIC`      | `.heic`, `.heics`                                           | Supported | High Efficiency Image Coding      |
| `HEIF`      | `.heif`                                                     | Supported | High Efficiency Image Format      |
| `JPEG 2000` | `.jp2`                                                      | Supported | Wavelet-compressed JPEG           |
| `JPEG`      | `.jpeg`, `.jpg`, `.jpe`, `.jfif`, `.pjpeg`, `.pjp`, `.insp` | Supported | Standard & Insta360 JPEG variants |
| `JPEG XL`   | `.jxl`                                                      | Supported | Next-generation JPEG format       |
| `MPO`       | `.mpo`                                                      | Supported | Multi-Picture Object              |
| `Netpbm`    | `.pbm`, `.pgm`, `.ppm`, `.pnm`, `.pfm`                      | Supported | Portable bitmap/pixmap formats    |
| `PNG`       | `.png`                                                      | Supported | Lossless raster image             |
| `PSD`       | `.psd`                                                      | Supported | Adobe Photoshop document          |
| `Radiance`  | `.hdr`                                                      | Supported | Radiance HDR image                |
| `RAW`       | `.raw`, `.mef`, `.mos` (and major camera RAW formats)       | Supported | Decoded via bundled LibRaw        |
| `RW2`       | `.rw2`                                                      | Supported | Panasonic Lumix RAW               |
| `SVG`       | `.svg`                                                      | Supported | Scalable Vector Graphics          |
| `TIFF`      | `.tif`, `.tiff`                                             | Supported | Tagged Image File Format          |
| `WEBP`      | `.webp`                                                     | Supported | Lossy and lossless WebP           |

## Video containers

| Container   | File extensions                         | Status    | Remarks                            |
| ----------- | --------------------------------------- | --------- | ---------------------------------- |
| `3GPP`      | `.3gp`, `.3gpp`, `.3g2`                 | Supported | Mobile video containers            |
| `ASF`       | `.asf`                                  | Supported | Advanced Systems Format            |
| `AVI`       | `.avi`, `.divx`                         | Supported | Audio Video Interleave             |
| `DV`        | `.dv`                                   | Supported | Digital Video tape streams         |
| `FLV`       | `.flv`                                  | Supported | Flash Video                        |
| `M4V`       | `.m4v`                                  | Supported | MPEG-4 video                       |
| `MATROSKA`  | `.mkv`, `.mk3d`                         | Supported | Matroska multimedia container      |
| `MP2T`      | `.mts`, `.m2ts`, `.m2t`, `.ts`, `.tod`  | Supported | MPEG-2 Transport Stream (AVCHD)    |
| `MP4`       | `.mp4`, `.insv`, `.f4v`                 | Supported | MPEG-4 and Insta360 video          |
| `MPEG`      | `.mpg`, `.mpe`, `.mpeg`, `.mod`, `.vro` | Supported | Camcorder and DVD recorder formats |
| `MXF`       | `.mxf`                                  | Supported | Material Exchange Format           |
| `OGG`       | `.ogv`                                  | Supported | Ogg Video                          |
| `QUICKTIME` | `.mov`, `.qt`                           | Supported | Apple QuickTime                    |
| `REALMEDIA` | `.rm`, `.rmvb`                          | Supported | RealMedia video                    |
| `WEBM`      | `.webm`                                 | Supported | WebM container                     |
| `WMV`       | `.wmv`                                  | Supported | Windows Media Video                |

## Unsupported cinema and VFX formats

The following formats rely on proprietary or specialized decoders not bundled with Frameleaf and cannot currently be uploaded or imported:

| Format                   | File extension |
| ------------------------ | -------------- |
| `Blackmagic RAW`         | `.braw`        |
| `Canon Cinema RAW Light` | `.crm`         |
| `OpenEXR`                | `.exr`         |
| `RED RAW`                | `.r3d`         |
