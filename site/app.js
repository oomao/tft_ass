// 過渡路線：推估「這件裝備可以從誰一路傳到誰」，以及每個持有者有多強。
// 誰能拿看英雄定位（rules.json 的 itemFit），怎麼串看共同羈絆與解鎖條件，
// 強弱用遊戲數值模擬一場 15 秒的戰鬥（sim.js）。有 data/ladder_tw2.json 時，
// 後期主 C 再加上台服高分局結算盤面的實戰名次（scripts/riot_stats.py 產生）。
// 公開的 GitHub Pages 上資料是加密的（data/locked.json），要輸入密碼，見「資料與密碼」。

import { simulate, metricOf, DEFAULTS } from './sim.js';

const FIT = { 3: '核心', 2: '適合', 1: '可用' };
const CONF = { high: '高', medium: '中', low: '低' };
const MAX_BAG = 12;
const RATING_KEY = 'tft-set19-ratings';
const VIEW_KEY = 'tft-set19-view'; // 上次看的散件和裝備，網址沒帶狀態時用它
const HASH_KEYS = ['c', 'i', 'f', 's'];
// 這個瀏覽器能不能存東西（嵌入框架或無痕模式可能不行）；不行時文字要說清楚只在這次有效
const CAN_STORE = (() => {
  try {
    localStorage.setItem('tft-set19-probe', '1');
    localStorage.removeItem('tft-set19-probe');
    return true;
  } catch {
    return false;
  }
})();
const KEPT = CAN_STORE ? '只存在這個瀏覽器（換裝置或清除網站資料就沒了）' : '這個瀏覽器存不了，重新整理就會不見';
// 開發用的說明（跑哪個腳本、檔案在哪）只在本機顯示
const LOCAL = location.protocol === 'file:' || ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
const LADDER_URL = 'data/ladder_tw2.json';
const MIN_REAL = 20; // 結算盤面少於這個數：名次標「樣本少」、不上色，排在樣本夠的後面
const MIN_REAL3 = 15; // 3 星時的實戰名次至少要這麼多盤面
const STAGES = [
  { key: 'early', label: '前期', hint: '1–2 費・第 2 階段', test: (u) => u.cost <= 2 },
  { key: 'mid', label: '中期', hint: '3 費・第 3 階段', test: (u) => u.cost === 3 },
  { key: 'late', label: '後期主 C', hint: '4 費以上・第 4 階段後', test: (u) => u.cost >= 4 },
];

const state = { bag: [], item: null, focus: null, star: 2, ratings: loadRatings(), moreOpen: false, confirmClear: false };
let D; // data/set19.json
let L = null; // data/ladder_tw2.json（沒有實戰數據時是 null）
let U, T, I, C; // unit, trait, item, component lookups

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
const countBy = (list) => list.reduce((m, k) => ((m[k] = (m[k] || 0) + 1), m), {});
const uniqueById = (list) => [...new Map(list.map((x) => [x.id, x])).values()];
const fmt = (x) => Math.round(x).toLocaleString('zh-TW');

function loadRatings() {
  try {
    const r = JSON.parse(localStorage.getItem(RATING_KEY));
    return r && typeof r === 'object' ? r : {};
  } catch {
    return {};
  }
}

function saveRatings() {
  try {
    localStorage.setItem(RATING_KEY, JSON.stringify(state.ratings));
  } catch {
    // 無痕模式等情況存不了，就只在這次開啟有效
  }
}

// 我的評價：強排最前、弱排最後
const ratingOrder = (u) => (state.ratings[u.id] === 'strong' ? 0 : state.ratings[u.id] === 'weak' ? 2 : 1);

// 圖示用 site/img/ 裡的副本（scripts/fetch_icons.py 從 Data Dragon 複製），不從外部網站載入，
// 這樣放到 Artifact 這類擋外部圖片的地方也看得到。
const IMG = 'img';
const img = {
  unit: (u) => esc(`${IMG}/tft-champion/${u.icon}`),
  trait: (t) => esc(`${IMG}/tft-trait/${t.icon}`),
  comp: (c) => esc(`${IMG}/tft-item/${c.icon}`),
  item: (it) => (it.icon ? esc(`${IMG}/tft-item/${it.icon}`) : it.trait ? img.trait(T.get(it.trait)) : ''),
};

// ---------- rules ----------

function fitOf(item, unit) {
  const fit = item.fit || {};
  let best = fit['*'] || 0;
  for (const role of unit.itemRoles) best = Math.max(best, fit[role] || 0);
  return best;
}

function sharedTraits(a, b) {
  return a.traits.filter((k) => b.traits.includes(k) && !T.get(k).unique);
}

// Does this unit count toward the carry's "N different units with trait X or Y" unlock?
function countsForUnlock(carry, unit) {
  const rule = carry.unlock?.rule;
  return rule?.type === 'distinctUnits' && unit.traits.some((k) => rule.traits.includes(k));
}

// What holding items on this unit can unlock on the side (Jinx, Samira, Ashe, Kobuko, Tibbers, Aphelios).
function sideUnlocks(unit) {
  const out = [];
  for (const other of D.units) {
    const rule = other.unlock?.rule;
    if (!rule || other.id === unit.id) continue;
    const lv = other.unlock.level ? `（${other.unlock.level} 級）` : '';
    if (rule.type === 'itemHolder' && unit.traits.some((k) => rule.traits.includes(k))) {
      out.push(`拿滿 ${rule.items} 件可解鎖${other.name}${lv}`);
    } else if (rule.type === 'starredHolder' && rule.units.includes(unit.id)) {
      out.push(`${rule.star} 星${rule.items ? `＋${rule.items} 件裝` : ''}可解鎖${other.name}${lv}`);
    }
  }
  return out;
}

// ---------- strength (sim.js) ----------

// 這個階段欄要列誰：規則上能拿的；後期欄另外加上規則外、但高分局有 MIN_REAL 盤以上的英雄
function inStage(stage, item, u) {
  return stage.test(u) && (fitOf(item, u) > 0 || (stage.key === 'late' && !!realOf(item, u)));
}

// 每件裝、每個星級算一次：能拿這件裝的英雄，各自在自己的階段欄裡跟最強的比。
const tableCache = new Map();

function strengthTable(item) {
  const key = `${item.id}|${state.star}`;
  if (tableCache.has(key)) return tableCache.get(key);
  const metric = metricOf(item.effect);
  const table = new Map();
  for (const stage of STAGES) {
    const rows = D.units
      .filter((u) => inStage(stage, item, u))
      .map((u) => {
        const r = u.stats ? simulate(u, state.star, item.effect ? [item.effect] : []) : null;
        // 坦克裝：後排不會被打，沒有「能撐幾秒」可比；撐到上限的，用剩下的血量分高下
        const back = metric === 'survival' && r && !r.frontline;
        const value = !r || back ? 0 : metric === 'survival' ? r.survival + (r.survivedCap ? r.hpLeft : 0) : r.damage;
        return { u, r, value, back };
      });
    const max = Math.max(1e-9, ...rows.map((x) => x.value));
    for (const x of rows) table.set(x.u.id, { ...x, rel: x.value / max, metric, stage: stage.key });
  }
  tableCache.set(key, table);
  return table;
}

