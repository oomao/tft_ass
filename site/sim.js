// 戰鬥估算：一隻英雄拿著裝備，對標準對手打一場 15 秒的戰鬥，估計能造成多少傷害；
// 站前排的話，另外估計在固定的承受傷害下能撐幾秒。
// 只用遊戲數值（基礎數值、技能數字、裝備效果），不用對局數據。所有假設都集中在 DEFAULTS。
// 純函式，不碰畫面，可以用 node 直接測（scripts/check_sim.mjs）。

export const DEFAULTS = {
  seconds: 15, // 計算輸出的戰鬥長度（秒）
  maxSeconds: 120, // 計算「能撐幾秒」的上限（只是坦度的比較尺，輸出仍只算前 15 秒）
  dt: 0.05,
  firstAttack: 0.5, // 開戰到第一次普攻
  enemies: 5,
  targetArmor: 40,
  targetMR: 40,
  targetHP: 1300, // 「目標最大生命 %」類傷害用
  // 魔力規則（第 15 季 15.1 起的官方規則，第 19 季未再重述）：每次普攻的魔力依定位，法師另外每秒 +2，
  // 只有坦克會因承受傷害回魔；超過上限的魔力施放後保留；施放後約 1 秒、以及自身技能護盾存在時不回魔。
  manaPerAttack: { Tank: 5, Caster: 7, default: 10 },
  casterManaRegen: 2,
  damageManaFamilies: ['Tank'],
  keepOverflowMana: true,
  castManaLock: 1,
  shieldManaLock: true,
  manaLockDuringBuff: true, // 施放後的強化普攻、限時自身增益期間不回魔（推定，避免一直連續施放）
  critChance: 0.25,
  critDamage: 1.4,
  precisionCritDamage: 0.1, // 第二個以上的「精準」來源，每個 +10% 暴擊傷害
  asCap: 5,
  frontlineRange: 2, // 射程 ≤ 2 視為前排：開戰就承受傷害；「2 格內」的裝備效果也只算給前排
  incomingDps: 250, // 前排每秒承受的傷害（減免前），一半物理一半魔法
  incomingHitsPerSec: 2, // 前排每秒被打幾下（固定值減傷、反傷用）
  autoShare: 0.5, // 承受的傷害有多少是普攻
  manaFromDamagePre: 0.01, // 坦克承受傷害轉魔力：減免前傷害的比例（社群 wiki 數字，官方未公布）
  manaFromDamagePost: 0.03, // 坦克承受傷害轉魔力：減免後傷害的比例
  enemyCastEvery: 6, // Ionic Spark：附近敵軍幾秒施放一次
  enemyCastMana: 70, // Ionic Spark：敵軍每次施放消耗的魔力
};

const EPS = 1e-9;
const FRONT_FAMILIES = ['Tank', 'Fighter'];

export const familyOf = (unit) => (unit.role || '').replace(/^(AP|AD|H)/, '');

export function metricOf(item) {
  return item?.category === 'defense' ? 'survival' : 'damage';
}

function emptyItems() {
  return {
    ad: 0, ap: 0, as: 0, crit: 0, amp: 0, omnivamp: 0, durability: 0, hp: 0, ar: 0, mr: 0, manaRegen: 0,
    hpPct: 0, adMult: 0, apMult: 0, asPerSecond: 0, startMana: 0, manaPerAttack: 0, manaGainMult: 0,
    precision: 0, armorShred: 0, mrShred: 0, burn: [], ampVsTanks: 0, shieldStart: [], shieldHealAmp: 0,
    thresholds: [], kraken: null, titans: null, archangel: null, flail: null, hoj: null, steadfast: null,
    regenPctMax: 0, regenPctMissing: 0, autoReduce: 0, thorns: null, resistPerAttacker: null, resistFor: null,
    enemyCast: 0, unmodeled: [],
  };
}

