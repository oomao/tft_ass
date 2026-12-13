#!/usr/bin/env python3
"""把抓下來的高分局對局整理成網頁用的「實戰」統計（不連網）。

  python -I scripts/riot_stats.py
  python -I scripts/riot_stats.py --since 2026-12-08   # 只算這天之後的對局

讀 data/raw/riot/ladder/<伺服器>-*.json 列出的對局（不含你自己的對局），
只算積分賽（queue 1100）、第 19 季、正常結束、8 人的場次，每場 8 個結算盤面都算。

每件成裝、每隻英雄：結算時「這隻英雄身上有這件裝」的盤面數 n、平均名次、前四率、
吃雞率，以及 3 星時的盤面數和平均名次。

比較基準是「同費用、也拿這件裝的英雄」的平均名次。直接比名次不公平：5 費、7 費
英雄要打到後期才上得了場，拿什麼裝名次都好看（倖存者偏差）。同費平均裡每隻英雄
最多算 CAP 盤，免得最常見的那隻主導、變成跟自己比。每一組先往同費平均拉近 k 盤
（盤數越少拉得越多），再算比同費平均好或差多少（d，負的較好）。某隻英雄占了同費
平均的大半時沒有可比的對象，d 寫 null。
k 依資料估計：各組真實差距的變異數越小，k 越大；資料太少估不出來時用上限 100。

竊賊手套每回合給的 2 件隨機裝備不算（它們不是玩家選的）。
Riot 的對局資料沒有版本號（game_version 只寫 TFT Unreal Version ?.?.?.?），
所以小改版會混在一起；要只看最近的版本，用 --since 依日期切。
"""
import argparse
import collections
import datetime as dt
import glob
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW = os.path.join(ROOT, "data", "raw", "riot")
TW = dt.timezone(dt.timedelta(hours=8))
RANKED = 1100
CAP = 100  # 同費平均裡，每隻英雄最多算幾盤
SOLO = 0.6  # 某隻英雄占同費平均的權重超過這個比例，就不跟同費比
K_MIN, K_MAX = 10.0, 100.0
THIEFS = {"DA_ThiefsGloves", "DA_ThiefsGlovesRadiant"}


def tw_date(ms):
    return dt.datetime.fromtimestamp(ms / 1000, TW).date().isoformat()


def estimate_k(rows, s2):
    """rows = [(原始差距, 抽樣變異數)]；用動差法估真實差距的變異數 tau²，k = s² / tau²。
    資料太少時用上限（拉最多），不要反而拉得少。"""
    if len(rows) < 10:
        return K_MAX, None
    mean_r2 = sum(r * r for r, _ in rows) / len(rows)
    mean_v = sum(v for _, v in rows) / len(rows)
    tau2 = max(0.01, mean_r2 - mean_v)
    return round(min(K_MAX, max(K_MIN, s2 / tau2)), 1), round(tau2, 4)


