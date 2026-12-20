# Offloading Machine Learning to a Remote Host

import ComposeBuilder from '/docs/partials/_compose-builder.mdx';

When your main Frameleaf host has limited RAM or CPU—such as a Raspberry Pi (see the [low-memory FAQ](/FAQ.mdx#why-is-frameleaf-slow-on-low-memory-systems-like-the-raspberry-pi))—you can run `frameleaf-machine-learning` on a faster desktop or workstation. Frameleaf sends resized image previews over the network to the remote container; the container does not store user media or retain account identities.

:::info[Which jobs use remote ML]
Visual search and face detection offload to remote ML containers. Facial recognition clustering runs inside the server against embeddings already stored in PostgreSQL and does not call the ML container.
:::

:::danger[Network privacy and authentication]
`frameleaf-machine-learning` is an internal inference worker with no built-in authentication, and image previews transit in plaintext over plain `http://`. Only expose it over a private VLAN, VPN, or a TLS reverse proxy restricted strictly to your Frameleaf server's IP.
:::

## Deploying the remote ML container

1. Install Docker and Docker Compose on the remote machine.
2. Save the Compose file below on the remote machine. If you want GPU inference on the remote host, also download [`hwaccel.ml.yml`](https://github.com/Frameleaf/frameleaf-app/releases/latest/download/hwaccel.ml.yml) and follow [Hardware-Accelerated Machine Learning](/features/ml-hardware-acceleration).

```yaml title="docker-compose.yml"
name: frameleaf_remote_ml

services:
  frameleaf-machine-learning:
    container_name: frameleaf_machine_learning
    # Append -cuda, -rocm, or -openvino for GPU inference (e.g., ${FRAMELEAF_VERSION:-latest}-cuda)
    image: ghcr.io/frameleaf/frameleaf-machine-learning:${FRAMELEAF_VERSION:-latest}
    # extends:
    #   file: hwaccel.ml.yml
    #   service: cuda # Choose cuda, rocm, openvino, or openvino-wsl
    volumes:
      - model-cache:/cache
    environment:
      # Studio render workers can only enroll on the main server host.
      FRAMELEAF_STUDIO_WORKER: 'false'
    restart: always
    # Restrict port 3003 via firewall/ACL, VPN, or an authenticated TLS reverse proxy so only
    # your Frameleaf server can reach this container. Binding to a LAN IP alone still exposes
    # unauthenticated HTTP to every host on that subnet.
    ports:
      - '3003:3003'

volumes:
  model-cache:
```

3. Start the remote container with `docker compose up -d`.

:::note[Web Studio render worker]
Studio's render worker enrolls through the shared `studio-worker` volume on the server host and cannot run on a remote ML machine (leaving `FRAMELEAF_STUDIO_WORKER` enabled remotely logs `Cannot enrol: no studio-worker volume is mounted` and exits the worker). Keep a local `frameleaf-machine-learning` container if you use web Studio; removing it causes Studio to report that rendering is unavailable. See [Studio render worker](/install/environment-variables#studio-render-worker).
:::

:::info[Keep versions aligned]
Update the remote ML container alongside every Frameleaf server upgrade to prevent protocol or schema mismatches.
:::

4. In Frameleaf, open **Settings → Search & intelligence** and expand **Advanced: the helper program’s address**.
5. Choose **Add address**, enter the remote worker URL (for example `http://192.168.1.50:3003`), and click **Save changes**.

## Forcing remote processing {#forcing-remote-processing}

Keeping the local address (`http://frameleaf-machine-learning:3003`) alongside your remote URL lets Frameleaf fall back smoothly. Each workload first tries its assigned route under **Library analysis routes** (see [Workers and endpoints](/administration/workers-and-endpoints)) and steps down to the next enabled, eligible destination if the primary worker is unreachable. Jobs wait only when no eligible destination is available—a job dispatched while all targets are down queues for the first target in order and waits for it even if another comes up sooner. Once dispatched to a chosen worker, a request is not automatically retried against a different URL.

To force all inference strictly onto the remote machine, replace the default URL with only the remote URL and remove `frameleaf-machine-learning` from your main server's `docker-compose.yml`.

<ComposeBuilder query="machineLearning.external=true" />

When the remote host is your sole ML worker and goes offline, newly started visual-search and face-detection jobs pause until it returns, whereas in-flight jobs fail immediately (blocking downstream duplicate detection and facial recognition for those assets). Once the remote worker is back online, open **Settings → Computers & background work → Background work** and run **Catch up** on **Visual search** and **Face detection** to process only the assets still missing results.

## Load balancing and sharing one worker

Frameleaf routes each workload to a single configured URL rather than load-balancing across multiple entries. To distribute inference across multiple GPUs or heterogeneous hosts (for example, pairing a CUDA machine with an OpenVINO machine), place an external reverse proxy / load balancer in front of your ML containers and register that single load-balancer URL in Frameleaf.

:::tip[Sharing across Frameleaf instances]
One `frameleaf-machine-learning` deployment can serve multiple Frameleaf servers even if they select different models, though loading distinct models simultaneously increases peak RAM/VRAM usage.
:::
