"""Build site/data/set19.json from Data Dragon plus the hand-curated Set 19 files.

Usage (from the project folder; every path has a default, shown in --help):
    python -I scripts/build_set19.py

Data Dragon gives names, costs, icons and unlock conditions. set19_facts.json gives traits,
roles, ranges, trait breakpoints and recipes. rules.json gives the item-fit rules.
game_facts.json (a snapshot of the game's tooltip data) gives base stats and ability text;
abilities.json and item_effects.json turn abilities and items into numbers for site/sim.js.
Anything that does not line up is printed as a warning; the build still writes the file.
"""
import argparse
import datetime
import json
import pathlib
import re
import sys

ROLE_PREFIX = {"AP": "魔攻", "AD": "物攻", "H": "混傷"}
ROLE_FAMILY = {"Caster": "法師", "Carry": "射手", "Fighter": "鬥士", "Tank": "坦克", "Reaper": "刺客", "Specialist": "專家"}
TEAM_ITEMS = {"DA_TacticiansCrown", "DA_TacticiansCape", "DA_TacticiansShield"}

warnings = []


def warn(msg):
    warnings.append(msg)


def load(path):
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


def role_name(role):
    m = re.fullmatch(r"(AP|AD|H)(Caster|Carry|Fighter|Tank|Reaper|Specialist)", role or "")
    if not m:
        warn(f"unknown role {role!r}")
        return role or "?"
    return ROLE_PREFIX[m.group(1)] + ROLE_FAMILY[m.group(2)]


def clean_text(text):
    text = re.sub(r"<img[^>]*/>", "", text)
    text = re.sub(r"<[^>]+>", "", text)
    return re.sub(r"\s+", " ", text).strip()


SCALE_WORDS = {"scaleAD": "物攻", "scaleAP": "魔攻", "scaleHealth": "生命", "scaleArmor": "物防", "scaleMR": "魔防", "scaleAS": "攻速"}


def skill_text(text):
    """Tooltip text with the %i:scaleXX% icons replaced by short words."""
    def icon(m):
        word = SCALE_WORDS.get(m.group(1))
        return word or ""
    text = re.sub(r"%i:([A-Za-z]+)%", icon, text or "")
    text = re.sub(r"\((物攻|魔攻|生命|物防|魔防|攻速)+\)", lambda m: "（" + "＋".join(re.findall("物攻|魔攻|生命|物防|魔防|攻速", m.group(0))) + "）", text)
    return re.sub(r"\n{3,}", "\n\n", text).strip()


def parse_args():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--ddragon", default="data/raw/ddragon/16.24.1", help="Data Dragon folder (with zh_TW/)")
    p.add_argument("--facts", default="data/curated/set19_facts.json")
    p.add_argument("--rules", default="data/curated/rules.json")
    p.add_argument("--stats", default="data/raw/lolchess/19.1c/game_facts.json", help="tooltip snapshot: base stats and ability text")
    p.add_argument("--abilities", default="data/curated/abilities.json")
    p.add_argument("--item-effects", default="data/curated/item_effects.json")
    p.add_argument("--out", default="site/data/set19.json")
    return p.parse_args()


