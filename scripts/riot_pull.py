#!/usr/bin/env python3
"""從 Riot API 抓聯盟戰棋的對局資料（個人使用）。

  python -I scripts/riot_pull.py check
  python -I scripts/riot_pull.py ladder                 # 大師以上所有人，每人最近 60 場
  python -I scripts/riot_pull.py me "名稱#TAG"

金鑰：先看環境變數 RIOT_API_KEY，沒有就讀 config/riot_api_key.txt（一行）。
金鑰不要放進 site/ 或網頁程式碼，也不要貼在對話或截圖裡。

抓到的原始資料存在 data/raw/riot/：
  matches/<對局ID>.json                 一場一個檔，已拿掉玩家的 Riot ID 名稱
  ladder/<伺服器>-<日期-時間>.json      每次 ladder 抽了哪些高分玩家、哪些對局（每次一個檔）
  me/<伺服器>.json                      你自己的對局清單
已經存在的對局檔不會重抓，所以中途停掉可以再跑一次，只會補抓還沒有的。
一天期的開發金鑰過期後，抓下來的資料照樣能用。

速率：照回應標頭同步 Riot 端的計數，所以重跑也不會超過上限；
但同一把金鑰不要同時跑兩個指令，會互相搶額度、一直被限速。
"""
import argparse
import collections
import datetime as dt
import http.client
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
KEY_FILE = os.path.join(ROOT, "config", "riot_api_key.txt")
ME_FILE = os.path.join(ROOT, "config", "me.json")
RAW = os.path.join(ROOT, "data", "raw", "riot")
MATCH_DIR = os.path.join(RAW, "matches")
UA = "personal-tft-notes/0.1"
PAGE = 100  # 對局清單一次要幾筆（Riot 沒寫上限；100 是常見的安全值）

# 伺服器（platform）→ 對局資料的區域（regional routing）
PLATFORM_REGION = {
    "tw2": "sea", "sg2": "sea", "vn2": "sea", "th2": "sea", "ph2": "sea", "oc1": "sea",
    "jp1": "asia", "kr": "asia",
    "na1": "americas", "br1": "americas", "la1": "americas", "la2": "americas",
    "euw1": "europe", "eun1": "europe", "tr1": "europe", "ru": "europe", "me1": "europe",
}
# 帳號資料（ACCOUNT-V1）只有 americas / asia / europe 三個入口
ACCOUNT_REGION = {"sea": "asia", "asia": "asia", "americas": "americas", "europe": "europe"}
TIERS = ("challenger", "grandmaster", "master")
TIER_ORDER = {"CHALLENGER": 0, "GRANDMASTER": 1, "MASTER": 2}
# 存檔時拿掉的欄位：玩家名稱用不到，不留
DROP_FIELDS = ("riotIdGameName", "riotIdTagline")


class RetryExhausted(Exception):
    """重試多次還是失敗（網路或 Riot 端的問題），不是金鑰問題。"""


def log(msg):
    print(msg, flush=True)


def load_key():
    key = os.environ.get("RIOT_API_KEY", "").strip()
    if not key:
        if not os.path.exists(KEY_FILE):
            raise SystemExit("找不到金鑰檔：請把金鑰存成 config/riot_api_key.txt（一行，RGAPI- 開頭）。")
        with open(KEY_FILE, "rb") as f:
            raw = f.read()
        # 記事本或 PowerShell 存檔可能帶 BOM，或存成 UTF-16
        if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
            text = raw.decode("utf-16")
        else:
            text = raw.decode("utf-8-sig", errors="replace")
        key = text.strip().lstrip("﻿").strip()
    if not key.startswith("RGAPI-") or any(c.isspace() for c in key):
        raise SystemExit("金鑰格式不對：config/riot_api_key.txt 應該只有一行、以 RGAPI- 開頭。")
    return key


def parse_pairs(raw):
    """'20:1,100:120' -> [(20, 120.0), ...]；格式不對回傳 None。"""
    try:
        return [(int(a), float(b)) for a, b in (part.split(":") for part in raw.split(","))]
    except (ValueError, AttributeError):
        return None