function strengthTitle(u, item, x) {
  const r = x?.r;
  if (!r) return '沒有這隻英雄的基礎數值，無法估算';
  const star = `${state.star} 星`;
  const lines = [];
  const alive = r.frontline
    ? `站前排會被打：在每秒 ${DEFAULTS.incomingDps} 傷害（減免前）下${r.survivedCap ? `撐滿 ${r.survival} 秒，還剩 ${Math.round(r.hpLeft * 100)}% 血` : `約撐 ${r.survival.toFixed(1)} 秒`}`
    : '';
  if (x.metric === 'survival') {
    lines.push(`${star}拿${item.name}：${alive || '站後排，估算時不會被打'}。`, `15 秒輸出約 ${fmt(r.damage)}。`);
  } else {
    const p = r.parts;
    const parts = [['普攻', p.auto], ['技能', p.ability], ['普攻附加', p.onhit], ['裝備', p.item]]
      .filter(([, v]) => v >= 1)
      .map(([k, v]) => `${k} ${fmt(v)}`);
    lines.push(`${star}拿${item.name}：15 秒約造成 ${fmt(r.damage)} 傷害（${parts.join('、') || '無'}）。`);
    if (r.firstCast != null) lines.push(`第一次施放約在第 ${r.firstCast.toFixed(1)} 秒，15 秒內施放 ${r.casts} 次。`);
    if (alive) lines.push(`${alive}，輸出只算活著的時間。`);
  }
  const ab = u.ability;
  if (!ab) lines.push('技能還沒建模，只算普攻。');
  else {
    lines.push(`技能估算可信度：${CONF[ab.confidence] || ab.confidence}。${ab.assumptions || ''}`);
    if (ab.unmodeled?.length) lines.push(`沒算進去：${ab.unmodeled.join('、')}。`);
  }
  if (u.skill) lines.push('', `【${u.skill.name}】${u.skill.text}`);
  return lines.join('\n');
}

function survivalText(r) {
  return r.survivedCap ? `撐 ${r.survival} 秒+（剩 ${Math.round(r.hpLeft * 100)}% 血）` : `撐 ${r.survival.toFixed(1)} 秒`;
}

function strengthLine(u, item, x, short = false) {
  if (!x) return '';
  if (x.back) {
    return `<span class="str back" title="${esc(strengthTitle(u, item, x))}"><span class="val">後排・不估耐打</span></span>`;
  }
  const val = !x.r ? '—' : x.metric === 'survival' ? survivalText(x.r) : `${short ? '' : '輸出 '}${fmt(x.value)}`;
  const tier = x.rel >= 0.85 ? 't1' : x.rel >= 0.6 ? 't2' : 't3';
  const lowConf = !u.ability || u.ability.confidence === 'low' ? '<span class="low" title="技能估算可信度低">?</span>' : '';
  return `<span class="str ${tier}" title="${esc(strengthTitle(u, item, x))}"><span class="bar"><i style="width:${Math.max(4, Math.round(x.rel * 100))}%"></i></span><span class="val">${val}${lowConf}</span></span>`;
}

// ---------- 實戰（台服高分局的結算盤面，scripts/riot_stats.py） ----------
// 直接比名次不公平：5 費、7 費要打到後期才上得了場，拿什麼裝都好看（倖存者偏差）。
// 所以 riot_stats.py 把每一組跟「同費用、也拿這件裝的英雄」比（每隻最多算 cap 盤，免得被最常見的
// 那隻主導），先往同費平均拉近 k 盤，得到 d（負的 = 比同費平均好）。某隻英雄占了同費平均的大半時
// 沒有可比的對象，d 是 null。排序和顏色都用 d，畫面上同時顯示原始名次和 d。

const COLOR_BAND = 0.15; // d 超過這個才上色

// 有資料就回傳（riot_stats.py 只寫 5 盤以上的組合）
const realEntry = (item, u) => L?.items?.[item.id]?.units?.[u.id] || null;

// 樣本夠（MIN_REAL 盤以上）
function realOf(item, u) {
  const e = realEntry(item, u);
  return e && e.n >= MIN_REAL ? e : null;
}

function real3Of(item, u) {
  const e = realEntry(item, u);
  return e && e.n3 >= MIN_REAL3 && e.avg3 != null ? e : null;
}

const realD = (item, u) => realEntry(item, u)?.d ?? null;
const tierBase = (item, u) => L?.items?.[item.id]?.tiers?.[String(u.cost)]?.base ?? null;
const isSeven = (u) => u.cost >= 7;

// 排序分組：0 = 樣本夠、有可比對象；1 = 樣本少或沒有可比對象；2 = 沒資料
function realGroup(item, u) {
  const e = realEntry(item, u);
  if (!e) return 2;
  return e.n >= MIN_REAL && e.d !== null ? 0 : 1;
}

// 規則外（「可用」或不適合）的英雄，什麼時候可以當推薦路線的主 C：
// 樣本夠、占這件裝 1% 以上，而且不比同費平均差
function realCarryOK(item, u) {
  const e = realOf(item, u);
  return !!e && e.share >= 0.01 && e.d !== null && e.d <= 0;
}

const place = (x) => Number(x).toFixed(2);
const pct = (x) => `${Math.round(x * 100)}%`;
const md = (iso) => (typeof iso === 'string' ? `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}` : '?');

function tierLabel() {
  const t = new Set(L.tiers || []);
  if (t.has('MASTER') && t.has('GRANDMASTER') && t.has('CHALLENGER')) return '大師以上';
  if (!t.has('MASTER') && t.has('GRANDMASTER') && t.has('CHALLENGER')) return '宗師以上';
  const names = { CHALLENGER: '菁英', GRANDMASTER: '宗師', MASTER: '大師' };
  return [...t].map((x) => names[x] || x).join('、') || '高分';
}

function ladderScope() {
  const who = L.lists > 1 ? `${tierLabel()}玩家（${L.lists} 次抓取合併，最近一次 ${L.players} 人）` : `${tierLabel()} ${L.players} 人`;
  return `台服高分局（${who}的近期積分賽 ${fmt(L.matches)} 場，同場 8 人都算；${md(L.from)}–${md(L.to)}）`;
}

function dText(d) {
  if (Math.abs(d) < 0.005) return '跟同費差不多';
  return `比同費${d < 0 ? '好' : '差'} ${place(Math.abs(d))}`;
}

// 4 費以上：原始名次＋比同費平均好或差多少。ctx = 'sort'（欄位、路線，依 d 排）或 'block'（清單，依次數排）
function realLine(u, item, ctx = 'sort') {
  const e = realEntry(item, u);
  if (!e) return '';
  const base = tierBase(item, u);
  const lines = [];
  let chip;
  let cls = '';
  if (e.n < MIN_REAL) {
    chip = `樣本少・${place(e.avg)} 名・${e.n} 盤`;
    cls = 'few';
    lines.push(`${ladderScope()}裡，結算時${u.name}身上有${item.name}的盤面只有 ${e.n} 個，平均第 ${place(e.avg)} 名。樣本太少，不上色。`);
    if (ctx === 'sort') lines.push(`排序時，不到 ${MIN_REAL} 盤的排在樣本夠的後面。`);
  } else if (e.d === null) {
    chip = `實戰 ${place(e.avg)} 名・同費沒有可比的・${e.n} 盤`;
    cls = 'few';
    lines.push(
      `${ladderScope()}裡，結算時${u.name}身上有${item.name}的盤面 ${e.n} 個：平均第 ${place(e.avg)} 名，前四 ${pct(e.top4)}，吃雞 ${pct(e.win)}。`,
      `同樣 ${u.cost} 費、拿這件裝的幾乎都是${u.name}自己，沒有可比的對象，所以不上色。`,
    );
    if (ctx === 'sort') lines.push('排序時，排在有比較結果的後面。');
  } else {
    // 顏色跟畫面上的兩位小數一致（-0.1495 顯示成 0.15，也要上色）
    const shown = Math.round(e.d * 100) / 100;
    cls = shown <= -COLOR_BAND ? 'good' : shown >= COLOR_BAND ? 'bad' : '';
    chip = `實戰 ${place(e.avg)} 名・${dText(e.d)}・${e.n} 盤`;
    lines.push(
      `${ladderScope()}裡，結算時${u.name}身上有${item.name}的盤面 ${e.n} 個：平均第 ${place(e.avg)} 名，前四 ${pct(e.top4)}，吃雞 ${pct(e.win)}。`,
      `比較基準：同樣 ${u.cost} 費、也拿這件裝的英雄平均第 ${place(base)} 名（每隻最多算 ${L.cap} 盤，免得被最常見的那隻主導）。`,
      `每一組都先往這個平均拉近 ${L.k} 盤（盤數越少拉得越多）再比：${dText(e.d)}${Math.abs(e.d) >= 0.005 ? ' 名' : ''}。差 ${COLOR_BAND} 名以上才上色。`,
    );
    if (ctx === 'sort') lines.push('排序依這個差距。');
  }
  lines.push(ctx === 'sort' ? '' : '這個清單依次數排。');
  if (isSeven(u)) lines.push(`7 費要先解鎖，只會出現在打到後期的盤面，跟一般主 C 不能直接比${ctx === 'sort' ? '，所以排在最後' : ''}。`);
  if (e.n3) lines.push(`其中 3 星 ${e.n3} 盤${e.avg3 != null ? `，平均第 ${place(e.avg3)} 名` : ''}。`);
  lines.push('名次也受陣容、羈絆和其他裝備影響，不是這件裝單獨的效果。');
  const title = lines.filter(Boolean).join('\n');
  return `<span class="real ${cls}" title="${esc(title)}">${chip}</span>`;
}

