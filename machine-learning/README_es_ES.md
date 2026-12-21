# Frameleaf Machine Learning

Servicio de inferencia local de Frameleaf para búsqueda inteligente (CLIP), reconocimiento facial, OCR y tareas de enriquecimiento de imágenes y vídeo.

## Configuración

Este proyecto utiliza [uv](https://docs.astral.sh/uv/getting-started/installation/). Para crear el entorno virtual e instalar las dependencias en CPU:

```sh
uv sync --extra cpu
```

Para aceleración por hardware, sustituye `--extra cpu` por `--extra cuda`, `--extra rocm` o `--extra openvino`.

Administra las dependencias con `uv add <paquete>` y `uv remove <paquete>`, manteniendo sincronizados `pyproject.toml` y `uv.lock` mediante `uv lock`.

## Pruebas de carga

Para medir el rendimiento y la latencia contra una instancia desplegada, utiliza [Locust](https://locust.io/) con `locustfile.py`:

```sh
locust --web-host 127.0.0.1
```

Abre `http://localhost:8089` para configurar usuarios concurrentes, modelos y umbrales. Como cada usuario ejecuta una solicitud a la vez, define el número total de usuarios como `concurrencia_por_endpoint * numero_de_endpoints`.