class Limiter:
    """每個入口（例如 tw2、sea）各自的滑動視窗限速。

    一開始用開發／個人金鑰的上限（每秒 20 次、每 2 分鐘 100 次），之後照回應標頭
    X-App-Rate-Limit 調整，並只用到上限的 margin 比例。每次回應也讀
    X-App-Rate-Limit-Count：長視窗（例如 2 分鐘）裡 Riot 端記到的次數比這邊多
    （例如剛重跑過），就補上差額，所以重新啟動也不會一開始就超過。"""

    def __init__(self, windows=((20, 1.0), (100, 120.0)), margin=0.9):
        self.margin = margin
        self.raw = None
        self.stamps = collections.deque()
        self.set_windows(windows)

    def set_windows(self, windows):
        self.windows = [(max(1, int(n * self.margin)), float(sec)) for n, sec in windows]
        self.horizon = max(sec for _, sec in self.windows)

    def _prune(self, now):
        while self.stamps and now - self.stamps[0] > self.horizon:
            self.stamps.popleft()

    def wait(self):
        while True:
            now = time.monotonic()
            self._prune(now)
            delay = 0.0
            for n, sec in self.windows:
                inside = [t for t in self.stamps if now - t < sec]
                if len(inside) >= n:
                    delay = max(delay, inside[-n] + sec - now)
            if delay <= 0:
                self.stamps.append(now)
                return
            time.sleep(min(delay + 0.02, 5.0))

    def observe(self, headers):
        if not headers:
            return
        raw = headers.get("X-App-Rate-Limit")
        if raw and raw != self.raw:
            windows = parse_pairs(raw)
            if windows:
                self.raw = raw
                self.set_windows(windows)
        counts = parse_pairs(headers.get("X-App-Rate-Limit-Count") or "")
        if counts:
            known = {sec for _, sec in self.windows}
            now = time.monotonic()
            self._prune(now)
            for count, sec in counts:
                # 只同步長視窗（例如 120 秒）：短視窗在回應回來時已經過了一部分，
                # 拿回應時間比對會一直多補，白白拖慢速度
                if sec < 10 or sec not in known:
                    continue
                local = sum(1 for t in self.stamps if now - t < sec)
                for _ in range(count - local):
                    self.stamps.append(now)


class Riot:
    def __init__(self, key):
        self._key = key
        self.limiters = {}
        self.calls = 0

    def get(self, host, path, params=None, allow_404=True, attempts=12):
        url = f"https://{host}.api.riotgames.com{path}"
        if params:
            url += "?" + urllib.parse.urlencode(params)
        # 錯誤訊息裡不放 PUUID 和 Riot ID（輸出可能被存成檔案）
        where = host + re.sub(r"(by-puuid/|by-riot-id/)[^?]*", r"\1…", path)
        lim = self.limiters.setdefault(host, Limiter())
        last = ""
        for attempt in range(attempts):
            lim.wait()
            req = urllib.request.Request(url, headers={
                "X-Riot-Token": self._key, "User-Agent": UA, "Accept": "application/json"})
            try:
                with urllib.request.urlopen(req, timeout=30) as r:
                    self.calls += 1
                    lim.observe(r.headers)
                    return json.loads(r.read().decode("utf-8"))
            except urllib.error.HTTPError as e:
                self.calls += 1
                lim.observe(e.headers)
                if e.code == 404 and allow_404:
                    return None
                if e.code == 429:
                    try:
                        wait = float(e.headers.get("Retry-After") or 10)
                    except ValueError:
                        wait = 10.0
                    kind = e.headers.get("X-Rate-Limit-Type", "service")
                    log(f"  被限速（{kind}），等 {wait:.0f} 秒")
                    time.sleep(wait + 0.5)
                    last = f"HTTP 429（{kind}）"
                    continue
                if e.code in (401, 403):
                    raise SystemExit(
                        f"HTTP {e.code}（{where}）：金鑰錯誤或已過期，或網址不對。一天期的開發金鑰每 24 小時失效，"
                        "請到開發者網站重新產生，或改用個人金鑰。")
                if not 500 <= e.code < 600:
                    raise SystemExit(f"HTTP {e.code}（{where}）")
                last = f"HTTP {e.code}"
            except (OSError, http.client.IncompleteRead, http.client.BadStatusLine, ValueError) as e:
                # 連線中斷、逾時、TLS 錯誤、回應不完整或不是 JSON：等一下再試
                last = f"{type(e).__name__}: {e}"
                log(f"  連線問題（{last}），重試")
            # 伺服器錯誤或連線問題：等一下再試（最後一次失敗後不用再等）
            if attempt < attempts - 1:
                time.sleep(min(60, 2 ** attempt))
        raise RetryExhausted(f"重試 {attempts} 次仍失敗：{where}（{last}）")


