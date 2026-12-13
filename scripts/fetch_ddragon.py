"""Download the Riot Data Dragon TFT files this site uses. No API key is needed.

Usage (from the project folder):
    python -I scripts/fetch_ddragon.py data/raw/ddragon            # latest version
    python -I scripts/fetch_ddragon.py data/raw/ddragon 16.24.1    # a fixed version

Writes <out_dir>/<version>/<locale>/<file> and prints the version it fetched.
"""
import json
import pathlib
import sys
import urllib.request

BASE = "https://ddragon.leagueoflegends.com"
FILES = ["tft-champion.json", "tft-trait.json", "tft-item.json", "tft-unlockable.json"]
LOCALES = ["zh_TW", "en_US"]
HEADERS = {"User-Agent": "personal-tft-site/0.1"}


def get(url):
    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=30) as resp:
        return resp.read()


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    out = pathlib.Path(sys.argv[1])
    version = sys.argv[2] if len(sys.argv) > 2 else json.loads(get(f"{BASE}/api/versions.json"))[0]
    for locale in LOCALES:
        folder = out / version / locale
        folder.mkdir(parents=True, exist_ok=True)
        for name in FILES:
            body = get(f"{BASE}/cdn/{version}/data/{locale}/{name}")
            json.loads(body)  # stop on anything that is not JSON
            (folder / name).write_bytes(body)
    print(version)


if __name__ == "__main__":
    main()
