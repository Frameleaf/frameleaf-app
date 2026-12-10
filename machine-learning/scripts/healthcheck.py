import os
import sys
from collections.abc import Mapping
from http.client import HTTPException
from ipaddress import ip_address
from urllib.error import URLError
from urllib.request import ProxyHandler, build_opener


def is_ipv6(host: str) -> bool:
    try:
        return ip_address(host).version == 6
    except ValueError:
        return False


def build_ping_url(env: Mapping[str, str] | None = None) -> str:
    # FL-294: FRAMELEAF_* first, then the deprecated IMMICH_* aliases (this script runs on its own, so it
    # reads both itself rather than importing the service)
    source = os.environ if env is None else env
    port = source.get("FRAMELEAF_PORT") or source.get("IMMICH_PORT") or 3003
    host = source.get("FRAMELEAF_HOST") or source.get("IMMICH_HOST") or "0.0.0.0"
    host = "localhost" if host == "0.0.0.0" else host
    host = f"[{host}]" if is_ipv6(host) else host
    return f"http://{host}:{port}/ping"


def main() -> int:
    url = build_ping_url()
    opener = build_opener(ProxyHandler({}))
    try:
        with opener.open(url, timeout=2) as response:
            return 0 if response.status == 200 else 1
    except (OSError, URLError, HTTPException, ValueError):
        return 1


if __name__ == "__main__":
    sys.exit(main())
