# Hardware-Accelerated Video Transcoding

import ComposeBuilder from '/docs/partials/_compose-builder.mdx';

Offloading video transcoding to a GPU frees CPU capacity during library imports and playback preparation. Hardware encoders generally produce larger output files—and slightly lower visual quality at comparable settings—than software encoding; picking slower presets and modern codecs helps narrow that difference. Support remains experimental across varied driver stacks.

:::info[Existing transcoded files]
Enabling GPU acceleration applies automatically to future transcoding jobs; you do not need to re-transcode videos that were already processed.
:::

## Supported hardware backends

- **NVENC** (NVIDIA GPUs)
- **Quick Sync / QSV** (Intel integrated and Arc GPUs)
- **RKMPP** (Rockchip ARM SoCs)
- **VAAPI** (AMD, Intel, and NVIDIA on Linux)

## Known limitations

- Configuration snippets below assume Docker Compose; other runtimes require equivalent device and driver mappings.
- Supported host platforms are Linux and Windows via WSL2.
- Intel Quick Sync is unavailable under WSL2.
- Raspberry Pi GPUs are not currently supported.
- Two-pass rate control works only with NVENC and is ignored by other backends.
- By default only encoding runs on the GPU while decoding and HDR tone mapping stay on the CPU. For end-to-end GPU acceleration, enable **Read videos with the graphics card too** under **Settings → Editing & playback → Video playback copies**.
- Codec availability depends on GPU generation: H.264 and HEVC are widely supported, whereas NVIDIA and AMD hardware encoders do not support VP9 encoding, and newer silicon typically yields noticeably better quality.

## Host prerequisites

### NVENC (NVIDIA)

- Official NVIDIA host driver installed.
- On native Linux (not required on WSL2), install the [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html).

### Quick Sync (Intel)

- VP9 hardware encoding requires a 9th-generation Intel CPU or newer.
- 11th-generation and older Intel CPUs require Low-Power mode; follow [Jellyfin's Intel low-power setup guide](https://jellyfin.org/docs/general/post-install/transcoding/hardware-acceleration/intel#low-power-encoding).
- Systems with an 11th-generation Intel CPU running Linux kernel 5.15 (such as default Ubuntu 22.04 LTS) must upgrade the kernel per [Jellyfin's Linux kernel notes](https://jellyfin.org/docs/general/post-install/transcoding/hardware-acceleration/intel#known-issues-and-limitations-on-linux).

### RKMPP (Rockchip)

- Requires a supported Rockchip ARM SoC.
- Hardware HDR tone mapping is available only on RK3588; other Rockchip chips fall back to software tone mapping while keeping hardware encoding.
- Tone mapping requires `/usr/lib/aarch64-linux-gnu/libmali.so.1` on the host. Install the matching [`libmali` package](https://github.com/tsukumijima/libmali-rockchip/releases) for your Mali GPU (for example, `libmali-valhall-g610-g13p0-gbm` on RK3588) and uncomment these three lines under `rkmpp` in [`hwaccel.transcoding.yml`](https://github.com/Frameleaf/frameleaf-app/releases/latest/download/hwaccel.transcoding.yml):
  - `/dev/mali0:/dev/mali0`
  - `/etc/OpenCL:/etc/OpenCL:ro`
  - `/usr/lib/aarch64-linux-gnu/libmali.so.1:/usr/lib/aarch64-linux-gnu/libmali.so.1:ro`

## Configuring hardware transcoding

<ComposeBuilder />

### Standard Docker Compose setup

Frameleaf ships `hwaccel.transcoding.yml` alongside each release's Compose bundle to supply GPU device pass-through and runtime flags. Always use the helper file from the same release as your `docker-compose.yml`.

1. Download [`hwaccel.transcoding.yml`](https://github.com/Frameleaf/frameleaf-app/releases/latest/download/hwaccel.transcoding.yml) into the same directory as your `docker-compose.yml`.
2. Under `frameleaf-server` in `docker-compose.yml`, uncomment the `extends` block and replace `cpu` with your target service (`nvenc`, `quicksync`, `rkmpp`, `vaapi`, or `vaapi-wsl` when using VAAPI on WSL2).
3. Recreate the server container (`docker compose up -d frameleaf-server`).
4. Open **Settings → Editing & playback → Video playback copies**, turn on **Use the graphics card to convert videos faster**, and if auto-selection picks the wrong backend, choose it manually under **Advanced: graphics card → Kind of graphics card**, then save. (On Intel Jasper Lake and Elkhart Lake CPUs, also set **Advanced: graphics card → Constant-quality mode** to `CQP`.)
5. Optionally enable **Read videos with the graphics card too** to accelerate decoding as well.

<details>
<summary>Using frameleaf.json configuration</summary>

When managing settings via a [configuration file](/install/config-file.md), set `ffmpeg.accel` (`qsv`, `nvenc`, `vaapi`, `rkmpp`) and optionally `ffmpeg.accelDecode`:

```json
{
  "ffmpeg": {
    "accel": "qsv",
    "accelDecode": true
  }
}
```

</details>

### Inlining into a single Compose file

Platforms that accept only a single Compose file—such as Unraid Compose Manager or Portainer—can inline the service directives from [`hwaccel.transcoding.yml`](https://github.com/Frameleaf/frameleaf-app/releases/latest/download/hwaccel.transcoding.yml) directly into `frameleaf-server`.

For Intel Quick Sync, the helper snippet is:

```yaml
devices:
  - /dev/dri:/dev/dri
```

Place it directly under `frameleaf-server` without an `extends` block:

```yaml
frameleaf-server:
  container_name: frameleaf_server
  image: ghcr.io/frameleaf/frameleaf-server:${FRAMELEAF_VERSION:-latest}
  devices:
    - /dev/dri:/dev/dri
  volumes:
    - ${UPLOAD_LOCATION}:/data
```

After updating the file, redeploy the container and enable GPU acceleration in Settings.

### Unraid container template setup

#### Intel Quick Sync on Unraid

1. In Unraid, open **Docker**, stop the Frameleaf container, and select **Edit**.
2. Click **Add another Path, Port, Variable, Label or Device**.
3. Pick **Device**, give it a label, and set the value to `/dev/dri`.
4. Start the container and enable hardware transcoding in Frameleaf Settings.

#### NVIDIA NVENC on Unraid

1. Edit the Frameleaf container template and add an environment variable with key `NVIDIA_VISIBLE_DEVICES` and value `all`.
2. Switch the template editor from Basic View to **Advanced View** and add `--runtime=nvidia` to **Extra Parameters**.
3. Apply changes to restart the container, then enable NVENC in Frameleaf Settings.

## Practical tips

- Pick a slightly slower encoder preset than you would with CPU encoding to improve compression efficiency and visual quality.
- Prefer vendor-specific backends (`nvenc`, `quicksync`) over generic `vaapi` whenever available.
- Confirm active GPU usage during a transcode job with `nvtop` (NVIDIA) or `intel_gpu_top` (Intel), and verify that server logs show no encoder fallback errors.
