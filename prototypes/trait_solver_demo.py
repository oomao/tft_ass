"""Feasibility demo: maximise active non-unique traits for a given level (Set 18 data from CDragon).

Usage: python -I trait_solver_demo.py <cdragon_json> <mutator> <level> [--emblems K] [--fix zh1,zh2] [--alts N]
"""
import json
import sys
import time

import numpy as np
from scipy.optimize import Bounds, LinearConstraint, milp


def load_set(path, mutator):
    with open(path, encoding="utf-8") as f:
        d = json.load(f)
    s = next(x for x in d["setData"] if x.get("mutator") == mutator)
    champs = []
    for c in s["champions"]:
        traits = c.get("traits") or []
        cost = c.get("cost")
        if not traits or cost is None or cost > 7:
            continue
        champs.append({"api": c["apiName"], "name": c["name"], "cost": cost, "traits": traits})
    traits = {}
    for t in s.get("traits") or []:
        bps = sorted(e.get("minUnits") for e in (t.get("effects") or []) if e.get("minUnits"))
        if bps:
            traits[t["name"]] = bps
    return champs, traits


def group_key(name):
    # "拉克絲(女巫)" and "拉克絲" are forms of one champion: allow only one per group
    return name.split("(")[0]


def solve(champs, traits, level, emblems=0, fixed=(), exclude_sets=(), min_active=None):
    holders = {}
    for i, c in enumerate(champs):
        for t in c["traits"]:
            holders.setdefault(t, []).append(i)
    groups = {}
    for i, c in enumerate(champs):
        groups.setdefault(group_key(c["name"]), []).append(i)
    # non-unique = trait carried by >= 2 champion groups and with a known breakpoint
    tlist = [t for t in traits if t in holders and len({group_key(champs[i]["name"]) for i in holders[t]}) >= 2]
    n, m = len(champs), len(tlist)
    # variables: x (n units) | y (m trait active) | e (m emblems)
    nv = n + 2 * m
    c_obj = np.zeros(nv)
    c_obj[n:n + m] = -1000.0                                   # maximise number of active traits
    c_obj[:n] = [ch["cost"] for ch in champs]                  # tie-break: cheaper boards first
    rows, lo, hi = [], [], []

    def add(row, l, h):
        rows.append(row); lo.append(l); hi.append(h)

    r = np.zeros(nv); r[:n] = 1; add(r, level, level)          # exactly `level` units
    r = np.zeros(nv); r[n + m:] = 1; add(r, 0, emblems)        # at most K emblems
    for j, t in enumerate(tlist):                              # count_T + e_T >= bp_T * y_T
        r = np.zeros(nv)
        for i in holders[t]:
            r[i] = 1
        r[n + m + j] = 1
        r[n + j] = -traits[t][0]
        add(r, 0, np.inf)
    for idx in groups.values():                                # one form per champion
        if len(idx) > 1:
            r = np.zeros(nv); r[idx] = 1; add(r, 0, 1)
    for ex in exclude_sets:                                    # no-good cut for alternatives
        r = np.zeros(nv); r[list(ex)] = 1; add(r, 0, len(ex) - 1)
    if min_active is not None:
        r = np.zeros(nv); r[n:n + m] = 1; add(r, min_active, np.inf)
    lb = np.zeros(nv); ub = np.ones(nv); ub[n + m:] = emblems
    for i, c in enumerate(champs):
        if c["name"] in fixed:
            lb[i] = 1
    integrality = np.ones(nv)
    t0 = time.perf_counter()
    res = milp(c_obj, constraints=LinearConstraint(np.array(rows), lo, hi), bounds=Bounds(lb, ub), integrality=integrality)
    dt = (time.perf_counter() - t0) * 1000
    if res.x is None:
        return None, dt, tlist
    x = np.round(res.x).astype(int)
    chosen = [i for i in range(n) if x[i]]
    active = [tlist[j] for j in range(m) if x[n + j]]
    emb = {tlist[j]: int(x[n + m + j]) for j in range(m) if x[n + m + j]}
    return {"units": chosen, "active": active, "emblems": emb}, dt, tlist


def describe(champs, traits, sol):
    units = sorted(sol["units"], key=lambda i: (champs[i]["cost"], champs[i]["name"]))
    names = ", ".join(f"{champs[i]['name']}({champs[i]['cost']})" for i in units)
    counts = {}
    for i in sol["units"]:
        for t in champs[i]["traits"]:
            counts[t] = counts.get(t, 0) + 1
    for t, k in sol["emblems"].items():
        counts[t] = counts.get(t, 0) + k
    act = ", ".join(f"{t} {counts.get(t, 0)}/{traits[t][0]}" for t in sorted(sol["active"]))
    cost = sum(champs[i]["cost"] for i in sol["units"])
    emb = (" | 紋章: " + ", ".join(f"{t}+{k}" for t, k in sol["emblems"].items())) if sol["emblems"] else ""
    return f"  啟動 {len(sol['active'])} 個非唯一羈絆 | 總費用 {cost}{emb}\n  角色: {names}\n  羈絆: {act}"


def main():
    path, mutator, level = sys.argv[1], sys.argv[2], int(sys.argv[3])
    args = sys.argv[4:]
    emblems = int(args[args.index("--emblems") + 1]) if "--emblems" in args else 0
    fixed = tuple(args[args.index("--fix") + 1].split(",")) if "--fix" in args else ()
    alts = int(args[args.index("--alts") + 1]) if "--alts" in args else 0
    champs, traits = load_set(path, mutator)
    sol, dt, tlist = solve(champs, traits, level, emblems, fixed)
    print(f"[{mutator}] 角色 {len(champs)} 個, 非唯一羈絆 {len(tlist)} 個 | 等級 {level} | 紋章 {emblems} | 指定 {list(fixed) or '無'}")
    if sol is None:
        print("  無解"); return
    print(f"最佳解（求解 {dt:.0f} ms）:")
    print(describe(champs, traits, sol))
    seen = [tuple(sol["units"])]
    best = len(sol["active"])
    for k in range(alts):
        alt, dt2, _ = solve(champs, traits, level, emblems, fixed, exclude_sets=seen, min_active=best)
        if alt is None:
            print(f"  （沒有其他同樣 {best} 羈絆的解）"); break
        seen.append(tuple(alt["units"]))
        print(f"替代解 #{k + 1}（{dt2:.0f} ms）:")
        print(describe(champs, traits, alt))


if __name__ == "__main__":
    main()
