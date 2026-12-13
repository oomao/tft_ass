# TFT 個人數據網

目前有：

- `docs/01-feasibility.md`：可行性報告
- `site/`：過渡路線頁。誰能拿裝看規則，強弱用遊戲數值模擬估算；有 Riot API 金鑰抓過資料的話，後期主 C 另外顯示台服高分局的實戰名次（沒有金鑰也能用）
- `prototypes/trait_solver_demo.py`：羈絆解算器的可行性測試

## 打開過渡路線頁

在這個資料夾執行，然後用瀏覽器開 http://localhost:8765 。本機有沒加密的資料，不用輸入密碼。每次都用同一個網址開：localhost 和 127.0.0.1、不同埠號都算不同網站，評價和上次看的畫面不會跟過去。

```
python -I -m http.server 8765 --bind 127.0.0.1 --directory site
```

網址會記住你選的散件、裝備和比較星級，可以直接存成書籤，例如 `#c=NeedlesslyLargeRod,RecurveBow&i=DA_GuinsoosRageblade`（加上 `&s=1` 是用 1 星比較）。這在本機和 GitHub Pages 有效；Claude 私人頁面的網址不會帶這些參數。網址沒帶這些參數時，會接著上次看的畫面。

「我的評價」和上次看的畫面存在瀏覽器的 localStorage，只在同一個瀏覽器有效（電腦和手機各自分開），清除網站資料就會不見。本機版（localhost）、GitHub Pages 和 Claude 私人頁面是不同網站，評價也不互通。

## 強弱怎麼估

`site/sim.js` 模擬一場 15 秒的戰鬥：英雄用這個版本的基礎數值和技能數字，拿著選的那件裝，對物防魔防 40 的對手出手。回魔照官方第 15 季起的定位規則（坦克每次普攻 5、法師 7 加每秒 2、其他 10；只有坦克被打會回魔；施放後約 1 秒、自身技能護盾存在時不回魔）。射程 2 格以內算前排，會持續承受每秒 250 的傷害，倒下就不再輸出。坦克裝比「能撐幾秒」，其他裝比 15 秒輸出。所有假設都在 `sim.js` 的 `DEFAULTS`。

沒算進去：羈絆效果、控制、站位、隊友加成、版本環境。所以這是數值上的強弱，不是勝率。

技能怎麼換算成數字寫在 `data/curated/abilities.json`（每隻英雄一筆，附可信度和假設），裝備效果寫在 `data/curated/item_effects.json`。覺得哪隻算錯，可以直接改這兩個檔案再重建。

檢查模型有沒有算出離譜的數字：

```
node scripts/check_sim.mjs
```

後面可以接道具 id，列出那件裝每個階段的前 8 名，例如 `node scripts/check_sim.mjs DA_GuinsoosRageblade`。

## 實戰名次（需要 Riot API 金鑰）

1. 把金鑰存成 `config/riot_api_key.txt`（一行，`RGAPI-` 開頭）。`config/` 不在網站目錄裡，`.gitignore` 也排除了。金鑰不要貼在對話、截圖或網頁程式碼裡。一天期的開發金鑰每 24 小時失效，要更新數據時再重新產生一把（見「部署」）。抓下來的資料在金鑰失效後照樣能用。
2. 確認金鑰可用：`python -I scripts/riot_pull.py check`
3. 抓台服高分局：`python -I scripts/riot_pull.py ladder`（大師以上所有玩家，每人最近 60 場，2026-12-01 之後）。約 2,400 場，照開發／個人金鑰的速率要 50 分鐘左右。抓過的對局不會重抓，中途停掉可以再跑一次補齊；每次跑都會另存一份清單，統計會把所有清單合起來算。
4. 算統計：`python -I scripts/riot_stats.py`，會寫出 `site/data/ladder_tw2.json`，重新整理網頁就看得到。加 `--since 2026-12-10` 可以只算某天之後的對局。
5. 自己的對局：`python -I scripts/riot_pull.py me "名稱#標籤"`（目前只抓下來存著，頁面還沒用到）。

實戰名次怎麼算：

- 每場 8 個結算盤面都算。對每件成裝、每隻英雄，看結算時「這隻英雄身上有這件裝」的盤面平均名次。
- 直接比名次不公平：5 費、7 費要打到後期才上得了場，拿什麼裝名次都好看。所以跟「同費用、也拿這件裝的英雄」平均比；同費平均裡每隻英雄最多算 100 盤，免得被最常見的那隻主導。
- 每一組都先往同費平均拉近 k 盤（盤數越少拉得越多），畫面上的「比同費好／差」就是拉近後的差距，差 0.15 名以上才上綠色或紅色。k 由資料估計（各組真實差距越小，k 越大；資料太少時用上限 100）。
- 後期主 C 和路線依這個差距排；不到 20 盤的標「樣本少」、排在樣本夠的後面，沒資料的再後面。7 費要先解鎖，一律排最後。規則外的英雄要占這件裝 1% 以上、而且不比同費平均差，才會出現在推薦路線。
- 竊賊手套每回合給的 2 件隨機裝備不算。
- 1–3 費只顯示 3 星時的名次：結算時還拿著裝，看不出它在第 2、3 階段當過渡強不強；3 星時的名次只算已經升到 3 星的盤面，會偏好看。