def write_json(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp, path)


def strip_names(match):
    for p in (match.get("info") or {}).get("participants") or []:
        for k in DROP_FIELDS:
            p.pop(k, None)
    return match


def match_path(match_id):
    return os.path.join(MATCH_DIR, f"{match_id}.json")


def since_epoch(text):
    # 用台灣時間的午夜
    d = dt.datetime.fromisoformat(text).replace(tzinfo=dt.timezone(dt.timedelta(hours=8)))
    return int(d.timestamp())


def fetch_matches(api, region, ids, label):
    todo = [m for m in ids if not os.path.exists(match_path(m))]
    log(f"{label}：共 {len(ids)} 場，已有 {len(ids) - len(todo)} 場，要抓 {len(todo)} 場")
    t0 = time.monotonic()
    got = missing = 0
    failed = []
    for i, mid in enumerate(todo, 1):
        try:
            m = api.get(region, f"/tft/match/v1/matches/{mid}")
        except RetryExhausted as e:
            # 這一場先跳過、不存檔，下次重跑會再試
            failed.append(mid)
            log(f"  跳過 {mid}：{e}")
            continue
        if m is None:
            missing += 1
        else:
            write_json(match_path(mid), strip_names(m))
            got += 1
        if i % 25 == 0 or i == len(todo):
            el = time.monotonic() - t0
            eta = el / i * (len(todo) - i)
            log(f"  {i}/{len(todo)}（{el / 60:.1f} 分鐘，約剩 {eta / 60:.0f} 分鐘）")
    if failed:
        log(f"有 {len(failed)} 場沒抓到，再跑一次會補抓：{'、'.join(failed[:10])}{' …' if len(failed) > 10 else ''}")
    return got, missing


def match_ids(api, region, puuid, since, limit=None):
    """依時間由新到舊列出對局 ID；limit=None 代表全部。"""
    ids, start = [], 0
    while limit is None or len(ids) < limit:
        count = PAGE if limit is None else min(PAGE, limit - len(ids))
        batch = api.get(region, f"/tft/match/v1/matches/by-puuid/{puuid}/ids",
                        {"start": start, "count": count, "startTime": since}) or []
        if not batch:
            break
        ids += batch
        start += len(batch)
    # 翻頁期間有新對局時，同一場可能出現兩次
    return list(dict.fromkeys(ids))


def cmd_check(api, a):
    st = api.get(a.platform, "/tft/status/v1/platform-data", allow_404=False)
    log(f"金鑰可用：{a.platform} 狀態 {st.get('name', '?')}，"
        f"維護 {len(st.get('maintenances') or [])} 項、事件 {len(st.get('incidents') or [])} 項")
    log(f"速率上限（{a.platform}）：{api.limiters[a.platform].raw or '?'}")
    ch = api.get(a.platform, "/tft/league/v1/challenger", {"queue": "RANKED_TFT"}, allow_404=False)
    log(f"菁英階級人數：{len(ch.get('entries') or [])}")


