# Frameleaf Machine Learning

Service d'inférence locale de Frameleaf pour la recherche intelligente (CLIP), la reconnaissance faciale, l'OCR et l'enrichissement d'images et de vidéos.

## Installation

Ce projet utilise [uv](https://docs.astral.sh/uv/getting-started/installation/). Pour installer les dépendances CPU dans un environnement virtuel isolé :

```sh
uv sync --extra cpu
```

Pour activer l'accélération matérielle, remplacez `--extra cpu` par `--extra cuda`, `--extra rocm` ou `--extra openvino`.

Ajoutez ou supprimez des dépendances avec `uv add <paquet>` et `uv remove <paquet>`, puis synchronisez `pyproject.toml` et `uv.lock` avec `uv lock`.

## Tests de charge

Pour mesurer le débit et la latence d'une instance déployée, lancez [Locust](https://locust.io/) avec `locustfile.py` :

```sh
locust --web-host 127.0.0.1
```

Ouvrez `http://localhost:8089` pour ajuster le nombre d'utilisateurs, les modèles et les seuils. Chaque utilisateur exécutant une requête à la fois, réglez le nombre total d'utilisateurs sur `concurrence_par_endpoint * nombre_d_endpoints`.
