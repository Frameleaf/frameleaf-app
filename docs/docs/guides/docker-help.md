# Common Docker Commands

Quick reference for inspecting containers, opening interactive shells, and reading service logs in a Docker deployment of Frameleaf.

## Listing containers

```bash
# Show active containers
docker ps

# Show all containers, including stopped ones
docker ps -a
```

## Opening a shell inside a container

```bash
# Generic syntax
docker exec -it <container-id-or-name> <command>

# Frameleaf service containers
docker exec -it frameleaf_server bash
docker exec -it frameleaf_machine_learning bash
```

## Reading container logs

```bash
# Print logs for any container
docker logs <container-id-or-name>

# Frameleaf service logs
docker logs frameleaf_server
docker logs frameleaf_machine_learning
```

:::tip[Streaming live logs]
Pass `--follow` (for example, `docker logs --follow frameleaf_server`) to watch log output in real time while troubleshooting.
:::