// 1–3 費：只顯示 3 星時的名次（結算時還拿著裝，看不出它在第 2、3 階段當過渡強不強）
function real3Line(u, item) {
  const e = real3Of(item, u);
  if (!e) return '';
  const not3 = e.n - e.n3;
  const lines = [
    `${ladderScope()}裡，結算時${u.name}已經 3 星、身上有${item.name}的盤面 ${e.n3} 個，平均第 ${place(e.avg3)} 名。`,
    '只算已經升到 3 星的盤面；沒升到 3 星就輸掉的局不在裡面，所以這個名次會偏好看，不能跟後期主 C 的名次直接比。這多半是重抽陣容最後的結果，不是它當過渡時的強弱。',
  ];
  if (not3 / e.n >= 0.3) lines.push(`另外有 ${not3} 盤結算時拿著這件裝、但不是 3 星，常見是打到後期還留在場上的坦克或副 C。`);
  return `<span class="real r3" title="${esc(lines.join('\n'))}">3 星時 ${place(e.avg3)} 名・${e.n3} 盤</span>`;
}

// 1–3 費在「誰拿著」清單裡：只列次數，不給名次和顏色
function holdLine(u, item, e) {
  const title = `${ladderScope()}裡，結算時${u.name}身上有${item.name}的盤面 ${e.n} 個（占這件裝的 ${pct(e.share)}），其中 3 星 ${e.n3} 盤。\n1–3 費結算時還拿著裝，看不出它在第 2、3 階段當過渡強不強，所以這裡只列次數；3 星時的名次另外列出。`;
  return `<span class="real plain" title="${esc(title)}">結算時拿著 ${e.n} 盤</span>`;
}

function ruleOutTag(item, u) {
  const e = realEntry(item, u);
  const what = e ? `高分局 ${e.n} 盤（${pct(e.share)}）` : '高分局有人給';
  return `<span class="tag rule-out" title="照定位規則不算適合，但高分局有人把這件裝給它${e ? `：${e.n} 盤，占這件裝的 ${pct(e.share)}` : ''}">規則外・${what}</span>`;
}

// 後期主 C：我的評價 → 7 費排最後 → 樣本夠的依 d → 樣本少或沒可比對象的 → 沒資料的依估算
function byReal(table, item) {
  const sim = byStrength(table);
  return (a, b) => {
    const ga = realGroup(item, a);
    const gb = realGroup(item, b);
    return (
      ratingOrder(a) - ratingOrder(b) ||
      isSeven(a) - isSeven(b) ||
      ga - gb ||
      (ga < 2 ? (realD(item, a) ?? 0) - (realD(item, b) ?? 0) : 0) ||
      sim(a, b)
    );
  };
}

function realBlock(item) {
  if (!L) return '';
  const it = L.items?.[item.id];
  const all = it ? Object.entries(it.units).filter(([id]) => U.has(id)) : [];
  const rows = all
    .filter(([, e]) => e.n >= MIN_REAL)
    .sort((a, b) => b[1].n - a[1].n)
    .slice(0, 8);
  const head = `<h3>實戰：高分局結算時誰拿著${esc(item.name)} <small>${esc(ladderScope())}・依次數排</small></h3>`;
  if (!rows.length) {
    const most = all.reduce((m, [, e]) => Math.max(m, e.n), 0);
    return `<section class="block">${head}<p class="muted small">沒有任何英雄拿這件裝滿 ${MIN_REAL} 盤（最多 ${most} 盤），先不顯示。</p></section>`;
  }
  const body = rows
    .map(([id, e]) => {
      const u = U.get(id);
      const star3 = e.n3 ? `・3 星占 ${pct(e.n3 / e.n)}` : '';
      const line = u.cost >= 4 ? realLine(u, item, 'block') : holdLine(u, item, e) + real3Line(u, item);
      return `<div class="real-row">${unitChip(u, { fit: fitOf(item, u), size: 's' })}<span class="real-stats">${line}<span class="muted">占這件裝的 ${pct(e.share)}${star3}</span></span></div>`;
    })
    .join('');
  const tiers = ['4', '5', '7']
    .filter((c) => it.tiers?.[c])
    .map((c) => `${c} 費 ${place(it.tiers[c].base)}`)
    .join('、');
  return `<section class="block">${head}
    <div class="real-list">${body}</div>
    <p class="muted small">共 ${fmt(it.boards)} 個盤面有這件裝。4 費以上跟「同費用、也拿這件裝的英雄」平均比（${tiers}；每隻最多算 ${L.cap} 盤）。每一組都先往同費平均拉近 ${L.k} 盤再比，「比同費好／差」就是拉近後的差距，差 ${COLOR_BAND} 名以上才上綠色或紅色。1–3 費只列次數和 3 星時的名次：結算時還拿著裝，看不出它在第 2、3 階段當過渡強不強。</p>
  </section>`;
}

function ratingBadge(u) {
  const r = state.ratings[u.id];
  return r ? `<span class="rate-badge r-${r}" title="你的評價">${r === 'strong' ? '強' : '弱'}</span>` : '';
}

function rateButton(u) {
  const r = state.ratings[u.id];
  const label = r === 'strong' ? '強' : r === 'weak' ? '弱' : '評';
  return `<button class="rate-btn ${r ? `r-${r}` : ''}" data-rate="${u.id}" title="標記你覺得${esc(u.name)}強或弱：評 → 強 → 弱 → 取消。對所有裝備都有效，${KEPT}。">${label}</button>`;
}

function byStrength(table) {
  return (a, b) => ratingOrder(a) - ratingOrder(b) || (table.get(b.id)?.value ?? 0) - (table.get(a.id)?.value ?? 0) || a.cost - b.cost;
}

function buildPaths(item) {
  const table = strengthTable(item);
  const order = byStrength(table);
  const holders = D.units.filter((u) => fitOf(item, u) > 0);
  // 主 C：4 費以上、規則上「適合」以上；規則外的，要高分局樣本夠、占這件裝 1% 以上、
  // 而且不比同費平均差（realCarryOK）。前中期的持有者只從規則上能拿的英雄裡找。
  let carries = D.units.filter((u) => u.cost >= 4 && (fitOf(item, u) >= 2 || realCarryOK(item, u)));
  if (!carries.length) carries = holders.filter((u) => u.cost >= 4);
  const paths = carries.map((carry) => {
    const bridges = [];
    for (const u of holders) {
      if (u.cost > 3 || u.id === carry.id) continue;
      const shared = sharedTraits(u, carry);
      const unlock = countsForUnlock(carry, u);
      if (!shared.length && !unlock) continue;
      const fit = fitOf(item, u);
      const score = fit * 2 + shared.length * 2 + (unlock ? 2 : 0) + (u.cost === 1 ? 1 : 0);
      bridges.push({ unit: u, fit, shared, unlock, score });
    }
    bridges.sort((a, b) => order(a.unit, b.unit) || b.score - a.score);
    const rule = carry.unlock?.rule;
    const helpers =
      rule?.type === 'distinctUnits'
        ? D.units.filter((u) => u.id !== carry.id && u.cost <= 4 && fitOf(item, u) === 0 && u.traits.some((k) => rule.traits.includes(k)))
        : [];
    const carryFit = fitOf(item, carry);
    const linkTop = [...bridges].sort((a, b) => b.score - a.score).slice(0, 4);
    const link = linkTop.length ? linkTop.reduce((s, b) => s + b.score, 0) / linkTop.length : 0;
    // 主 C 的數值估算占一部分：同樣串得起來時，數值較強的主 C 排前面
    const score = carryFit * 10 + link + 6 * (table.get(carry.id)?.rel ?? 0);
    return { carry, carryFit, bridges, helpers, score, d: realD(item, carry), group: realGroup(item, carry) };
  });
  // 我的評價（強最前、弱最後）→ 7 費（要先解鎖）排最後 → 實戰：樣本夠的依 d、樣本少的其次、
  // 沒資料的最後 → 規則和估算的分數
  paths.sort(
    (a, b) =>
      ratingOrder(a.carry) - ratingOrder(b.carry) ||
      isSeven(a.carry) - isSeven(b.carry) ||
      a.group - b.group ||
      (a.group < 2 ? (a.d ?? 0) - (b.d ?? 0) : 0) ||
      b.score - a.score ||
      a.carry.cost - b.carry.cost,
  );
  return paths;
}

