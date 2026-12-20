# Uploading Files with Python

The snippet below uploads a single photo or video to a Frameleaf server through the `POST /api/assets` endpoint using Python and `requests`:

```python
#!/usr/bin/env python3

from datetime import datetime, timezone
from pathlib import Path
import requests

API_KEY = "YOUR_API_KEY"                  # Create under Settings -> Access & security -> API keys
BASE_URL = "http://127.0.0.1:2283/api"    # Replace with your Frameleaf server API URL


def upload_asset(file_path: str) -> None:
    target = Path(file_path)
    mtime = datetime.fromtimestamp(target.stat().st_mtime, tz=timezone.utc).isoformat()

    headers = {
        "Accept": "application/json",
        "x-api-key": API_KEY,
    }

    payload = {
        "fileCreatedAt": mtime,
        "fileModifiedAt": mtime,
        "isFavorite": "false",
    }

    with target.open("rb") as handle:
        response = requests.post(
            f"{BASE_URL}/assets",
            headers=headers,
            data=payload,
            files={"assetData": handle},
            timeout=60,
        )
        response.raise_for_status()
        print(response.json())
        # Example output: {'id': 'ef96f635-61c7-4639-9e60-61a11c4bbfba', 'status': 'created'}


if __name__ == "__main__":
    upload_asset("./test.jpg")
```
