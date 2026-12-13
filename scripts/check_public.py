"""Check what goes public. This repository and its GitHub Pages site are public.

    python -I scripts/check_public.py              # before a commit: the staged files (the pre-commit hook runs this)
    python -I scripts/check_public.py --site site  # a site folder as published (the GitHub Pages workflow runs this)

Fails (exit 1) when:
- site/ would hold anything but index.html, app.js, sim.js, style.css, data/locked.json,
  img/ddragon-version.txt and img/tft-champion|tft-trait|tft-item/<name>.png
  (so no unencrypted data, logs, editor files or symlinks get published);
- data/locked.json is not a well-formed encrypted bundle, or its data decodes to plain JSON;
- a staged file is under config/ or data/raw/, is a log, contains the site password or the
  Riot API key from config/ (the secrets themselves are never printed), contains a PUUID or Riot ID
  request path, or is a copy of the unencrypted site data (set19 or ladder stats) under any name;
- an icon under img/ is not really a PNG.
"""
import base64
import json
import os
import pathlib
import re
import subprocess
import sys

SITE_FILE = re.compile(
    r"^(index\.html|app\.js|sim\.js|style\.css|data/locked\.json|img/ddragon-version\.txt"
    r"|img/tft-(champion|trait|item)/[A-Za-z0-9_.\-]+\.png)$"
)
NEVER = re.compile(r"^(config/|data/raw/)|\.log$|(^|/)\.env$")
ID_PATH = re.compile(rb"by-(puuid|riot-id)/[A-Za-z0-9_%\-]{3,}")
PNG_HEAD = b"\x89PNG\r\n\x1a\n"
KEY_PATTERN = re.compile(rb"RGAPI-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")


def bundle_problems(text):
    try:
        b = json.loads(text)
    except ValueError:
        return ["data/locked.json 不是 JSON"]
    if not isinstance(b, dict):
        return ["data/locked.json 格式不對"]
    problems = []
    if set(b) != {"format", "v", "kdf", "cipher", "check", "data"}:
        problems.append(f"data/locked.json 的欄位不對：{sorted(b)}")
    kdf, cipher = b.get("kdf") or {}, b.get("cipher") or {}
    if b.get("format") != "tft-locked" or b.get("v") != 1:
        problems.append("data/locked.json 的 format／v 不對")
    if kdf.get("name") != "PBKDF2" or kdf.get("hash") != "SHA-256" or not isinstance(kdf.get("iterations"), int) or kdf["iterations"] < 100000:
        problems.append("data/locked.json 的金鑰導出設定不對")
    if cipher.get("name") != "AES-GCM":
        problems.append("data/locked.json 不是 AES-GCM")
    try:
        raw = base64.b64decode(b.get("data") or "", validate=True)
    except ValueError:
        return problems + ["data/locked.json 的 data 不是 base64"]
    if len(raw) <= 16:
        problems.append("data/locked.json 的 data 太短")
    try:
        json.loads(raw.decode("utf-8"))
        problems.append("data/locked.json 的 data 沒有加密（解開就是 JSON）")
    except (UnicodeDecodeError, ValueError):
        pass  # 加密過的內容不會是 JSON
    return problems


def site_data_copy(body):
    """True if a JSON file looks like the unencrypted site data (set19.json or ladder stats)."""
    try:
        d = json.loads(body.decode("utf-8-sig"))
    except (UnicodeDecodeError, ValueError):
        return False
    if not isinstance(d, dict):
        return False
    return {"units", "items", "imageBase"} <= d.keys() or {"matches", "items", "k"} <= d.keys() or {"set19", "ladder"} <= d.keys()


def check_site_tree(site):
    problems = []
    for root, dirs, files in os.walk(site):
        for name in dirs + files:
            full = pathlib.Path(root, name)
            rel = full.relative_to(site).as_posix()
            if full.is_symlink():
                problems.append(f"{rel}：不能是符號連結")
            elif full.is_file() and not SITE_FILE.match(rel):
                problems.append(f"{rel}：不在可以公開的檔案清單裡")
            elif rel.endswith(".png") and not full.read_bytes().startswith(PNG_HEAD):
                problems.append(f"{rel}：不是 PNG")
    locked = pathlib.Path(site, "data", "locked.json")
    if not locked.is_file():
        problems.append("缺少 data/locked.json")
    else:
        problems += bundle_problems(locked.read_text(encoding="utf-8"))
    return problems


def git(*args):
    return subprocess.run(["git", *args], capture_output=True, check=True).stdout


def decode_text(raw):
    """UTF-8 (BOM allowed) or UTF-16 with a BOM, like scripts/lock_site.mjs reads the password file."""
    if raw[:2] in (b"\xff\xfe", b"\xfe\xff"):
        return raw.decode("utf-16")
    return raw.decode("utf-8-sig")


def secrets():
    out, problems = [], []
    for name in ("config/site_password.txt", "config/riot_api_key.txt"):
        try:
            raw = pathlib.Path(name).read_bytes()
        except OSError:
            continue
        try:
            value = decode_text(raw).strip().encode("utf-8")
        except UnicodeDecodeError:
            problems.append(f"{name}：編碼讀不懂（要存成 UTF-8），沒辦法檢查它有沒有被放進要公開的檔案")
            continue
        if value:
            out.append((name, value))
    return out, problems


def check_staged():
    staged = [p for p in git("diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z").decode("utf-8").split("\0") if p]
    known, problems = secrets()
    for path in staged:
        if NEVER.search(path):
            problems.append(f"{path}：這種檔案不能推上去")
            continue
        if path.startswith("site/") and not SITE_FILE.match(path[len("site/"):]):
            problems.append(f"{path}：不在網站可以公開的檔案清單裡")
            continue
        body = git("show", f":{path}")
        for name, value in known:
            if value in body:
                problems.append(f"{path}：含有 {name} 裡的內容")
        if KEY_PATTERN.search(body):
            problems.append(f"{path}：看起來含有 Riot API 金鑰")
        if path != "site/data/locked.json" and ID_PATH.search(body):
            problems.append(f"{path}：含有玩家的 PUUID 或 Riot ID（API 網址）")
        if path.endswith(".json") and site_data_copy(body):
            problems.append(f"{path}：看起來是沒加密的網站資料（set19 或實戰統計）")
        if path.startswith("site/img/") and path.endswith(".png") and not body.startswith(PNG_HEAD):
            problems.append(f"{path}：不是 PNG")
        if path == "site/data/locked.json":
            problems += bundle_problems(body.decode("utf-8"))
    return problems


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    if sys.argv[1:2] == ["--site"] and len(sys.argv) == 3:
        problems = check_site_tree(pathlib.Path(sys.argv[2]))
    elif len(sys.argv) == 1:
        problems = check_staged()
    else:
        sys.exit(__doc__)
    if problems:
        print("不能公開：\n" + "\n".join(f"- {p}" for p in problems))
        sys.exit(1)
    print("可以公開的內容檢查通過。")


if __name__ == "__main__":
    main()