function craftable() {
  const n = countBy(state.bag);
  return D.items.filter((it) => {
    const [a, b] = it.components;
    return a === b ? (n[a] || 0) >= 2 : (n[a] || 0) >= 1 && (n[b] || 0) >= 1;
  });
}

// ---------- small pieces of markup ----------

function fitBadge(w) {
  return w ? `<span class="fit fit${w}">${FIT[w]}</span>` : '';
}

function traitTag(t, withBreakpoints = false) {
  const bp = withBreakpoints && !t.unique ? `<span class="bp">${t.breakpoints.join('/')}</span>` : '';
  return `<span class="tag trait" title="${esc(t.name)}：${t.breakpoints.join(' / ')}"><img src="${img.trait(t)}" alt="">${esc(t.name)}${bp}</span>`;
}

function compIcon(c) {
  return `<img class="comp-icon" src="${img.comp(c)}" alt="${esc(c.name)}" title="${esc(c.name)}">`;
}

function unitChip(u, { fit = 0, tags = [], size = 'm', strength = '' } = {}) {
  const traits = u.traits.map((k) => T.get(k).name).join('・');
  return `<span class="unit size-${size} c${u.cost}" title="${esc(u.name)}｜${u.cost} 費｜${esc(u.roleName)}｜${esc(traits)}">
    <span class="portrait"><img src="${img.unit(u)}" alt="" loading="lazy"><span class="cost">${u.cost}</span></span>
    <span class="meta">
      <span class="name">${esc(u.name)}${fitBadge(fit)}${ratingBadge(u)}</span>
      ${strength}
      <span class="sub">${esc(u.roleName)}・${esc(traits)}</span>
      ${tags.length ? `<span class="tags">${tags.join('')}</span>` : ''}
    </span>
  </span>`;
}

// ---------- left panel ----------

function renderComponents() {
  $('#components').innerHTML = D.components
    .map(
      (c) => `<button class="comp" data-comp="${c.key}" title="加一個${esc(c.name)}">
        <img src="${img.comp(c)}" alt=""><span>${esc(c.name)}</span><b class="count" hidden></b>
      </button>`,
    )
    .join('');
}

function renderBag() {
  const n = countBy(state.bag);
  document.querySelectorAll('.comp').forEach((b) => {
    const k = n[b.dataset.comp] || 0;
    const badge = b.querySelector('.count');
    badge.hidden = !k;
    badge.textContent = k;
    b.classList.toggle('on', k > 0);
  });
  $('#bag').innerHTML = state.bag.length
    ? state.bag
        .map((k, i) => `<button class="bag-chip" data-remove="${i}" title="拿掉這個">${compIcon(C.get(k))}<span>${esc(C.get(k).name)}</span><span aria-hidden="true">×</span></button>`)
        .join('') + `<button class="link" data-clear>清空</button>`
    : `<span class="muted small">點上面的散件加進來，可以重複點</span>`;
  const tips = D.units
    .filter((u) => u.unlock?.rule?.type === 'componentOnRole' && state.bag.includes(u.unlock.rule.component))
    .map((u) => `小提醒：${esc(u.name)}的解鎖條件是「${esc(u.unlock.text)}」${u.unlock.level ? `（${u.unlock.level} 級）` : ''}`);
  $('#comp-tips').innerHTML = tips.join('<br>');
}

function itemRow(it) {
  return `<button class="item-row ${state.item === it.id ? 'on' : ''}" data-item="${it.id}">
    <img class="item-icon" src="${img.item(it)}" alt="">
    <span class="name">${esc(it.name)}</span>
    <span class="recipe">${it.components.map((k) => compIcon(C.get(k))).join('')}</span>
  </button>`;
}

function renderCraftable() {
  const list = craftable();
  $('#craftable').innerHTML = list.length ? list.map(itemRow).join('') : `<p class="muted small">放兩個散件，這裡就會出現能合的成裝</p>`;
}

function renderItemGrids() {
  const n = countBy(state.bag);
  const can = new Set(craftable().map((i) => i.id));
  const cell = (it) => {
    const near = state.bag.length && it.components.some((k) => n[k]);
    const cls = can.has(it.id) ? 'can' : near ? 'near' : state.bag.length ? 'far' : '';
    const recipe = it.components.map((k) => C.get(k).name).join('＋');
    return `<button class="item-cell ${cls} ${state.item === it.id ? 'on' : ''}" data-item="${it.id}" title="${esc(it.name)}（${esc(recipe)}）">
      <img src="${img.item(it)}" alt="${esc(it.name)}"></button>`;
  };
  $('#all-items').innerHTML = D.items.filter((i) => i.kind === 'normal').map(cell).join('');
  $('#other-items').innerHTML = D.items.filter((i) => i.kind !== 'normal').map(cell).join('');
}

// ---------- main view ----------

function itemHeader(it) {
  const groups = [3, 2, 1]
    .map((w) => ({
      w,
      roles: Object.entries(it.fit || {})
        .filter(([, x]) => x === w)
        .map(([r]) => (r === '*' ? '所有定位' : D.roles[r] || r)),
    }))
    .filter((g) => g.roles.length);
  const fx = it.effect || {};
  const fxNote = [fx.assumptions ? `估算假設：${fx.assumptions}` : '', fx.unmodeled?.length ? `沒算進去：${fx.unmodeled.join('、')}` : '']
    .filter(Boolean)
    .map((s) => `<span class="muted">${esc(s)}</span>`)
    .join('');
  return `<header class="item-head">
    <img class="big" src="${img.item(it)}" alt="">
    <div>
      <h2>${esc(it.name)}</h2>
      <div class="recipe-line">${it.components.map((k) => `<span class="recipe-part">${compIcon(C.get(k))}${esc(C.get(k).name)}</span>`).join('<span class="plus">＋</span>')}</div>
      ${it.text ? `<p class="item-text">${esc(it.text)} ${fxNote}</p>` : ''}
      ${groups.length ? `<div class="fit-roles">${groups.map((g) => `<span class="fit-group"><span class="fit fit${g.w}">${FIT[g.w]}</span>${g.roles.map(esc).join('、')}</span>`).join('')}</div>` : ''}
    </div>
  </header>`;
}

function starToggle(item) {
  const metric = metricOf(item.effect) === 'survival' ? '前排能撐幾秒' : '15 秒輸出';
  return `<div class="star-toggle">
    <span>強弱估算：比較每隻英雄拿這件裝的<b>${metric}</b>，以</span>
    ${[1, 2].map((s) => `<button class="${state.star === s ? 'on' : ''}" data-star="${s}">${s} 星</button>`).join('')}
    <span>計算</span>
  </div>`;
}

function bridgeChip(b, carry, item, table) {
  const tags = b.unit.unlock ? [`<span class="tag locked" title="${esc(b.unit.unlock.text)}">本身需解鎖</span>`] : [];
  tags.push(...b.shared.map((k) => traitTag(T.get(k))));
  if (b.unlock) tags.push(`<span class="tag counts">算${esc(carry.name)}解鎖</span>`);
  for (const text of sideUnlocks(b.unit)) tags.push(`<span class="tag bonus">${esc(text)}</span>`);
  return unitChip(b.unit, { fit: b.fit, tags, strength: strengthLine(b.unit, item, table.get(b.unit.id)) + real3Line(b.unit, item) });
}