def cmd_ladder(api, a):
    region = PLATFORM_REGION[a.platform]
    tiers = [t.strip().lower() for t in a.tiers.split(",") if t.strip()]
    bad = [t for t in tiers if t not in TIERS]
    if bad or not tiers:
        raise SystemExit(f"--tiers 只能是 {','.join(TIERS)}（用逗號分隔），收到：{a.tiers}")
    since = since_epoch(a.since)
    players = []
    for tier in tiers:
        data = api.get(a.platform, f"/tft/league/v1/{tier}", {"queue": "RANKED_TFT"}) or {}
        name = data.get("tier", tier.upper())
        for e in data.get("entries") or []:
            if e.get("puuid"):
                players.append({"puuid": e["puuid"], "tier": name, "lp": e.get("leaguePoints", 0)})
        log(f"{name}：{len(data.get('entries') or [])} 人")
    players.sort(key=lambda p: (TIER_ORDER.get(p["tier"], 9), -p["lp"]))
    picked = players[: a.players] if a.players > 0 else players
    log(f"抽 {len(picked)} 人，每人最近 {a.per_player} 場（{a.since} 之後）")

    ids, seen = [], set()
    for i, p in enumerate(picked, 1):
        try:
            got = match_ids(api, region, p["puuid"], since, a.per_player)
        except RetryExhausted as e:
            log(f"  跳過一位玩家的對局清單：{e}")
            got = []
        p["matches"] = len(got)
        for m in got:
            if m not in seen:
                seen.add(m)
                ids.append(m)
        if i % 25 == 0 or i == len(picked):
            log(f"  對局清單 {i}/{len(picked)}，目前 {len(ids)} 場不重複")
    if a.max_matches:
        ids = ids[: a.max_matches]
    stamp = dt.datetime.now().strftime("%Y-%m-%d-%H%M%S")
    write_json(os.path.join(RAW, "ladder", f"{a.platform}-{stamp}.json"), {
        "platform": a.platform, "region": region, "since": a.since, "date": stamp[:10],
        "tiers": ",".join(tiers), "players": picked, "matchIds": ids})
    got, missing = fetch_matches(api, region, ids, "高分局對局")
    log(f"完成：新抓 {got} 場，找不到 {missing} 場，總共呼叫 {api.calls} 次")


def cmd_me(api, a):
    region = PLATFORM_REGION[a.platform]
    name, sep, tag = a.riot_id.rpartition("#")
    if not sep or not name.strip() or not tag.strip():
        raise SystemExit("Riot ID 要寫成「名稱#標籤」")
    acc = api.get(ACCOUNT_REGION[region],
                  "/riot/account/v1/accounts/by-riot-id/"
                  f"{urllib.parse.quote(name.strip(), safe='')}/{urllib.parse.quote(tag.strip(), safe='')}")
    if not acc:
        raise SystemExit("找不到這個 Riot ID")
    write_json(ME_FILE, {"puuid": acc["puuid"], "platform": a.platform})
    ids = match_ids(api, region, acc["puuid"], since_epoch(a.since))
    write_json(os.path.join(RAW, "me", f"{a.platform}.json"), {
        "platform": a.platform, "since": a.since, "date": dt.date.today().isoformat(), "matchIds": ids})
    got, missing = fetch_matches(api, region, ids, "你的對局")
    log(f"完成：新抓 {got} 場，找不到 {missing} 場，總共呼叫 {api.calls} 次")


def main():
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--platform", default="tw2", choices=sorted(PLATFORM_REGION))
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("check", help="確認金鑰可用")
    p = sub.add_parser("ladder", help="抓高分玩家的近期對局")
    p.add_argument("--tiers", default="challenger,grandmaster,master")
    p.add_argument("--players", type=int, default=0, help="抽前幾名（0 = 全部）")
    p.add_argument("--per-player", type=int, default=60, help="每人最近幾場")
    p.add_argument("--since", default="2026-12-01", help="只抓這天之後的對局（台灣時間）")
    p.add_argument("--max-matches", type=int, default=0, help="最多抓幾場（0 = 不限）")
    p = sub.add_parser("me", help="抓自己的對局")
    p.add_argument("riot_id", help="名稱#標籤")
    p.add_argument("--since", default="2026-12-01")
    a = ap.parse_args()
    api = Riot(load_key())
    {"check": cmd_check, "ladder": cmd_ladder, "me": cmd_me}[a.cmd](api, a)


if __name__ == "__main__":
    main()
