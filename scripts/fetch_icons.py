"""Download the Data Dragon icons the site shows into site/img/, so the page loads no outside images.

Usage (from the project folder, after build_set19.py):
    python -I scripts/fetch_icons.py site/data/set19.json site/img [--prune]

Reads imageBase and every unit, trait, item and component icon name from the data file and
downloads each icon from the Data Dragon CDN (needs internet) to
<out_dir>/<tft-champion|tft-trait|tft-item>/<icon>. Every file must be a complete PNG.
<out_dir>/ddragon-version.txt records the Data Dragon version of the icons: while it matches,
icons already there under the exact same file name are kept; when the version changes, every
icon is downloaded again. Files that are no longer used are listed, and deleted with --prune.
The script always finishes the whole list and exits with 1 if any icon could not be fetched.
No API key is needed.
"""
import http.client
import json
import os
import pathlib
import re
import sys
import time
import urllib.error
import urllib.request

HEADERS = {"User-Agent": "personal-tft-notes/0.1"}
SAFE_NAME = re.compile(r"^[A-Za-z0-9_.\-]+\.png$")
PNG_HEAD = b"\x89PNG\r\n\x1a\n"
PNG_TAIL = b"IEND\xaeB`\x82"
FOLDERS = ("tft-champion", "tft-trait", "tft-item")
VERSION_FILE = "ddragon-version.txt"


def is_png(body):
    return body.startswith(PNG_HEAD) and body.endswith(PNG_TAIL)


def wanted(data):
    out = {("tft-champion", u.get("icon")) for u in data["units"]}
    out |= {("tft-trait", t.get("icon")) for t in data["traits"]}
    out |= {("tft-item", c.get("icon")) for c in data["components"]}
    out |= {("tft-item", it.get("icon")) for it in data["items"] if it.get("icon")}
    return out


def get(url, tries=4):
    for attempt in range(tries):
        try:
            req = urllib.request.Request(url, headers=HEADERS)
            with urllib.request.urlopen(req, timeout=30) as resp:
                return resp.read()
        except urllib.error.HTTPError as err:
            retry = err.code in (408, 429) or err.code >= 500
            if not retry or attempt == tries - 1:
                raise
        except (OSError, http.client.HTTPException):
            # 連線中斷（含讀到一半斷掉的 IncompleteRead）都重試
            if attempt == tries - 1:
                raise
        time.sleep(2 ** attempt)


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    prune = "--prune" in sys.argv[1:]
    args = [a for a in sys.argv[1:] if a != "--prune"]
    if len(args) != 2:
        sys.exit(__doc__)
    data = json.loads(pathlib.Path(args[0]).read_text(encoding="utf-8"))
    base = data["imageBase"].rstrip("/")
    if not base.startswith("https://ddragon.leagueoflegends.com/"):
        sys.exit(f"imageBase 不是 Data Dragon 的網址：{base}")
    version = str(data.get("ddragon") or base)
    out = pathlib.Path(args[1])

    want = wanted(data)
    bad = sorted(f"{folder}/{name!r}" for folder, name in want if not isinstance(name, str) or not SAFE_NAME.match(name))
    if bad:
        sys.exit("這些圖示檔名不對，先修資料再跑：" + "、".join(bad))

    marker = out / VERSION_FILE
    same_version = marker.is_file() and marker.read_text(encoding="utf-8").strip() == version
    # 用實際的檔名比對（Windows 不分大小寫，exists() 會把只差大小寫的舊檔當成已經有）
    listing = {f: set(os.listdir(out / f)) if (out / f).is_dir() else set() for f in FOLDERS}

    fetched = kept = size = 0
    failed = []
    offline = 0  # 連續幾個圖示連不上；連不上就早點停，不要每個都重試好幾次
    for folder, name in sorted(want):
        path = out / folder / name
        if same_version and name in listing[folder]:
            body = path.read_bytes()
            if is_png(body):
                kept += 1
                size += len(body)
                continue
        try:
            body = get(f"{base}/{folder}/{name}")
        except urllib.error.HTTPError as err:
            failed.append(f"{folder}/{name}（HTTP {err.code}）")
            continue
        except (OSError, http.client.HTTPException) as err:
            failed.append(f"{folder}/{name}（{type(err).__name__}）")
            offline += 1
            if offline >= 3:
                failed.append("連續 3 個都連不上 Data Dragon，先停下來：確認網路後再跑一次")
                break
            continue
        offline = 0
        if not is_png(body):
            failed.append(f"{folder}/{name}（不是完整的 PNG）")
            continue
        path.parent.mkdir(parents=True, exist_ok=True)
        for other in listing[folder]:
            if other != name and other.lower() == name.lower():
                (path.parent / other).unlink()  # 只差大小寫的舊檔，先刪掉才會換成新的大小寫
        tmp = path.with_name(path.name + ".tmp")
        tmp.write_bytes(body)
        tmp.replace(path)
        fetched += 1
        size += len(body)
        if fetched % 50 == 0:
            print(f"已下載 {fetched} 個…", flush=True)

    orphans = []
    for folder in FOLDERS:
        if (out / folder).is_dir():
            orphans += [out / folder / n for n in sorted(os.listdir(out / folder)) if (folder, n) not in want]
    if orphans and prune:
        for p in orphans:
            p.unlink()
    if not failed:
        out.mkdir(parents=True, exist_ok=True)
        marker.write_text(version + "\n", encoding="utf-8")

    print(f"新抓 {fetched} 個、沿用 {kept} 個，共 {size / 1e6:.1f} MB（Data Dragon {version}）")
    if orphans:
        names = "、".join(f"{p.parent.name}/{p.name}" for p in orphans)
        print(("已刪掉沒在用的檔案：" if prune else "沒在用的檔案（加 --prune 刪掉）：") + names)
    if failed:
        print("抓不到：" + "、".join(failed))
        sys.exit(1)


if __name__ == "__main__":
    main()