注意：

- 同一把金鑰不要同時跑兩個指令，會互相搶額度。
- 原始資料存在 `data/raw/riot/`，存檔時已拿掉玩家的 Riot ID 名稱。頁面只顯示彙總數字。
- PUUID 是依金鑰加密的，換金鑰後舊檔案裡的 PUUID 對不上新金鑰；對局 ID 不受影響，所以快取照樣能用。
- 對局資料沒有版本號（`game_version` 是佔位字串），同一季的小改版會混在一起，要切版本就用 `--since`。

## 改版時更新資料

1. 下載最新的 Riot Data Dragon（不需要金鑰）：`python -I scripts/fetch_ddragon.py data/raw/ddragon`
2. 在瀏覽器打開任一個 lolchess 第 19 季英雄頁，從頁面資料重新取一份遊戲數值，存到 `data/raw/lolchess/<版本>/game_facts.json`。格式：最上層是 `units` 和 `items`；`units.<id>` 有 `hp`、`ad`、`as`、`ar`、`mr`、`rng`、`mana` 和 `skill{name, desc, stats}`，`items.<id>` 有 `name`、`desc`、`from`。`scripts/build_set19.py` 只讀英雄的 `hp`～`mana`、`skill.name`、`skill.desc` 和裝備的 `desc`；`skill.stats` 和裝備的 `name`、`from` 是手動換算 `abilities.json`、`item_effects.json` 時對照用的。取用範圍和來源記在 `data/raw/lolchess/19.1c/SOURCE.md`。`data/raw/` 只在這台電腦上，沒有推上 GitHub。
3. 照遊戲內的變動修改 `data/curated/set19_facts.json`（羈絆、定位、門檻、合成公式），技能有改的英雄同步改 `data/curated/abilities.json`。
4. 重建網站資料：`python -I scripts/build_set19.py`（路徑的預設值寫在 `scripts/build_set19.py` 開頭；換版本時用 `--ddragon`、`--stats` 指定新的資料夾）
5. 補新圖示：`python -I scripts/fetch_icons.py site/data/set19.json site/img`（從 Data Dragon 網站下載到 `site/img/`，需要網路）。Data Dragon 版本沒變時，已經有的圖示不重抓；版本變了就全部重抓。頁面只用這些副本，不連外部網站。
6. 跑 `node scripts/check_sim.mjs` 看有沒有問題。
7. 重新加密給 GitHub Pages 用：`node scripts/lock_site.mjs`（見「部署」）。

建置時會把各份資料交叉檢查，對不上的地方會印成 `WARNING`。

## 部署（自用）

網站是純靜態檔案（整個 `site/` 資料夾），不需要伺服器程式。有兩個地方可以開：

- **GitHub Pages（要密碼）**：https://oomao.github.io/tft_ass/ 。倉庫 https://github.com/oomao/tft_ass 和這個網址都是公開的，所以資料加密後才放上去：
  - `site/data/locked.json` 是用網站密碼加密的資料（PBKDF2-SHA256 跑 60 萬次導出金鑰，AES-256-GCM 加密）。沒有密碼只拿得到亂碼。
  - 沒加密的 `site/data/set19.json`、`site/data/ladder_tw2.json` 和整個 `data/raw/`（原始對局含玩家 ID、lolchess 頁面快照）都不推上去。
  - 程式碼、說明文件、`data/curated/` 和英雄圖示是公開的。`data/curated/` 裡是整理過的遊戲規則和數值（羈絆、門檻、合成、技能和裝備換算），部分是從 lolchess 頁面上的遊戲資料整理出來的，不含 lolchess 的統計或推薦；lolchess 的原始頁面快照不推上去。
  - 打開時輸入密碼（前後空白不算）。勾「記住這台裝置」，這台瀏覽器之後就不用再輸入；沒勾的話，重新整理或下次打開都要再輸入。頁尾的「鎖上」會讓這台裝置忘記密碼，開著的分頁也會一起鎖上。
  - 密碼短的話只擋得住隨便看看的人：有心人拿加密檔用顯示卡離線猜，短密碼可能幾小時就猜到。網站密碼不要和其他帳號共用。
  - **換密碼只保護之後推上去的版本**：倉庫是公開的，每一版 `locked.json` 都留在 commit 歷史裡（別人 clone 或 fork 的也是），舊版本用舊密碼還是解得開。所以想用長一點的密碼，最好在第一次推上去之前就換好。
  - 「記住這台裝置」存的是由密碼導出的金鑰。`oomao.github.io` 底下的所有 GitHub Pages 網站共用同一個瀏覽器儲存空間，所以那些網站不要放不信任的第三方程式；真的擔心就不要勾。