// 把裝備加總成一份。頁面一次只算一件；同一種有狀態的效果（海妖、泰坦等）重複時只保留一個。
// roleStats（適性神盔）依英雄定位決定；寫了 aura 的「2 格內」效果只算給前排持有者。
export function combineItems(items, unit, nearRange = DEFAULTS.frontlineRange) {
  const I = emptyItems();
  const front = FRONT_FAMILIES.includes(familyOf(unit));
  const near = (unit.stats?.rng ?? unit.range ?? 1) <= nearRange;
  const addStats = (st = {}) => {
    for (const [k, v] of Object.entries(st)) if (k in I && typeof I[k] === 'number') I[k] += v;
  };
  for (const it of items) {
    if (!it) continue;
    addStats(it.stats);
    for (const e of it.effects || []) {
      switch (e.kind) {
        case 'adMult': I.adMult += e.value; break;
        case 'apMult': I.apMult += e.value; break;
        case 'asPerSecond': I.asPerSecond += e.value; break;
        case 'startMana': I.startMana += e.value; break;
        case 'manaPerAttack': I.manaPerAttack += e.value; break;
        case 'manaGainMult': I.manaGainMult += e.value; break;
        case 'precision': I.precision += 1; break;
        case 'shred':
          if (e.aura && !near) break;
          I.armorShred = Math.max(I.armorShred, e.armor || 0);
          I.mrShred = Math.max(I.mrShred, e.mr || 0);
          break;
        case 'burn':
          if (!(e.aura && !near)) I.burn.push(e);
          break;
        case 'ampVsTanks': I.ampVsTanks += e.value * (e.share ?? 0.5); break;
        case 'shieldStart': I.shieldStart.push(e); break;
        case 'shieldHealAmp': I.shieldHealAmp += e.value; break;
        case 'shieldAt': case 'healAt': I.thresholds.push(e); break;
        case 'adPerAttack': I.kraken = e; break;
        case 'titans': I.titans = e; break;
        case 'apEvery': I.archangel = e; break;
        case 'flailAmp': I.flail = e; break;
        case 'hoj': I.hoj = e; break;
        case 'durabilityHp': I.steadfast = e; break;
        case 'regenPctMax': I.regenPctMax += e.value / (e.every || 1); break;
        case 'regenPctMissing': I.regenPctMissing += e.value; break;
        case 'hpPct': I.hpPct += e.value; break;
        case 'autoReduce': I.autoReduce += e.value; break;
        case 'thorns': I.thorns = e; break;
        case 'resistPerAttacker': I.resistPerAttacker = e; break;
        case 'resistFor': I.resistFor = e; break;
        case 'enemyCastDamage': I.enemyCast += e.pctMana; break;
        case 'roleStats': addStats(front ? e.frontline : e.other); break;
        default: I.unmodeled.push(e.kind);
      }
    }
    for (const u of it.unmodeled || []) I.unmodeled.push(u);
  }
  return I;
}