function unlockBox(p, item) {
  const c = p.carry;
  const u = c.unlock;
  if (!u) return '';
  const rule = u.rule;
  let detail = '';
  if (rule?.type === 'distinctUnits') {
    const counted = uniqueById(p.bridges.filter((b) => b.unlock).map((b) => b.unit)).slice(0, 6);
    const short = Math.max(0, rule.count - counted.length);
    detail = `<p>這條路線上算數的：${counted.map((x) => esc(x.name)).join('、') || '（沒有）'}${short ? `，還差 ${short} 名` : '，人數夠了'}</p>`;
    if (p.helpers.length) {
      detail += `<p>不用拿這件裝、也算數的：${p.helpers
        .slice(0, 8)
        .map((x) => `${esc(x.name)}<span class="cost-inline c${x.cost}">${x.cost}</span>`)
        .join('、')}</p>`;
    }
    if (rule.perStar) detail += `<p class="muted">「不重複星等」推測是同一隻英雄的不同星級分開算。</p>`;
  } else if (rule?.type === 'itemHolder') {
    const cands = D.units.filter((x) => x.id !== c.id && x.cost <= 3 && fitOf(item, x) > 0 && x.traits.some((k) => rule.traits.includes(k)));
    detail = cands.length
      ? `<p>把這件裝給 ${cands.map((x) => esc(x.name)).join('、')}，再補到 ${rule.items} 件，就能順便解鎖${esc(c.name)}。</p>`
      : `<p>前中期能拿這件裝的英雄裡，沒有符合解鎖條件的。</p>`;
  } else if (rule?.type === 'starredHolder') {
    detail = `<p>要先把 ${rule.units.map((id) => esc(U.get(id).name)).join(' 或 ')} 升到 ${rule.star} 星${rule.items ? `，並拿 ${rule.items} 件裝` : ''}。</p>`;
  }
  return `<div class="unlock"><p><span class="lock">需解鎖</span>${u.level ? `${u.level} 級・` : ''}${esc(u.text)}</p>${detail}</div>`;
}

function pathCard(p, item, table) {
  const early = p.bridges.filter((b) => b.unit.cost <= 2).slice(0, 4);
  const mid = p.bridges.filter((b) => b.unit.cost === 3).slice(0, 3);
  const focus = state.focus === p.carry.id;
  return `<article class="path ${focus ? 'focus' : ''}">
    <div class="steps">
      <div class="step">
        <div class="step-label">前期<span>1–2 費・強到弱</span></div>
        ${early.length ? early.map((b) => bridgeChip(b, p.carry, item, table)).join('') : '<p class="muted small">沒有同羈絆的持有者，先給任何「可用」以上的英雄</p>'}
      </div>
      <div class="arrow" aria-hidden="true">→</div>
      <div class="step">
        <div class="step-label">中期<span>3 費・強到弱</span></div>
        ${mid.length ? mid.map((b) => bridgeChip(b, p.carry, item, table)).join('') : '<p class="muted small">沒有同羈絆的 3 費持有者</p>'}
      </div>
      <div class="arrow" aria-hidden="true">→</div>
      <div class="step carry">
        <div class="step-label">主 C</div>
        <button class="carry-btn" data-focus="${p.carry.id}" title="${focus ? '取消只看這條' : '下面只看這條路線'}">${unitChip(p.carry, { fit: p.carryFit, size: 'l', tags: p.carryFit === 0 ? [ruleOutTag(item, p.carry)] : [], strength: strengthLine(p.carry, item, table.get(p.carry.id)) + realLine(p.carry, item) })}</button>
        <div class="traits">${p.carry.traits.map((k) => traitTag(T.get(k), true)).join('')}</div>
      </div>
    </div>
    ${unlockBox(p, item)}
  </article>`;
}

function stageColumns(item, paths) {
  const nextOf = new Map();
  for (const p of paths) {
    for (const b of p.bridges) {
      if (!nextOf.has(b.unit.id)) nextOf.set(b.unit.id, []);
      nextOf.get(b.unit.id).push(p.carry);
    }
  }
  const focusPath = paths.find((p) => p.carry.id === state.focus);
  const inFocus = focusPath ? new Set([focusPath.carry.id, ...focusPath.bridges.map((b) => b.unit.id)]) : null;
  const table = strengthTable(item);
  const cols = STAGES.map((s) => {
    const late = s.key === 'late';
    const list = D.units.filter((u) => inStage(s, item, u)).sort(late ? byReal(table, item) : byStrength(table));
    const rows = list.map((u) => {
      const tags = [];
      if (!late && nextOf.has(u.id)) {
        tags.push(`<span class="tag next">可接 ${uniqueById(nextOf.get(u.id)).map((x) => esc(x.name)).join('、')}</span>`);
      }
      if (late && fitOf(item, u) === 0) {
        tags.push(ruleOutTag(item, u));
      }
      if (u.unlock) tags.push('<span class="tag locked">需解鎖</span>');
      const dim = inFocus && !inFocus.has(u.id) ? ' dim' : '';
      const extra = late ? realLine(u, item) : real3Line(u, item);
      const chip = unitChip(u, { fit: fitOf(item, u), tags, size: 's', strength: strengthLine(u, item, table.get(u.id), true) + extra });
      return `<div class="col-unit${dim}">${chip}${rateButton(u)}</div>`;
    });
    const sortNote = !late ? '由強到弱' : L ? '依比同費好多少，樣本少的在後，7 費排最後' : '由強到弱，7 費排最後';
    return `<div class="col"><h3>${s.label}<span>${s.hint}・${sortNote}</span></h3>${rows.join('') || '<p class="muted small">沒有</p>'}</div>`;
  });
  const note = focusPath
    ? `<p class="focus-note">只標出「${esc(focusPath.carry.name)}」這條路線上的英雄 <button class="link" data-focus="">顯示全部</button></p>`
    : '';
  return note + `<div class="cols">${cols.join('')}</div>`;
}