- **Claude 私人頁面**：另外有一份發布在 Claude 上的私人頁面，只有你登入 claude.ai 看得到，不用密碼（網址記在 Claude 的對話和專案記憶裡，不放在這份公開的 README）。資料更新後請 Claude 重新發布。

**怎麼確保沒加密的資料不會推上去**：

1. `.gitignore`：`site/data/` 只有 `locked.json` 能進倉庫，`config/`、`data/raw/`、記錄檔也都排除。這是主要的防線。
2. commit 前的檢查：`.githooks/pre-commit` 會跑 `python -I scripts/check_public.py`，擋下網站清單以外的檔案、任何檔名的沒加密資料副本、含有密碼或 API 金鑰的檔案、以及含有玩家 PUUID 或 Riot ID 的輸出。每台電腦第一次要執行一次 `git config core.hooksPath .githooks` 才會啟用。
3. 部署前的檢查：`.github/workflows/pages.yml` 發布前用同一支腳本檢查 `site/`。這只能擋住網站，擋不住倉庫：檔案一推上去，在倉庫裡就看得到了，所以 commit 前要先看 `git status`。

第一次開 GitHub Pages：到倉庫的 Settings → Pages → Build and deployment → Source 選「GitHub Actions」。之後每次推到 main，`.github/workflows/pages.yml` 會自動發布 `site/`。如果是先推上去才改這個設定，第一次的部署會失敗：改好之後到倉庫的 Actions → Deploy site to GitHub Pages → Run workflow 重跑一次（或再推一次）。

設定或更換密碼：把密碼存成 `config/site_password.txt`（一行，UTF-8；記事本預設就是，PowerShell 用 `Set-Content -Encoding utf8`；`config/` 不會推上去），跑 `node scripts/lock_site.mjs`，再 commit、push。換了密碼，每台裝置都要重新輸入。資料和密碼都沒變時，`lock_site.mjs` 不會重寫檔案。

不申請個人金鑰時，這樣更新實戰數據：

1. 到 https://developer.riotgames.com 登入，重新產生開發金鑰（Regenerate API Key，每次 24 小時有效），存進 `config/riot_api_key.txt`。
2. 跑上面「實戰名次」的第 3、4 步（約 50 分鐘）。
3. 重新加密：`node scripts/lock_site.mjs`。密碼沒變的話，記住密碼的裝置不用重新輸入。
4. commit、push，GitHub Pages 會自動更新；再請 Claude 重新發布私人頁面。

## 資料來源

| 檔案 | 內容 | 來源 |
|---|---|---|
| `data/raw/ddragon/` | 英雄名稱、費用、圖示檔名、解鎖條件 | Riot Data Dragon（官方） |
| `site/img/` | 英雄、羈絆、裝備圖示 | 從 Riot Data Dragon 下載的副本，`scripts/fetch_icons.py` |
| `data/raw/lolchess/19.1c/game_facts.json` | 各星級血量與攻擊、攻速、雙抗、射程、魔力、技能說明、裝備說明 | lolchess 頁面上的遊戲資料快照（只取遊戲數值，不取統計和推薦），見 `SOURCE.md` |
| `data/curated/set19_facts.json` | 羈絆、定位、攻擊距離、羈絆門檻、合成公式 | 手動整理自 lolchess 第 19 季頁面（只取遊戲規則，不取統計） |
| `data/curated/rules.json` | 哪種定位適合哪件裝、解鎖條件的程式版 | 自訂規則，可以直接改 |
| `data/curated/abilities.json` | 技能換算成模擬用的數字 | 依技能說明整理，每筆附假設與可信度 |
| `data/curated/item_effects.json` | 成裝效果換算成模擬用的數字 | 依裝備說明整理 |
| `data/raw/riot/` | 台服對局的結算資料（不含玩家名稱） | Riot API（官方，需要金鑰） |
| `site/data/set19.json` | 網站用的整合資料（不推上 GitHub；本機和 Claude 私人頁面有） | `scripts/build_set19.py` 從上面幾份合成 |
| `site/data/ladder_tw2.json` | 實戰名次統計（不推上 GitHub；本機和 Claude 私人頁面有） | `scripts/riot_stats.py` 從上一列算出 |
| `site/data/locked.json` | 加密後的 `set19.json`＋`ladder_tw2.json`，GitHub Pages 只放這份 | `scripts/lock_site.mjs` 用網站密碼加密 |
