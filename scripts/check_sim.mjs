// 檢查 site/sim.js 和技能模型：算得出數字、星級越高越強、沒有離譜的數值，並列出幾件裝的排名。
// 用法（在專案資料夾）：node scripts/check_sim.mjs [site/data/set19.json] [道具id ...]
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const root = process.cwd();
const dataPath = process.argv[2] && !process.argv[2].startsWith('DA_') ? process.argv[2] : 'site/data/set19.json';
const wantItems = process.argv.slice(2).filter((a) => a.startsWith('DA_'));
const { simulate, metricOf } = await import(pathToFileURL(path.join(root, 'site/sim.js')).href);
const D = JSON.parse(readFileSync(dataPath, 'utf8'));

const problems = [];
const fitOf = (item, unit) => {
  const fit = item.fit || {};
  let best = fit['*'] || 0;
  for (const role of unit.itemRoles) best = Math.max(best, fit[role] || 0);
  return best;
};
const finite = (x) => typeof x === 'number' && Number.isFinite(x) && x >= 0;

// 1. 每隻英雄、每個星級、不拿裝
const base = new Map();
for (const u of D.units) {
  if (!u.stats) {
    problems.push(`${u.id}: no stats`);
    continue;
  }
  if (!u.ability) problems.push(`${u.id}: no ability model`);
  const r = [1, 2, 3].map((s) => simulate(u, s, []));
  r.forEach((x, i) => {
    if (!finite(x.damage)) problems.push(`${u.id} ${i + 1}★: damage ${x.damage}`);
    if (x.frontline && !finite(x.survival)) problems.push(`${u.id} ${i + 1}★: survival ${x.survival}`);
  });
  if (r[1].damage < r[0].damage * 0.95) problems.push(`${u.id}: 2★ damage ${r[1].damage.toFixed(0)} < 1★ ${r[0].damage.toFixed(0)}`);
  if (r[1].frontline && r[1].survival < r[0].survival * 0.95) problems.push(`${u.id}: 2★ survival < 1★`);
  base.set(u.id, r[1]);
}

// 2. 同費用裡輸出離中位數太遠的（可能是模型算錯）
const byCost = new Map();
for (const u of D.units) if (base.has(u.id)) byCost.set(u.cost, [...(byCost.get(u.cost) || []), u]);
const outliers = [];
for (const [cost, list] of byCost) {
  const vals = list.map((u) => base.get(u.id).damage).sort((a, b) => a - b);
  const med = vals[Math.floor(vals.length / 2)] || 1;
  for (const u of list) {
    const ratio = base.get(u.id).damage / med;
    if (ratio > 2.5 || ratio < 0.3) outliers.push(`${cost}費 ${u.name}(${u.id}) 2★ 無裝輸出 ${base.get(u.id).damage.toFixed(0)}，是同費中位數 ${med.toFixed(0)} 的 ${ratio.toFixed(2)} 倍`);
  }
}

// 3. 每件成裝都算一遍
const items = D.items.filter((i) => i.kind === 'normal');
for (const it of items) {
  if (!it.effect) problems.push(`${it.id}: no effect model`);
  for (const u of D.units) {
    if (!u.stats || fitOf(it, u) === 0) continue;
    const r = simulate(u, 2, it.effect ? [it.effect] : []);
    if (!finite(r.damage)) problems.push(`${it.id} on ${u.id}: damage ${r.damage}`);
  }
}

// 4. 幾件裝的排名
const show = wantItems.length ? wantItems : ['DA_GuinsoosRageblade', 'DA_InfinityEdge', 'DA_JeweledGauntlet', 'DA_BrambleVest'];
const stages = [
  ['前期 1–2 費', (u) => u.cost <= 2],
  ['中期 3 費', (u) => u.cost === 3],
  ['後期 4 費+', (u) => u.cost >= 4],
];
for (const id of show) {
  const it = D.items.find((i) => i.id === id);
  if (!it) continue;
  const metric = metricOf(it.effect);
  console.log(`\n== ${it.name} (${id}) — 2★，比 ${metric === 'survival' ? '能撐幾秒' : '15 秒輸出'}`);
  for (const [label, test] of stages) {
    const rows = D.units
      .filter((u) => u.stats && test(u) && fitOf(it, u) > 0)
      .map((u) => ({ u, r: simulate(u, 2, it.effect ? [it.effect] : []) }))
      .map((x) => ({ ...x, v: metric === 'survival' ? x.r.survival ?? 0 : x.r.damage }))
      .sort((a, b) => b.v - a.v);
    const line = rows
      .slice(0, 8)
      .map((x) => `${x.u.name}${metric === 'survival' ? x.v.toFixed(1) + 's' : Math.round(x.v)}${x.u.ability?.confidence === 'low' ? '?' : ''}`)
      .join('  ');
    console.log(`  ${label}: ${line || '（無）'}`);
  }
}

console.log(`\n${problems.length} problems`);
for (const p of problems) console.log('  PROBLEM', p);
console.log(`${outliers.length} outliers`);
for (const o of outliers) console.log('  OUTLIER', o);
process.exitCode = problems.length ? 1 : 0;
