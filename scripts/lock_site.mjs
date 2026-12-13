// 把網站資料加密成 site/data/locked.json，公開的 GitHub Pages 只放這份，要密碼才看得到。
//
// 用法（在專案資料夾）：
//   node scripts/lock_site.mjs
//
// 讀 config/site_password.txt（一行，存成 UTF-8；前後空白不算；不會推上 GitHub）、site/data/set19.json，
// 有 site/data/ladder_tw2.json 的話一起包進去。
// 加密：PBKDF2-SHA256 從密碼導出 256 位元金鑰，再用 AES-GCM 加密；site/app.js 在瀏覽器裡用同樣的方式解開。
// 另外存一個「檢查碼」（同一把金鑰加密的空內容），瀏覽器先用它分辨「密碼錯」和「資料檔壞了」。
// 密碼沒變時沿用上一份的 salt，瀏覽器「記住這台裝置」存的金鑰在資料更新後照樣能用；IV 每次都換新的。
import { readFile, writeFile, rename } from 'node:fs/promises';
import { webcrypto } from 'node:crypto';

const { subtle } = webcrypto;
const randomBytes = (n) => webcrypto.getRandomValues(new Uint8Array(n));
const PASSWORD_FILE = 'config/site_password.txt';
const SET19 = 'site/data/set19.json';
const LADDER = 'site/data/ladder_tw2.json';
const OUT = 'site/data/locked.json';
const ITERATIONS = 600000; // OWASP 對 PBKDF2-HMAC-SHA256 的建議次數
const LOCK_AAD = new TextEncoder().encode('tft-locked/1'); // 要和 site/app.js 一樣
const CHECK_AAD = new TextEncoder().encode('tft-check/1'); // 要和 site/app.js 一樣

const b64 = (bytes) => Buffer.from(bytes).toString('base64');
const unb64 = (text) => new Uint8Array(Buffer.from(text, 'base64'));

async function deriveKey(password, salt, iterations) {
  const base = await subtle.importKey('raw', new TextEncoder().encode(password.normalize('NFC')), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

// 跟瀏覽器一樣：先驗檢查碼（舊格式沒有就跳過），再解資料
async function open(bundle, key) {
  if (bundle.check) await subtle.decrypt({ name: 'AES-GCM', iv: unb64(bundle.check.iv), additionalData: CHECK_AAD }, key, unb64(bundle.check.tag));
  const plain = await subtle.decrypt({ name: 'AES-GCM', iv: unb64(bundle.cipher.iv), additionalData: LOCK_AAD }, key, unb64(bundle.data));
  return JSON.parse(new TextDecoder().decode(plain));
}

// 密碼檔要是 UTF-8（可以有 BOM）；Windows PowerShell 存出來的 UTF-16 也接受。其他編碼直接停，免得用錯的密碼加密。
function decodePassword(buf) {
  const fatal = { fatal: true };
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le', fatal).decode(buf.subarray(2));
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be', fatal).decode(buf.subarray(2));
  return new TextDecoder('utf-8', fatal).decode(buf).replace(/^\uFEFF/, '');
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Error(`${path} 讀不懂：${err.message}`);
  }
}

async function main() {
  let raw;
  try {
    raw = await readFile(PASSWORD_FILE);
  } catch {
    throw new Error(`找不到 ${PASSWORD_FILE}：把網站密碼存成這個檔案（一行，UTF-8）。config/ 不會推上 GitHub。`);
  }
  let password;
  try {
    password = decodePassword(raw).trim();
  } catch {
    throw new Error(`${PASSWORD_FILE} 要存成 UTF-8（記事本預設就是；PowerShell 用 Set-Content -Encoding utf8）。`);
  }
  if (!password || /[\r\n\u0000]/.test(password)) throw new Error(`${PASSWORD_FILE} 應該只有一行密碼。`);

  const set19 = await readJson(SET19);
  if (!set19?.units || !set19.items) throw new Error(`找不到或看不懂 ${SET19}：先跑 scripts/build_set19.py。`);
  const ladder = await readJson(LADDER);
  if (ladder && !(ladder.matches && ladder.items)) throw new Error(`${LADDER} 看起來不完整，先重跑 scripts/riot_stats.py。`);

  // 密碼沒變就沿用上一份的 salt（能用現在的密碼解開，才算沒變）
  let salt = randomBytes(16);
  let iterations = ITERATIONS;
  let reused = false;
  let oldPlain = null;
  let old = null;
  try {
    old = await readJson(OUT);
  } catch {
    console.log(`舊的 ${OUT} 壞了，改用新的金鑰。要沿用舊的（讓記住密碼的裝置不用重新輸入），先 git checkout ${OUT} 再跑一次。`);
  }
  if (old?.kdf?.salt && old.kdf.iterations >= ITERATIONS) {
    try {
      const oldSalt = unb64(old.kdf.salt);
      oldPlain = await open(old, await deriveKey(password, oldSalt, old.kdf.iterations));
      salt = oldSalt;
      iterations = old.kdf.iterations;
      reused = true;
    } catch {
      // 密碼換了或舊檔解不開：用新的 salt，每台裝置都要重新輸入密碼
    }
  }

  // 密碼和資料都沒變就不重寫（每次都換新 IV，重寫會讓檔案每次都不一樣，公開的 git 歷史白白多一份）
  if (reused && old.check && JSON.stringify(oldPlain) === JSON.stringify({ set19, ladder })) {
    console.log(`資料和密碼都沒變，沿用原本的 ${OUT}。`);
    return;
  }

  const key = await deriveKey(password, salt, iterations);
  const checkIv = randomBytes(12);
  const iv = randomBytes(12);
  const tag = await subtle.encrypt({ name: 'AES-GCM', iv: checkIv, additionalData: CHECK_AAD }, key, new Uint8Array(0));
  const plain = new TextEncoder().encode(JSON.stringify({ set19, ladder }));
  const data = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: LOCK_AAD }, key, plain);
  const bundle = {
    format: 'tft-locked',
    v: 1,
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations, salt: b64(salt) },
    cipher: { name: 'AES-GCM', iv: b64(iv) },
    check: { iv: b64(checkIv), tag: b64(new Uint8Array(tag)) },
    data: b64(new Uint8Array(data)),
  };

  // 寫出去之前，照瀏覽器的做法從寫進檔案的欄位重新導出金鑰、解一次，確認拿得回一模一樣的資料
  const text = JSON.stringify(bundle);
  const parsed = JSON.parse(text);
  const again = await deriveKey(password, unb64(parsed.kdf.salt), parsed.kdf.iterations);
  const back = await open(parsed, again);
  if (JSON.stringify(back) !== JSON.stringify({ set19, ladder })) throw new Error('加密後解回來的資料不一樣，沒有寫檔。');

  await writeFile(`${OUT}.tmp`, text);
  await rename(`${OUT}.tmp`, OUT);
  console.log(`寫好 ${OUT}（${Math.round(text.length / 1024)} KB）：Set ${set19.set} 資料${ladder ? `＋實戰統計（${ladder.matches} 場）` : '，沒有實戰統計'}。`);
  console.log(reused ? '密碼沒變：勾了「記住這台裝置」的瀏覽器不用重新輸入。' : '用了新的金鑰：每台裝置下次打開都要重新輸入密碼。');
  if (password.length < 10) {
    console.log('提醒：密碼不到 10 個字，只擋得住隨便看看的人。要換長一點的，最好在第一次推上 GitHub 之前換：已經推上去的舊版本，用舊密碼還是解得開。');
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