def main():
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--platform", default="tw2")
    ap.add_argument("--set19", default=os.path.join(ROOT, "site", "data", "set19.json"))
    ap.add_argument("--out", default=None, help="預設 site/data/ladder_<伺服器>.json")
    ap.add_argument("--since", default=None, help="只算這天之後的對局（台灣時間，YYYY-MM-DD）")
    ap.add_argument("--k", type=float, default=None, help="固定縮小量（預設依資料估計）")
    ap.add_argument("--min-keep", type=int, default=5, help="少於幾個盤面的組合不寫進檔案")
    a = ap.parse_args()
    out = a.out or os.path.join(ROOT, "site", "data", f"ladder_{a.platform}.json")

    with open(a.set19, encoding="utf-8") as f:
        S = json.load(f)
    cost_of = {u["id"]: u["cost"] for u in S["units"]}
    normal_items = {i["id"] for i in S["items"] if i.get("kind") == "normal"}

    # 依檔名裡的日期和時間排；早期的清單檔名只有日期（tw2-2026-12-13.json），當作當天 00:00:00
    def stamp(path):
        m = re.search(r"-(\d{4}-\d{2}-\d{2})(?:-(\d{6}))?\.json$", os.path.basename(path))
        return (m.group(1), m.group(2) or "000000") if m else ("", os.path.basename(path))
    manifests = sorted(glob.glob(os.path.join(RAW, "ladder", f"{a.platform}-*.json")), key=stamp)
    if not manifests:
        raise SystemExit(f"找不到 data/raw/riot/ladder/{a.platform}-*.json，請先跑 riot_pull.py ladder")
    # 對局合併所有清單；人數只看最新一份清單：PUUID 依金鑰加密，換了金鑰同一人的 PUUID 會不同，
    # 跨清單合併人數會重複計算
    ids, players, tiers = [], {}, set()
    for path in manifests:
        with open(path, encoding="utf-8") as f:
            m = json.load(f)
        ids += m.get("matchIds") or []
        tiers.update(t.strip().upper() for t in (m.get("tiers") or "").split(",") if t.strip())
        players = {p["puuid"]: p for p in m.get("players") or []}
    ids = list(dict.fromkeys(ids))
    since_ms = None
    if a.since:
        since_ms = dt.datetime.fromisoformat(a.since).replace(tzinfo=TW).timestamp() * 1000

    skipped = collections.Counter()
    unknown_units = collections.Counter()
    hold = collections.defaultdict(lambda: [0, 0])  # item -> [持有次數, 名次總和]
    boards = collections.Counter()  # item -> 有這件裝的盤面數
    tier_tot = collections.defaultdict(lambda: [0, 0])  # (item, 費用) -> [持有次數, 名次總和]
    pair = collections.defaultdict(lambda: [0, 0, 0, 0, 0, 0, 0])  # (item, unit) -> [n, sum, top4, win, n3, sum3, 平方和]
    matches = 0
    first = last = None
    for mid in ids:
        path = os.path.join(RAW, "matches", f"{mid}.json")
        if not os.path.exists(path):
            skipped["沒抓到"] += 1
            continue
        with open(path, encoding="utf-8") as f:
            info = json.load(f).get("info") or {}
        if info.get("queue_id") != RANKED:
            skipped["不是積分賽"] += 1
            continue
        if info.get("tft_set_number") != 19:
            skipped["不是第 19 季"] += 1
            continue
        if info.get("endOfGameResult") not in (None, "GameComplete"):
            skipped["沒有正常結束"] += 1
            continue
        parts = info.get("participants") or []
        if len(parts) != 8:
            skipped["人數不是 8"] += 1
            continue
        when = info.get("game_datetime") or 0
        if since_ms and when < since_ms:
            skipped["日期較早"] += 1
            continue
        matches += 1
        first = when if first is None else min(first, when)
        last = when if last is None else max(last, when)
        for p in parts:
            place = int(p.get("placement") or 0)
            if not 1 <= place <= 8:
                continue
            held = {}  # (item, unit) -> 最高星級；同一個盤面同一組只算一次
            for u in p.get("units") or []:
                cid = u.get("character_id")
                if cid not in cost_of:
                    unknown_units[cid] += 1
                    continue
                names = set(u.get("itemNames") or [])
                if names & THIEFS:
                    # 竊賊手套占滿 3 格，另外 2 件是每回合隨機給的，不是玩家選的
                    names &= {"DA_ThiefsGloves"}
                for it in names & normal_items:
                    key = (it, cid)
                    held[key] = max(held.get(key, 0), int(u.get("tier") or 1))
            for it in {it for it, _ in held}:
                boards[it] += 1
            for (it, cid), star in held.items():
                h = hold[it]
                h[0] += 1
                h[1] += place
                t = tier_tot[(it, cost_of[cid])]
                t[0] += 1
                t[1] += place
                s = pair[(it, cid)]
                s[0] += 1
                s[1] += place
                s[2] += place <= 4
                s[3] += place == 1
                s[6] += place * place
                if star >= 3:
                    s[4] += 1
                    s[5] += place

    # 同費平均：每隻英雄最多算 CAP 盤（權重），所以不會被最常見的那隻主導
    members = collections.defaultdict(list)  # (item, 費用) -> [unit, ...]
    for (it, cid) in pair:
        members[(it, cost_of[cid])].append(cid)
    base, weight = {}, {}
    for key, cids in members.items():
        it = key[0]
        w = {cid: min(pair[(it, cid)][0], CAP) for cid in cids}
        total = sum(w.values())
        base[key] = sum(w[c] * pair[(it, c)][1] / pair[(it, c)][0] for c in cids) / total
        for c in cids:
            weight[(it, c)] = w[c] / total

    # 每一組內的名次變異數（合併估計），用來算抽樣誤差
    ss = dof = 0
    for (it, cid), s in pair.items():
        if 4 <= cost_of[cid] < 7 and s[0] >= 20:
            ss += s[6] - s[1] * s[1] / s[0]
            dof += s[0] - 1
    s2 = ss / dof if dof else 5.25

    def sampling_var(it, cid):
        """d 的原始差距 avg − 同費平均 的抽樣變異數（同費平均裡也有它自己）。"""
        key = (it, cost_of[cid])
        own = weight[(it, cid)]
        v = (1 - own) ** 2 / pair[(it, cid)][0]
        v += sum(weight[(it, c)] ** 2 / pair[(it, c)][0] for c in members[key] if c != cid)
        return s2 * v

    # 縮小量 k：用 4、5 費、樣本 20 盤以上、有可比對象的組合估（7 費太少又特殊，不拿來估）
    rows = [(s[1] / s[0] - base[(it, cost_of[cid])], sampling_var(it, cid))
            for (it, cid), s in pair.items()
            if 4 <= cost_of[cid] < 7 and s[0] >= 20 and weight[(it, cid)] <= SOLO]
    k, tau2 = (a.k, None) if a.k is not None else estimate_k(rows, s2)

    items = {}
    for it, (n, total) in sorted(hold.items()):
        units = {}
        for (it2, cid), (cnt, sm, top4, win, n3, s3, _sq) in pair.items():
            if it2 != it or cnt < a.min_keep:
                continue
            b = base[(it, cost_of[cid])]
            units[cid] = {
                "n": cnt,
                "avg": round(sm / cnt, 2),
                "top4": round(top4 / cnt, 3),
                "win": round(win / cnt, 3),
                "n3": n3,
                "avg3": round(s3 / n3, 2) if n3 else None,
                "share": round(cnt / n, 3),
                "d": None if weight[(it, cid)] > SOLO else round((sm - cnt * b) / (cnt + k), 3),
            }
        tier_avg = {str(c): {"n": tn, "avg": round(ts / tn, 2), "base": round(base[(it2, c)], 2)}
                    for (it2, c), (tn, ts) in sorted(tier_tot.items()) if it2 == it}
        items[it] = {"n": n, "boards": boards[it], "avg": round(total / n, 3), "tiers": tier_avg,
                     "units": dict(sorted(units.items(), key=lambda kv: -kv[1]["n"]))}

    result = {
        "platform": a.platform,
        "generated": dt.datetime.now(TW).date().isoformat(),
        "from": tw_date(first) if first else None,
        "to": tw_date(last) if last else None,
        "since": a.since,
        "matches": matches,
        "boards": matches * 8,
        "players": len(players),  # 最新一份清單的人數
        "lists": len(manifests),  # 合併了幾次抓取的清單
        "tiers": sorted(tiers, key=lambda t: {"CHALLENGER": 0, "GRANDMASTER": 1, "MASTER": 2}.get(t, 9)),
        "k": k,
        "tau2": tau2,
        "s2": round(s2, 3),
        "cap": CAP,
        "items": items,
    }
    os.makedirs(os.path.dirname(out), exist_ok=True)
    tmp = out + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=1)
    os.replace(tmp, out)
    print(f"{matches} 場積分賽（{result['from']}–{result['to']}），{matches * 8} 個盤面，"
          f"{len(items)} 件成裝，k = {k}（tau² = {tau2}）→ {os.path.relpath(out, ROOT)}")
    if skipped:
        print("沒算的：" + "、".join(f"{k2} {v} 場" for k2, v in skipped.most_common()))
    if unknown_units:
        print("對不到網站資料的英雄：" + "、".join(f"{k2}×{v}" for k2, v in unknown_units.most_common(10)))


if __name__ == "__main__":
    main()