function howNote() {
  const o = DEFAULTS;
  return `<section class="block how">
    <h3>這頁怎麼算的</h3>
    <ul>
      <li><b>誰能拿</b>：看英雄定位（例如魔攻射手、物攻坦克）配哪類裝備。規則是自訂的：核心＞適合＞可用${LOCAL ? '，寫在 <code>data/curated/rules.json</code>' : ''}。</li>
      <li><b>怎麼串成路線</b>：前期、中期的持有者跟後期主 C 有共同羈絆，或算進主 C 的解鎖人數，就排進同一條路線。</li>
      <li><b>強弱怎麼估</b>：用這個版本的遊戲數值（各星級的血量、攻擊、攻速、魔力、技能數字）加上裝備效果，模擬一場 ${o.seconds} 秒的戰鬥，對手物防與魔防 ${o.targetArmor}。回魔照官方的定位規則：每次普攻坦克 ${o.manaPerAttack.Tank}、法師 ${o.manaPerAttack.Caster}（另外每秒 ${o.casterManaRegen}）、其他 ${o.manaPerAttack.default}，只有坦克被打會回魔；施放後短暫不回魔。射程 ${o.frontlineRange} 格以內算前排，會持續承受每秒 ${o.incomingDps} 的傷害，倒下就不再輸出。坦克裝比「能撐幾秒」，其他裝比 ${o.seconds} 秒輸出。長條是跟同一欄最強的相比；滑鼠停在長條上（手機用點的）可以看細項和技能原文。</li>
      <li><b>沒算進去</b>：羈絆效果、暈眩擊飛等控制、站位、隊友的加成和版本環境。所以這是「數值上誰比較會打」，不是勝率；標「?」的是技能比較難換算、可信度低的。</li>
      <li><b>我的評價</b>：在「每個階段誰能拿」按「評」可以標強或弱，強的排最前、弱的排最後，路線也一樣。評價是跟著英雄走的，對所有裝備都有效，${KEPT}。</li>
      ${
        L
          ? `<li><b>實戰數據</b>：用 Riot API 抓${esc(ladderScope())}。「實戰 4.3 名・比同費好 0.20・500 盤」（例子）是結算時這隻英雄身上有這件裝的盤面平均名次，以及它比同費用、也拿這件裝的英雄好多少。不直接比名次，是因為 5 費、7 費要打到後期才上得了場，拿什麼裝名次都好看。</li>
      <li><b>實戰怎麼排</b>：同費平均裡每隻英雄最多算 ${L.cap} 盤，免得被最常見的那隻主導。每一組都先往同費平均拉近 ${L.k} 盤（盤數越少拉得越多），「比同費好／差」就是拉近後的差距；差 ${COLOR_BAND} 名以上才上綠色或紅色。後期主 C 欄和路線依這個差距排；不到 ${MIN_REAL} 盤的標「樣本少」、排在樣本夠的後面，完全沒資料的再後面、依估算。7 費要先解鎖，排最後。規則外的英雄要占這件裝 1% 以上、而且不比同費平均差，才會出現在推薦路線。竊賊手套每回合給的隨機裝備不算。Riot 的對局資料沒有版本號，同一季的小改版會混在一起。</li>
      <li><b>前中期只顯示 3 星時的名次</b>：Riot API 只有結算盤面，看不到第 2、3 階段誰拿裝；1–3 費英雄結算時還拿著裝，看不出它當過渡強不強。「3 星時」只算已經升到 3 星的盤面，多半是重抽陣容最後的結果，會偏好看。過渡強弱還是看估算和你的評價。</li>`
          : `<li><b>沒有實戰數據</b>：這次只用數值估算。${LOCAL ? '有金鑰時跑 <code>scripts/riot_pull.py ladder</code> 和 <code>scripts/riot_stats.py</code>，就會加上台服高分局的平均名次。' : ''}前中期的過渡角色 Riot API 看不到（只有結算盤面）。</li>`
      }
    </ul>
  </section>`;
}

function ratingsBlock() {
  const total = Object.keys(state.ratings).length;
  if (!total) return '';
  const rated = D.units.filter((u) => state.ratings[u.id]);
  const stale = total - rated.length; // 改版後資料裡沒有的英雄
  const list = (kind) =>
    rated
      .filter((u) => state.ratings[u.id] === kind)
      .map((u) => esc(u.name))
      .join('、') || '（無）';
  // 不用 window.confirm：Artifact 的框架會擋掉，改成在頁面上再按一次確認
  const clear = state.confirmClear
    ? `<span class="confirm" role="group" aria-label="確認清除評價">清除全部 ${total} 筆評價？清除後無法復原。
        <button class="link danger" data-clear-ratings="yes">確定清除</button>
        <button class="link" data-clear-ratings="no">取消</button></span>`
    : `<button class="link" data-clear-ratings>全部清除</button>`;
  return `<section class="block ratings">
    <span><b>我的評價</b>　強：${list('strong')}　弱：${list('weak')}${stale ? `　另有 ${stale} 筆是目前資料沒有的英雄` : ''}${CAN_STORE ? '' : '　（這個瀏覽器存不了，重新整理就會不見）'}</span>
    ${clear}
  </section>`;
}

function normalView(item) {
  const paths = buildPaths(item);
  const table = strengthTable(item);
  const shown = paths.slice(0, 6);
  const more = paths.slice(6);
  return `${starToggle(item)}
    ${ratingsBlock()}
    ${realBlock(item)}
    <section class="block">
      <h3>推薦過渡路線 <small>前期持有者 → 中期 → 後期主 C；${L ? '主 C 依實戰排、前中期依估算由強到弱' : '每一欄由強到弱'}，7 費排最後，點主 C 可以只看那一條</small></h3>
      ${shown.length ? shown.map((p) => pathCard(p, item, table)).join('') : '<p class="muted">沒有適合拿這件裝的 4 費以上英雄。</p>'}
      ${more.length ? `<details class="more" ${state.moreOpen ? 'open' : ''}><summary>其他 ${more.length} 條路線</summary>${more.map((p) => pathCard(p, item, table)).join('')}</details>` : ''}
    </section>
    <section class="block">
      <h3>每個階段誰能拿 <small>按「評」標記你自己的判斷</small></h3>
      ${stageColumns(item, paths)}
    </section>
    ${howNote()}`;
}

function emblemView(item) {
  const t = T.get(item.trait);
  const owners = D.units.filter((u) => u.traits.includes(t.key));
  const unlockUsers = D.units.filter((u) => u.unlock?.rule?.traits?.includes(t.key));
  return `<section class="block">
      <h3>怎麼用</h3>
      <p>給一個本身沒有「${esc(t.name)}」的英雄，場上就多 1 名${esc(t.name)}。羈絆門檻：${t.breakpoints.join(' / ')}。</p>
    </section>
    ${
      unlockUsers.length
        ? `<section class="block"><h3>會用到${esc(t.name)}的解鎖條件</h3>
          ${unlockUsers.map((u) => `<div class="unlock-row">${unitChip(u, { size: 's' })}<span>${u.unlock.level ? `${u.unlock.level} 級・` : ''}${esc(u.unlock.text)}</span></div>`).join('')}
          <p class="muted small">戴徽章的英雄算不算進解鎖人數，遊戲說明沒有寫，需要實際測試。</p></section>`
        : ''
    }
    <section class="block">
      <h3>本身就有${esc(t.name)}的英雄</h3>
      <div class="chip-row">${owners.map((u) => unitChip(u, { size: 's' })).join('')}</div>
    </section>`;
}

function teamView() {
  return `<section class="block"><p>這是棋手道具，效果請看遊戲內說明。它不是給主 C 的輸出裝，這頁不推估持有者。</p></section>`;
}

function renderView() {
  const item = I.get(state.item);
  const view = $('#view');
  if (!item) {
    view.innerHTML = '<p class="placeholder">從左邊放散件，或直接點一件成裝。</p>';
    return;
  }
  const body = item.kind === 'normal' ? normalView(item) : item.kind === 'emblem' ? emblemView(item) : teamView(item);
  view.innerHTML = itemHeader(item) + body;
}

// ---------- state ----------

function render({ saveView = true } = {}) {
  $('#view').style.paddingTop = '';
  $('#view').style.paddingBottom = '';
  renderBag();
  renderCraftable();
  renderItemGrids();
  renderView();
  writeHash(saveView);
}

function writeHash(saveView = true) {
  const p = new URLSearchParams();
  if (state.bag.length) p.set('c', state.bag.join(','));
  if (state.item) p.set('i', state.item);
  if (state.focus) p.set('f', state.focus);
  if (state.star !== 2) p.set('s', String(state.star));
  const hash = '#' + p.toString();
  try {
    if (location.hash !== hash) history.replaceState(null, '', hash);
  } catch {
    // 有些嵌入框架不讓改網址：畫面照常，只是網址不會跟著變
  }
  if (!saveView) return; // 別的分頁改評價時的重畫，不要蓋掉那個分頁剛存的畫面
  try {
    localStorage.setItem(VIEW_KEY, hash);
  } catch {
    // 存不了就下次從預設畫面開始
  }
}

function savedView() {
  try {
    return localStorage.getItem(VIEW_KEY) || '';
  } catch {
    return '';
  }
}

