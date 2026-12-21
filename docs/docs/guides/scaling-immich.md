# Scaling Frameleaf Horizontally

Frameleaf's backend supports running multiple server instances in parallel whenever every replica connects to the same canonical PostgreSQL 19 database and mounts the exact same media storage paths.

Horizontal scaling is helpful when offloading heavy thumbnail generation or video transcoding onto a faster secondary machine, or when running replicas across a cluster.

:::info[Single-host deployments]
Running multiple `frameleaf-server` containers on a single host rarely improves throughput. A single container already runs concurrent background workers whose concurrency you can tune directly in the admin panel.
:::

Because network storage, tunneling, and orchestration topologies differ widely—from incrementing replica counts in a cluster to mounting shared NFS shares across machines—choose the shared-storage and networking setup that fits your infrastructure.

## Separating API and background workers

Each server container launches both API handlers and background job workers by default. When adding extra nodes strictly to accelerate background queues (such as transcoding or metadata extraction), you can disable the API worker on those extra containers. Refer to [Jobs and Workers](../administration/jobs-workers.md) for worker configuration details.

## Scaling down and multi-node coordination

Durable library state lives strictly in PostgreSQL and shared media storage, allowing extra worker nodes to join or leave safely:

- Graceful shutdown releases active worker leases so pending safe jobs wait for another available node while API nodes keep serving the web and mobile clients.
- Abruptly interrupted unsafe jobs may require operator review before retrying.
- Real-time Socket.IO events broadcast across nodes through PostgreSQL `LISTEN`/`NOTIFY`. Persistent worker registration and bounded pools keep peer discovery predictable; do not place a transaction-pooling proxy in front of the listener connection.
- Expiring upload lease tokens ensure a stale worker can never release another node's active lease. Every node must share the exact same database and media mounts.