def main():
    a = parse_args()
    dd_dir = pathlib.Path(a.ddragon)
    out_path = pathlib.Path(a.out)
    version = dd_dir.name
    zh = dd_dir / "zh_TW"
    dd_champs = load(zh / "tft-champion.json")["data"]
    dd_traits = load(zh / "tft-trait.json")["data"]
    dd_items = load(zh / "tft-item.json")["data"]
    dd_unlocks = load(zh / "tft-unlockable.json")["data"]
    facts = load(a.facts)
    rules = load(a.rules)
    game = load(a.stats)
    abilities_doc = load(a.abilities) if pathlib.Path(a.abilities).exists() else {"units": {}}
    abilities = abilities_doc.get("units", {})
    item_fx_doc = load(a.item_effects)
    item_fx = item_fx_doc["items"]

    trait_defs = facts["traits"]
    for key, t in trait_defs.items():
        if t["id"] not in dd_traits:
            warn(f"trait {key}: id {t['id']} not in Data Dragon")

    units = []
    for uid, f in facts["units"].items():
        dd = dd_champs.get(uid)
        if dd is None:
            warn(f"unit {uid} not in Data Dragon, skipped")
            continue
        for key in f["traits"]:
            if key not in trait_defs:
                warn(f"unit {uid}: unknown trait {key}")
        unlock = None
        if uid in dd_unlocks:
            u = dd_unlocks[uid]
            unlock = {
                "level": u.get("requiredPlayerLevel") or 0,
                "text": "；".join(clean_text(c["description"]) for c in u["conditions"]),
                "rule": rules["unlocks"].get(uid),
            }
        g = game["units"].get(uid)
        stats = skill = None
        if g is None:
            warn(f"unit {uid} has no base stats in the tooltip snapshot")
        else:
            stats = {k: g[k] for k in ("hp", "ad", "as", "ar", "mr", "rng", "mana")}
            skill = {"name": g["skill"]["name"], "text": skill_text(g["skill"]["desc"])}
            if g["rng"] != f["range"]:
                warn(f"unit {uid}: range {f['range']} in facts but {g['rng']} in the snapshot")
        ability = abilities.get(uid)
        if ability is None:
            warn(f"unit {uid} has no ability model; the estimate will count basic attacks only")
        units.append({
            "id": uid,
            "name": dd["name"],
            "cost": dd["cost"],
            "traits": f["traits"],
            "role": f["role"],
            "roleName": role_name(f["role"]),
            "itemRoles": rules["itemRoles"].get(uid, [f["role"]]),
            "range": f["range"],
            "icon": dd["image"].get("icon") or dd["image"]["full"],
            "unlock": unlock,
            "stats": stats,
            "skill": skill,
            "ability": ability,
        })
    known = {u["id"] for u in units}
    for uid in dd_champs:
        if uid not in known:
            warn(f"Data Dragon unit {uid} ({dd_champs[uid]['name']}) has no curated traits")
    for uid in dd_unlocks:
        if uid not in known:
            warn(f"unlock condition for {uid} has no curated unit")
    for uid, rule in rules["unlocks"].items():
        if uid not in known:
            warn(f"unlock rule for unknown unit {uid}")
        for key in rule.get("traits", []):
            if key not in trait_defs:
                warn(f"unlock rule {uid}: unknown trait {key}")
        for other in rule.get("units", []):
            if other not in known:
                warn(f"unlock rule {uid}: unknown unit {other}")

    holders = {key: [] for key in trait_defs}
    for u in units:
        for key in u["traits"]:
            holders.setdefault(key, []).append(u["id"])
    traits = []
    for key, t in trait_defs.items():
        dd = dd_traits.get(t["id"], {})
        members = holders.get(key, [])
        traits.append({
            "key": key,
            "id": t["id"],
            "name": dd.get("name", key),
            "breakpoints": t["breakpoints"],
            "icon": dd.get("image", {}).get("full", t["id"] + ".png"),
            "units": members,
            "unique": len(members) <= 1 and t["breakpoints"] == [1],
        })

    components = []
    for key in facts["components"]:
        cid = "DA_Component_" + key
        dd = dd_items.get(cid)
        if dd is None:
            warn(f"component {cid} not in Data Dragon")
        components.append({"key": key, "id": cid, "name": dd["name"] if dd else key, "icon": cid + ".png"})
    comp_keys = set(facts["components"])

    items = []
    for iid, parts in facts["recipes"].items():
        for p in parts:
            if p not in comp_keys:
                warn(f"recipe {iid}: unknown component {p}")
        dd = dd_items.get(iid)
        emblem_trait = facts["emblemTraits"].get(iid)
        if dd is None:
            if emblem_trait:
                name = dd_traits.get(trait_defs[emblem_trait]["id"], {}).get("name", emblem_trait) + "徽章"
                icon = None
            else:
                name, icon = iid, None
            warn(f"item {iid} not in Data Dragon; using name {name!r} without its own icon")
        else:
            name, icon = dd["name"], dd["image"]["full"]
        kind = "emblem" if emblem_trait else "team" if iid in TEAM_ITEMS else "normal"
        fit = rules["itemFit"].get(iid, {})
        if kind == "normal" and not fit:
            warn(f"item {iid} has no itemFit rule")
        fx = item_fx.get(iid)
        if kind == "normal" and fx is None:
            warn(f"item {iid} has no effect model; the estimate will ignore it")
        g = game["items"].get(iid)
        items.append({
            "id": iid,
            "name": name,
            "icon": icon,
            "components": sorted(parts),
            "kind": kind,
            "fit": fit,
            "trait": emblem_trait,
            "effect": fx,
            "text": skill_text(g["desc"]) if g else None,
        })
    for iid in rules["itemFit"]:
        if iid not in facts["recipes"]:
            warn(f"itemFit for {iid}, which has no recipe")
    for iid in item_fx:
        if iid not in facts["recipes"]:
            warn(f"item effect for {iid}, which has no recipe")
    for uid in abilities:
        if uid not in known:
            warn(f"ability model for unknown unit {uid}")

    roles = sorted({u["role"] for u in units} | {r for u in units for r in u["itemRoles"]})
    out = {
        "set": 19,
        "patch": facts.get("patch"),
        "ddragon": version,
        "builtAt": datetime.date.today().isoformat(),
        "imageBase": f"https://ddragon.leagueoflegends.com/cdn/{version}/img",
        "roles": {r: role_name(r) for r in roles},
        "traits": traits,
        "units": sorted(units, key=lambda u: (u["cost"], u["name"])),
        "components": components,
        "items": items,
        "sources": {
            "facts": facts.get("_source"),
            "rules": rules.get("_note"),
            "abilities": abilities_doc.get("_note"),
            "itemEffects": item_fx_doc.get("_note"),
        },
    }
    out_path.parent.mkdir(parents=True, exist_ok=True)
    # 先寫暫存檔再換名，網頁剛好在重建時重新整理也不會讀到寫一半的檔案
    tmp_path = out_path.with_name(out_path.name + ".tmp")
    tmp_path.write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
    tmp_path.replace(out_path)

    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    print(f"wrote {out_path}: {len(units)} units, {len(traits)} traits, {len(items)} items, {len(components)} components")
    for w in warnings:
        print("WARNING:", w)


if __name__ == "__main__":
    main()