// 網址的 # 後面有沒有這頁的狀態（外框自己加的錨點不算）
const hasViewState = (hash) => {
  const p = new URLSearchParams(hash.replace(/^#/, ''));
  return HASH_KEYS.some((k) => p.get(k)); // 要有值：#s、#c 這種錨點不算
};

function readHash(hash = location.hash) {
  const p = new URLSearchParams(hash.replace(/^#/, ''));
  state.bag = (p.get('c') || '')
    .split(',')
    .filter((k) => C.has(k))
    .slice(0, MAX_BAG);
  state.item = I.has(p.get('i')) ? p.get('i') : null;
  state.focus = U.has(p.get('f')) ? p.get('f') : null;
  state.star = p.get('s') === '1' ? 1 : 2;
}

function addComponent(key) {
  if (state.bag.length >= MAX_BAG) return;
  const before = new Set(craftable().map((i) => i.id));
  state.bag.push(key);
  const fresh = craftable().filter((i) => !before.has(i.id));
  if (fresh.length) {
    state.item = (fresh.find((i) => i.kind === 'normal') || fresh[0]).id;
    state.focus = null;
  }
}

const NEXT_RATING = { none: 'strong', strong: 'weak', weak: 'none' };

// 重畫之後把同一個「評」按鈕捲回原本的位置並保留焦點，連按時才會一直按到同一隻。
// 在頁面最上或最下捲不動時，暫時在上方或下方補空白（下次一般重畫會拿掉）。
function rerenderKeeping(rateId, top) {
  render();
  const view = $('#view');
  const again = () => document.querySelector(`.rate-btn[data-rate="${rateId}"]`);
  if (!again()) return;
  window.scrollBy(0, again().getBoundingClientRect().top - top);
  const left = again().getBoundingClientRect().top - top;
  if (Math.abs(left) > 1) {
    if (left < 0) view.style.paddingTop = `${-left}px`;
    else {
      view.style.paddingBottom = `${left}px`;
      window.scrollBy(0, left);
    }
  }
  again().focus({ preventScroll: true });
}

document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-comp],[data-item],[data-remove],[data-clear],[data-focus],[data-rate],[data-star],[data-clear-ratings]');
  if (!t) return;
  const d = t.dataset;
  if (d.clearRatings === undefined) state.confirmClear = false; // 按了別的就取消「確定清除？」
  if (d.rate) {
    const top = t.getBoundingClientRect().top;
    const next = NEXT_RATING[state.ratings[d.rate] || 'none'];
    if (next === 'none') delete state.ratings[d.rate];
    else state.ratings[d.rate] = next;
    saveRatings();
    rerenderKeeping(d.rate, top);
    return;
  }
  if (d.comp) addComponent(d.comp);
  else if (d.item) {
    if (d.item !== state.item) state.moreOpen = false;
    state.item = d.item;
    state.focus = null;
  } else if (d.remove !== undefined) state.bag.splice(Number(d.remove), 1);
  else if (d.clear !== undefined) state.bag = [];
  else if (d.focus !== undefined) state.focus = !d.focus || state.focus === d.focus ? null : d.focus;
  else if (d.star) state.star = d.star === '1' ? 1 : 2;
  else if (d.clearRatings !== undefined) {
    // 第一次按（沒有值）先問；「確定清除」才真的清掉；「取消」收回
    if (d.clearRatings === 'yes') {
      state.ratings = {};
      saveRatings();
    }
    state.confirmClear = d.clearRatings === '';
  }
  render();
  if (state.confirmClear) document.querySelector('[data-clear-ratings="no"]')?.focus({ preventScroll: true });
  else if (d.clearRatings === 'no') document.querySelector('[data-clear-ratings=""]')?.focus({ preventScroll: true });
  else if (d.clearRatings === 'yes') $('#view').focus({ preventScroll: true });
});

// Esc 取消「確定清除？」
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !state.confirmClear) return;
  state.confirmClear = false;
  render();
  document.querySelector('[data-clear-ratings=""]')?.focus({ preventScroll: true });
});

// 手機沒有「滑鼠停留」：點一下有說明的地方（長條、名次、羈絆、英雄），說明顯示在畫面下方，點別處就收起。
// 按鈕本身的動作照舊，不顯示說明。
const noHover = () => window.matchMedia?.('(hover: none)').matches ?? false;
document.addEventListener('click', (e) => {
  const tip = $('#tip');
  if (!tip || !noHover()) return;
  const el = e.target.closest('[title]');
  if (!el || !el.title || el.closest('button, a, summary, label, input, select, textarea')) {
    tip.hidden = true;
    return;
  }
  tip.textContent = el.title;
  tip.hidden = false;
});

// 記住「其他 N 條路線」有沒有展開，重畫時不要收起來
document.addEventListener(
  'toggle',
  (e) => {
    if (e.target.matches?.('details.more')) state.moreOpen = e.target.open;
  },
  true,
);

// 另一個分頁改了評價時同步；另一個分頁按了「鎖上」時，用加密資料的分頁也鎖起來
window.addEventListener('storage', (e) => {
  if (e.key === LOCK_SIGNAL) {
    if (usedLocked) location.reload();
    return;
  }
  if (e.key !== RATING_KEY) return;
  state.ratings = loadRatings(); // 停在密碼畫面時也要更新，解開後才不會用舊的評價蓋掉
  if (!D || !U) return;
  state.confirmClear = false;
  render({ saveView: false });
});

window.addEventListener('hashchange', () => {
  if (!D || !hasViewState(location.hash)) return;
  state.confirmClear = false;
  const before = state.item;
  readHash();
  if (state.item !== before) state.moreOpen = false;
  render();
});

// ---------- 資料與密碼 ----------
// 本機和私人 Artifact 有沒加密的 data/set19.json，直接用。
// 公開的 GitHub Pages 上沒有它（回 404），改用 data/locked.json（scripts/lock_site.mjs 加密），輸入密碼才解得開：
// PBKDF2-SHA256 從密碼導出金鑰，AES-GCM 解密。密碼本身不存；勾「記住這台裝置」時，localStorage 存的是導出的金鑰。
// 「檢查碼」是同一把金鑰加密的空內容，用來分辨「密碼錯」和「資料檔壞了」。
const LOCK_URL = 'data/locked.json';
const LOCK_AAD = new TextEncoder().encode('tft-locked/1'); // 要和 scripts/lock_site.mjs 一樣
const CHECK_AAD = new TextEncoder().encode('tft-check/1'); // 要和 scripts/lock_site.mjs 一樣
const KEY_STORE = 'tft-set19-key';
const LOCK_SIGNAL = 'tft-set19-lock'; // 按「鎖上」時寫入，通知其他分頁
let usedLocked = false; // 這個分頁用的是加密資料
let askedPassword = false; // 這次開啟有顯示密碼畫面

const unb64 = (text) => Uint8Array.from(atob(text), (ch) => ch.charCodeAt(0));
const b64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));

class BrokenData extends Error {}

// 回傳 { status, data }；status 0 是連不上，有 status 沒 data 是內容讀不懂
async function fetchJson(url) {
  let res;
  try {
    res = await fetch(url, { cache: 'no-cache' });
  } catch {
    return { status: 0 };
  }
  if (!res.ok) return { status: res.status };
  try {
    return { status: res.status, data: await res.json() };
  } catch {
    return { status: res.status, unreadable: true };
  }
}

const fetchProblem = (url, r) => `${url}${r.status === 0 ? ' 連不上' : r.unreadable ? ' 讀不懂' : ` 回應 HTTP ${r.status}`}`;

function validBundle(b) {
  try {
    return (
      b?.format === 'tft-locked' &&
      b.v === 1 &&
      b.kdf?.name === 'PBKDF2' &&
      b.kdf.hash === 'SHA-256' &&
      Number.isInteger(b.kdf.iterations) &&
      b.kdf.iterations >= 100000 &&
      unb64(b.kdf.salt).length >= 16 &&
      b.cipher?.name === 'AES-GCM' &&
      unb64(b.cipher.iv).length === 12 &&
      unb64(b.check?.iv).length === 12 &&
      unb64(b.check.tag).length === 16 &&
      unb64(b.data).length > 16
    );
  } catch {
    return false;
  }
}