// 主函式。unit 需要 stats（hp/ad 每星級、as、ar、mr、rng、mana）與 ability（結構化技能，見 data/curated/abilities.json）。
export function simulate(unit, star, items = [], opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const s = Math.max(0, Math.min(2, star - 1));
  const st = unit.stats;
  const ab = unit.ability || { trigger: 'none', onCast: [], passive: [] };
  const I = combineItems(items, unit, o.frontlineRange);
  const frontline = st.rng <= o.frontlineRange;
  const family = familyOf(unit);
  const manaPerAttack = o.manaPerAttack[family] ?? o.manaPerAttack.default;
  const roleManaRegen = family === 'Caster' ? o.casterManaRegen : 0;
  const damageMana = o.damageManaFamilies.includes(family);
  const end = frontline ? o.maxSeconds : o.seconds;
  const dt = o.dt;
  const val = (x) => (Array.isArray(x) ? x[s] ?? 0 : typeof x === 'number' ? x : 0); // 每星級陣列或單一數字
  const ticksOf = (seconds) => Math.max(1, Math.round(seconds / dt));
  const inWindow = () => t < o.seconds - EPS;

  const baseHP = st.hp[s];
  let maxHP = (baseHP + I.hp) * (1 + I.hpPct);
  let hp = maxHP;
  const baseAD = st.ad[s];
  const canAttack = baseAD > 0;
  const maxMana = st.mana[1];
  let mana = st.mana[0] + I.startMana * (1 + I.manaGainMult);

  let t = 0;
  let nextAttack = o.firstAttack;
  let lockUntil = 0; // 施放動作中，不能普攻
  let manaLockUntil = 0; // 不能回魔
  let nextInterval = ab.trigger === 'interval' ? ab.n || 4 : Infinity;
  let attacks = 0;
  let casts = 0;
  let castsInWindow = 0;
  let firstCast = null;
  let dead = false;
  let survival = null;
  let ccSeconds = 0;

  const dmg = { auto: 0, ability: 0, onhit: 0, item: 0 };
  const buffs = []; // { stat, value, until, src }
  const onHits = []; // { e, until, src }
  let auras = []; // { e, ticks, src }：ticks 是剩幾格，Infinity 表示到戰鬥結束
  let dots = []; // { perTick, ticks, dtype, pen }
  let hots = []; // { perTick, ticks }
  let shields = []; // { amount, until, decay, self }
  let empowers = []; // { e, left, src }：left 是剩幾次強化普攻，Infinity 表示到戰鬥結束
  let krakenStacks = 0;
  let titansStacks = 0;
  let titansHpDone = false;
  let archangelStacks = 0;
  let thornsReady = 0;
  let extraOmnivamp = 0;
  const fired = new Set();
  let flatDr = 0;
  let convert = 0;
  const attackHeals = [];
  let cur = null;

  const live = (x) => x.until > t + EPS;
  const buffSum = (stat) => buffs.reduce((a, b) => (b.stat === stat && live(b) ? a + b.value : a), 0);
  const hpRatio = () => (maxHP > 0 ? hp / maxHP : 0);
  const finiteEmpower = () => empowers.some((x) => x.left > 0 && x.left !== Infinity);

  function mults() {
    const hoj = I.hoj;
    const hojStat = hoj ? (hpRatio() > 0.5 ? 2 : 1) : 0;
    let adB = I.ad + buffSum('AD') + (I.kraken ? krakenStacks * I.kraken.value : 0) + (I.titans ? titansStacks * I.titans.value : 0) + (hoj ? hoj.ad * hojStat : 0);
    const apB = I.ap + buffSum('AP') + (I.archangel ? archangelStacks * I.archangel.value : 0) + (I.titans ? titansStacks * I.titans.value : 0) + (hoj ? hoj.ap * hojStat : 0);
    const empowerAS = empowers.reduce((m, x) => (x.left > 0 ? Math.max(m, x.e.asBonus || 0) : m), 0);
    let asB = I.as + I.asPerSecond * t + buffSum('AS') + (I.kraken && krakenStacks >= I.kraken.max ? I.kraken.asAtMax || 0 : 0) + empowerAS;
    if (convert > 0) {
      adB += convert * asB;
      asB = 0;
    }
    const as = Math.min(o.asCap, st.as * (1 + asB));
    const crit = Math.min(1, o.critChance + I.crit + buffSum('crit'));
    const critDmg = o.critDamage + (I.precision > 1 ? (I.precision - 1) * o.precisionCritDamage : 0);
    const flail = I.flail ? Math.min(I.flail.max, as * crit * (I.flail.duration || 5)) * I.flail.value : 0;
    const amp = I.amp + buffSum('amp') + I.ampVsTanks + flail;
    const omni = I.omnivamp + buffSum('omnivamp') + extraOmnivamp + (hoj ? hoj.omnivamp * (hpRatio() > 0.5 ? 1 : 2) : 0);
    return { adMult: (1 + adB) * (1 + I.adMult), apMult: (1 + apB) * (1 + I.apMult), as, crit, critDmg, amp, omni };
  }

  const armorNow = () =>
    st.ar + I.ar + (I.resistPerAttacker && frontline ? I.resistPerAttacker.ar * I.resistPerAttacker.attackers : 0) + (I.resistFor && t < I.resistFor.duration ? I.resistFor.ar : 0);
  const mrNow = () =>
    st.mr + I.mr + (I.resistPerAttacker && frontline ? I.resistPerAttacker.mr * I.resistPerAttacker.attackers : 0) + (I.resistFor && t < I.resistFor.duration ? I.resistFor.mr : 0);

  function scaleMult(scale) {
    switch (scale) {
      case 'AD': return cur.adMult;
      case 'AP': return cur.apMult;
      case 'HP': return maxHP / baseHP;
      case 'ARMR': return (armorNow() + mrNow()) / (st.ar + st.mr || 1);
      case 'ADorAP': return Math.max(cur.adMult, cur.apMult);
      default: return 1;
    }
  }

  function mitigation(dtype, pen = 0) {
    if (dtype === 'true') return 1;
    const phys = dtype === 'physical';
    const res = (phys ? o.targetArmor : o.targetMR) * (1 - (phys ? I.armorShred : I.mrShred)) * (1 - (pen || 0));
    return 100 / (100 + res);
  }

  function heal(x) {
    if (dead || !(x > 0)) return;
    hp = Math.min(maxHP, hp + x * (1 + I.shieldHealAmp));
  }

  // 傷害只算 15 秒內的；全能吸血的回血不管時間都算（前排要撐到 30 秒）
  function deal(amount, dtype, part, canCrit, pen) {
    if (dead || !(amount > 0)) return;
    let x = amount * mitigation(dtype || 'magic', pen) * (1 + cur.amp);
    if (canCrit) x *= 1 + cur.crit * (cur.critDmg - 1);
    if (inWindow()) dmg[part] += x;
    if (cur.omni > 0) heal(x * cur.omni);
  }

  // 一次效果的總量（還沒算減免）
  function effectTotal(e) {
    const per = (val(e.v) + val(e.pctMaxHp) * o.targetHP) * scaleMult(e.scale);
    const hits = e.hitsPerAS ? e.hitsPerAS * cur.as : e.hits ?? 1;
    const targets = e.split ? 1 : Math.min(e.targets ?? 1, o.enemies);
    return per * hits * targets;
  }

  function pushTimed(list, entry, stacks) {
    if (!stacks) {
      const i = list.findIndex((x) => x.src === entry.src);
      if (i >= 0) list.splice(i, 1);
    }
    list.push(entry);
  }

  function addShield(amount, duration, decay, self = false) {
    if (!(amount > 0)) return;
    const dur = duration || 4;
    const amt = amount * (1 + I.shieldHealAmp);
    shields.push({ amount: amt, until: t + dur, decay: decay ? amt / dur : 0, self });
  }

  function addTitans(n) {
    titansStacks = Math.min(I.titans.max, titansStacks + n);
    if (!titansHpDone && I.titans.hpPctAtMax && titansStacks >= I.titans.max - EPS) {
      titansHpDone = true;
      const add = maxHP * I.titans.hpPctAtMax;
      maxHP += add;
      hp += add;
    }
  }

  function applyEffect(e) {
    const until = e.untilEnd ? Infinity : t + (e.duration || 0);
    switch (e.kind) {
      case 'damage': {
        const total = effectTotal(e);
        if (e.duration > 0) {
          const n = ticksOf(e.duration);
          if (!e.stacks) dots = dots.filter((d) => d.src !== e); // 不疊加的持續傷害：重新施放時刷新
          dots.push({ perTick: total / n, ticks: n, dtype: e.dtype, pen: e.pen, src: e });
        } else deal(total, e.dtype, 'ability', I.precision > 0, e.pen);
        break;
      }
      case 'onHit':
        pushTimed(onHits, { e, until, src: e }, e.stacks);
        break;
      case 'buff':
        pushTimed(buffs, { stat: e.stat, value: val(e.v) * scaleMult(e.scale), until, src: e }, e.stacks);
        break;
      case 'aura':
        pushTimed(auras, { e, ticks: e.untilEnd ? Infinity : ticksOf(e.duration || 0), src: e }, e.stacks);
        break;
      case 'shield':
        addShield(val(e.v) * scaleMult(e.scale) * (e.hits ?? 1), e.duration || 4, false, true);
        break;
      case 'heal': {
        const x = val(e.v) * scaleMult(e.scale) * (e.hits ?? 1);
        if (e.duration > 0) {
          const n = ticksOf(e.duration);
          hots.push({ perTick: x / n, ticks: n });
        } else heal(x);
        break;
      }
      case 'maxHp': {
        const x = val(e.v) * scaleMult(e.scale);
        maxHP += x;
        hp += x;
        break;
      }
      case 'dr':
        pushTimed(buffs, { stat: e.flat ? 'flatDr' : 'durability', value: val(e.v) * scaleMult(e.scale), until, src: e }, e.stacks);
        break;
      case 'cc':
        if (inWindow()) ccSeconds += val(e.v) * Math.min(e.targets ?? 1, o.enemies);
        break;
      default:
        break;
    }
  }

  // 施放：照技能說明的順序套用效果；每個非傷害效果套完就重算倍率，後面的效果才看得到前面的增益
  function cast() {
    casts += 1;
    if (inWindow()) castsInWindow += 1;
    if (firstCast === null) firstCast = t;
    const picked = (ab.onCast || []).filter(
      (e) => !(e.nth && casts % e.nth !== 0) && !(e.when === 'first' && casts !== 1) && !(e.when === 'later' && casts === 1),
    );
    for (const e of picked) {
      if (e.kind === 'empower') {
        if (!e.stacks) empowers = empowers.filter((x) => x.src !== e);
        empowers.push({ e, src: e, left: e.untilEnd ? Infinity : e.attacks || 1 });
      } else applyEffect(e);
      if (e.kind !== 'damage') cur = mults();
      if (o.manaLockDuringBuff && ['buff', 'onHit', 'dr'].includes(e.kind) && !e.untilEnd && e.duration > 0) {
        manaLockUntil = Math.max(manaLockUntil, t + e.duration);
      }
    }
    if (ab.trigger === 'mana') {
      mana = o.keepOverflowMana ? Math.min(Math.max(0, mana - maxMana), maxMana) : 0;
      manaLockUntil = Math.max(manaLockUntil, t + o.castManaLock);
    }
    const lock = ab.lock ?? 0.5;
    if (ab.trigger !== 'attacks' && lock > 0) {
      lockUntil = t + lock;
      nextAttack = Math.max(nextAttack, lockUntil);
    }
  }

  // 所有回魔來源共用同一套鎖：施放動作中、施放後的鎖定時間、強化普攻與限時增益期間、自身技能護盾存在時
  function gainMana(x) {
    if (ab.trigger !== 'mana' || !(maxMana > 0)) return;
    if (t < lockUntil - EPS || t < manaLockUntil - EPS) return;
    if (o.manaLockDuringBuff && finiteEmpower()) return;
    if (o.shieldManaLock && shields.some((sh) => sh.self && sh.amount > 0 && live(sh))) return;
    mana += x * (1 + I.manaGainMult);
  }

  function doAttack() {
    attacks += 1;
    const lockedByEmpower = o.manaLockDuringBuff && finiteEmpower();
    let normal = true;
    if (ab.trigger === 'attacks' && ab.n && attacks % ab.n === 0) {
      cast();
      if (ab.replacesAttack) normal = false;
    }
    const active = empowers.filter((x) => x.left > 0);
    if (active.length) {
      for (const x of active) {
        deal(effectTotal(x.e), x.e.dtype || 'physical', 'ability', I.precision > 0, x.e.pen);
        if (x.e.replace) normal = false;
        x.left -= 1;
      }
      empowers = empowers.filter((x) => x.left > 0);
      cur = mults();
    }
    if (normal) deal(baseAD * cur.adMult, 'physical', 'auto', true, 0);
    for (const h of onHits) {
      if (!live(h) || attacks % (h.e.every || 1) !== 0) continue;
      deal(effectTotal(h.e), h.e.dtype || 'magic', 'onhit', I.precision > 0, h.e.pen);
    }
    for (const e of attackHeals) if (attacks % (e.every || 1) === 0) heal(val(e.v) * scaleMult(e.scale) * (e.hits ?? 1));
    if (I.kraken) krakenStacks = Math.min(I.kraken.max, krakenStacks + 1);
    if (I.titans) addTitans(1);
    if (!lockedByEmpower) gainMana(manaPerAttack + I.manaPerAttack);
  }

  function takeDamage() {
    const pre = o.incomingDps * dt;
    const physPre = pre * 0.5;
    const magPre = pre - physPre;
    let post = physPre * (100 / (100 + armorNow())) + magPre * (100 / (100 + mrNow()));
    post *= 1 - I.autoReduce * o.autoShare;
    // 續戰力（減傷 %）各來源相乘：承受傷害 × Π(1 − 各來源)（19.1 官方說明）
    const steadfast = I.steadfast ? (hpRatio() > I.steadfast.threshold ? I.steadfast.above : I.steadfast.below) : 0;
    let keep = (1 - I.durability) * (1 - steadfast);
    for (const b of buffs) if (b.stat === 'durability' && live(b)) keep *= 1 - Math.min(0.95, b.value);
    post *= keep;
    post = Math.max(0, post - (flatDr + buffSum('flatDr')) * o.incomingHitsPerSec * dt);
    if (damageMana) gainMana(pre * o.manaFromDamagePre + post * o.manaFromDamagePost);
    if (I.titans) addTitans(o.incomingHitsPerSec * dt);
    if (I.thorns && t + EPS >= thornsReady) {
      deal(I.thorns.damage * (I.thorns.targets || 1), I.thorns.dtype || 'magic', 'item', false, 0);
      thornsReady = t + (I.thorns.cooldown || 2);
    }
    for (const sh of shields) {
      if (post <= 0) break;
      const take = Math.min(sh.amount, post);
      sh.amount -= take;
      post -= take;
    }
    const before = hpRatio();
    hp -= post;
    const after = hpRatio();
    I.thresholds.forEach((e, idx) => {
      if (fired.has(idx) || !(before > e.threshold && after <= e.threshold)) return;
      fired.add(idx);
      if (e.kind === 'shieldAt') {
        addShield(maxHP * e.pctMaxHp, e.duration || 4, e.decay);
        if (e.omnivamp) extraOmnivamp += e.omnivamp;
        if (e.mana) gainMana(e.mana);
      } else if (e.kind === 'healAt') {
        heal((maxHP - hp) * e.pctMissing);
      }
    });
    if (hp <= 0) {
      dead = true;
      survival = t;
    }
  }

  // 被動效果：戰鬥開始就生效；有寫 duration 的（例如開場 15 秒）時間到就結束
  cur = mults();
  for (const e of ab.passive || []) {
    const until = !e.untilEnd && e.duration > 0 ? e.duration : Infinity;
    if (e.kind === 'onHit') onHits.push({ e, until, src: e });
    else if (e.kind === 'aura') auras.push({ e, ticks: until === Infinity ? Infinity : ticksOf(until), src: e });
    else if (e.kind === 'heal' && e.every) attackHeals.push(e);
    else if (e.kind === 'convertAS') convert = val(e.v);
    else if (e.kind === 'dr' && e.flat) flatDr += val(e.v) * scaleMult(e.scale);
    else if (e.kind === 'buff' || e.kind === 'dr') buffs.push({ stat: e.kind === 'dr' ? 'durability' : e.stat, value: val(e.v) * scaleMult(e.scale), until, src: e });
    else if (e.kind === 'maxHp') {
      maxHP += val(e.v) * scaleMult(e.scale);
      hp = maxHP;
    } else if (e.kind === 'shield') addShield(val(e.v) * scaleMult(e.scale) * (e.hits ?? 1), e.duration || 4, false, true);
  }
  for (const e of I.shieldStart) addShield(maxHP * e.pctMaxHp, e.duration || 8);

  // 燃燒不疊加：取最強的一個來源（比例 × 燒到幾名）
  const burnPerSec = I.burn.length ? Math.max(...I.burn.map((e) => e.pct * (e.targets || 1))) * o.targetHP : 0;
  const enemyCastPerSec = I.enemyCast ? (I.enemyCast * o.enemyCastMana * (frontline ? 2 : 0.5)) / o.enemyCastEvery : 0;

  for (let i = 0; ; i += 1) {
    t = i * dt;
    if (dead || t >= end - EPS) break;
    cur = mults();
    const engaged = t + EPS >= o.firstAttack;
    for (const d of dots) {
      deal(d.perTick, d.dtype, 'ability', I.precision > 0, d.pen);
      d.ticks -= 1;
    }
    for (const a of auras) {
      if (!engaged) continue;
      deal(effectTotal(a.e) * dt, a.e.dtype || 'magic', 'ability', false, a.e.pen);
      a.ticks -= 1;
    }
    for (const h of hots) {
      heal(h.perTick);
      h.ticks -= 1;
    }
    dots = dots.filter((d) => d.ticks > 0);
    auras = auras.filter((a) => a.ticks > 0);
    hots = hots.filter((h) => h.ticks > 0);
    if (engaged && burnPerSec) deal(burnPerSec * dt, 'true', 'item', false, 0);
    if (engaged && enemyCastPerSec) deal(enemyCastPerSec * dt, 'magic', 'item', false, 0);
    gainMana((I.manaRegen + roleManaRegen) * dt);
    if (I.archangel && t + EPS >= (archangelStacks + 1) * I.archangel.every) archangelStacks += 1;
    if (ab.trigger === 'interval' && t + EPS >= nextInterval) {
      cast();
      nextInterval += ab.n || 4;
    }
    if (ab.trigger === 'mana' && maxMana > 0 && mana >= maxMana - EPS && t + EPS >= lockUntil) cast();
    if (canAttack && t + EPS >= nextAttack && t + EPS >= lockUntil) {
      doAttack();
      nextAttack += 1 / cur.as; // 保留零頭，攻擊間隔不會被時間格吃掉
    }
    if (I.regenPctMax) heal(maxHP * I.regenPctMax * dt);
    if (I.regenPctMissing) heal((maxHP - hp) * I.regenPctMissing * dt);
    if (frontline) takeDamage();
    for (const sh of shields) if (sh.decay) sh.amount = Math.max(0, sh.amount - sh.decay * dt);
    shields = shields.filter((sh) => live(sh) && sh.amount > 0);
  }

  const damage = dmg.auto + dmg.ability + dmg.onhit + dmg.item;
  return {
    damage,
    parts: dmg,
    casts: castsInWindow,
    firstCast: firstCast !== null && firstCast < o.seconds ? firstCast : null,
    frontline,
    survival: frontline ? (dead ? survival : o.maxSeconds) : null,
    survivedCap: frontline && !dead,
    hpLeft: dead ? 0 : Math.max(0, hp) / maxHP, // 撐到上限時還剩多少血，用來分高下
    maxHP,
    ccSeconds,
    modeled: Boolean(unit.ability),
    confidence: unit.ability?.confidence || 'none',
    unmodeledItems: I.unmodeled,
  };
}