async function loadData() {
  const open = await fetchJson('data/set19.json');
  if (open.data) {
    // 實戰數據是選配：沒有這個檔案，頁面照樣只用估算
    const ladder = await fetchJson(LADDER_URL);
    return { set19: open.data, ladder: ladder.data ?? null, locked: false };
  }
  // 只有「沒有這個檔案」才改用加密資料；其他錯誤（壞檔、連不上）照實說
  if (open.status !== 404) throw new Error(fetchProblem('data/set19.json', open));
  const locked = await fetchJson(LOCK_URL);
  if (locked.status === 404) throw new Error('找不到 data/set19.json，也找不到加密的 data/locked.json');
  if (!locked.data) throw new Error(`${fetchProblem(LOCK_URL, locked)}，請重新整理再試一次`);
  if (!validBundle(locked.data)) throw new Error('data/locked.json 的格式看不懂');
  if (!globalThis.crypto?.subtle) throw new Error('這個瀏覽器不能解密，請用 https 網址或新一點的瀏覽器打開');
  return { ...(await unlock(locked.data)), locked: true };
}

async function deriveKey(password, kdf) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password.normalize('NFC')), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: unb64(kdf.salt), iterations: kdf.iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    true, // 要能匯出，才能「記住這台裝置」
    ['decrypt'],
  );
}

async function keyMatches(bundle, key) {
  try {
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(bundle.check.iv), additionalData: CHECK_AAD }, key, unb64(bundle.check.tag));
    return true;
  } catch {
    return false;
  }
}

// 金鑰已經確認是對的；這裡再失敗就是資料檔壞了
async function openBundle(bundle, key) {
  let data;
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(bundle.cipher.iv), additionalData: LOCK_AAD }, key, unb64(bundle.data));
    data = JSON.parse(new TextDecoder().decode(plain));
  } catch {
    data = null;
  }
  if (!data?.set19?.units) throw new BrokenData('密碼對，但資料檔解不開（檔案可能壞了），要重新加密再推上去');
  return data;
}

function localStore() {
  try {
    return window.localStorage || null;
  } catch {
    return null; // 有些嵌入框架一碰就丟錯
  }
}

function forgetKey() {
  try {
    localStore()?.removeItem(KEY_STORE);
  } catch {
    // 存不了的環境本來就沒記
  }
}

// 只有勾「記住這台裝置」才存；沒勾就只在這次開啟有效，重新整理要再輸入
async function keepKey(bundle, key, remember) {
  try {
    if (!remember) return forgetKey();
    const value = JSON.stringify({ salt: bundle.kdf.salt, iterations: bundle.kdf.iterations, k: b64(await crypto.subtle.exportKey('raw', key)) });
    localStore()?.setItem(KEY_STORE, value);
  } catch {
    // 記不住不影響這次使用
  }
}

async function savedKey(bundle) {
  let saved = null;
  try {
    saved = JSON.parse(localStore()?.getItem(KEY_STORE) ?? 'null');
  } catch {
    saved = null;
  }
  if (!saved) return null;
  if (saved.salt !== bundle.kdf.salt || saved.iterations !== bundle.kdf.iterations || typeof saved.k !== 'string') {
    forgetKey(); // 換過密碼（或存的東西壞了）：舊金鑰沒用了，順手清掉
    return null;
  }
  try {
    return await crypto.subtle.importKey('raw', unb64(saved.k), 'AES-GCM', false, ['decrypt']);
  } catch {
    return null; // 存的東西壞了，當作沒存
  }
}

async function unlock(bundle) {
  const key = await savedKey(bundle);
  if (key) {
    if (await keyMatches(bundle, key)) return openBundle(bundle, key); // 金鑰對、資料壞：丟錯，不要忘記金鑰
    forgetKey(); // 對不上（例如換了密碼）：重新問
  }
  return askPassword(bundle);
}

function askPassword(bundle) {
  const form = $('#gate-form');
  const input = $('#gate-pass');
  const msg = $('#gate-msg');
  const button = form.querySelector('button[type="submit"]');
  const say = (text, isError = false) => {
    msg.textContent = text;
    msg.classList.toggle('err', isError);
    input.setAttribute('aria-invalid', String(isError));
  };
  // 鎖著的時候右上角不要寫「尚無對局數據」：資料在，只是還沒解開
  $('#badge').textContent = '私人頁面';
  $('#badge').title = '資料加密了，輸入密碼才看得到';
  askedPassword = true;
  document.body.classList.remove('loading');
  document.body.classList.add('gated');
  $('#gate').hidden = false;
  input.focus();
  return new Promise((resolve) => {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const password = input.value.trim(); // 和 lock_site.mjs 一樣，前後空白不算（從聊天複製常會多一格）
      if (button.disabled) return;
      if (!password) {
        say('請輸入密碼。', true);
        input.focus();
        return;
      }
      button.disabled = true;
      say('解鎖中…');
      try {
        const key = await deriveKey(password, bundle.kdf);
        if (!(await keyMatches(bundle, key))) {
          say('密碼不對，再試一次。', true);
          button.disabled = false;
          input.select();
          return;
        }
        const data = await openBundle(bundle, key);
        await keepKey(bundle, key, $('#gate-remember').checked);
        input.value = '';
        say('');
        $('#gate').hidden = true;
        document.body.classList.remove('gated');
        resolve(data);
      } catch (err) {
        say(err instanceof BrokenData ? err.message : `解不開：${err?.message || err}`, true);
        button.disabled = false;
      }
    });
  });
}

function showLockOut() {
  $('#gate-out-row').hidden = false;
  $('#gate-out').addEventListener('click', () => {
    forgetKey();
    try {
      localStore()?.setItem(LOCK_SIGNAL, String(Date.now())); // 讓其他分頁也鎖起來
    } catch {
      // 通知不了就只鎖這個分頁
    }
    location.reload();
  });
}

function showLoadError(err) {
  const boot = $('#boot');
  boot.textContent = `讀不到網站資料：${err.message}。` + (LOCAL ? '在本機要先跑 scripts/build_set19.py，並用本機伺服器開這個頁面。' : '');
  boot.classList.add('err');
  $('#badge').textContent = '讀不到資料';
  $('#badge').title = '';
  $('#gate').hidden = true;
  document.body.classList.remove('gated');
  document.body.classList.add('loading');
}

async function init() {
  let data;
  try {
    data = await loadData();
  } catch (err) {
    showLoadError(err);
    return;
  }
  D = data.set19;
  L = data.ladder;
  if (!L?.matches || !L.items) L = null;
  usedLocked = data.locked;
  if (data.locked) showLockOut();
  U = new Map(D.units.map((u) => [u.id, u]));
  T = new Map(D.traits.map((t) => [t.key, t]));
  I = new Map(D.items.map((i) => [i.id, i]));
  C = new Map(D.components.map((c) => [c.key, c]));
  $('#meta').textContent = `TFT 第 ${D.set} 季・${D.patch} 版・Data Dragon ${D.ddragon}`;
  $('#sources').textContent =
    `資料：英雄名稱、費用、圖示、解鎖條件來自 Riot Data Dragon ${D.ddragon}；羈絆、定位、合成公式、基礎數值與技能說明整理自 lolchess 頁面上的遊戲資料（${D.patch}，只取遊戲數值，不取統計）；「誰能拿哪件裝」與技能、裝備的換算方式是自訂規則。建置日期 ${D.builtAt}。` +
    (L ? `實戰名次來自 Riot API：${ladderScope()}的結算盤面，不含玩家名稱；統計日期 ${L.generated}。` : '');
  const badge = $('#badge');
  badge.textContent = L ? '數值估算＋台服高分局實戰' : '數值估算・尚無對局數據';
  badge.title = L ? `強弱用這個版本的遊戲數值估算；後期主 C 另外看${ladderScope()}的結算名次` : '強弱用這個版本的遊戲數值估算，還沒有用到任何對局數據';
  renderComponents();
  // 網址有帶狀態就照網址，沒有就接著上次看的（Artifact 的網址不會帶這些參數）
  readHash(hasViewState(location.hash) ? location.hash : savedView());
  if (!state.bag.length && !state.item) {
    state.bag = ['NeedlesslyLargeRod', 'RecurveBow'];
    state.item = 'DA_GuinsoosRageblade';
  }
  state.ratings = loadRatings(); // 停在密碼畫面的時候，其他分頁可能改過
  document.body.classList.remove('loading');
  render();
  if (askedPassword) $('#view').focus({ preventScroll: true }); // 解鎖後焦點移到內容，不要掉回頁首
}

init();
