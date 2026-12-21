/*
 * 生產出貨庫存效期管理｜畫面與 FEFO 庫存引擎
 * ---------------------------------------------------------------
 * 資料（FEStore，見 cloud-store.js）：
 *   products  { id, name, unit, shelfDays, lowStock }                       id = 'p-' + 名稱雜湊（兩台裝置新增同名產品會合併成同一筆）
 *   settings  { id: 'main', warnDays（舊，已不用）, defaultShelf, stockDays, stockWarn, semiWarn }
 *   opening   { id, type: 'opening', seq, product, batch, manufactureDate, expiryDate, entryDate, quantity, note, by, at, editBy?, editAt? }
 *   moves     生產 { id, type: 'production', seq, date, product, batch, manufactureDate, expiryDate, quantity, note, by, at, ... }
 *             出貨 { id, type: 'shipment', seq, date, product, quantity, orderNo, note, by, at, ... }
 *   product 欄位存「產品名稱」（不是 id），和舊的網頁版、離線版 JSON 備份格式相同。
 * 分頁（網址 #）：dashboard opening production shipment portal batches allocations products manage users
 * 權限：FEAuth.can(代號)，管理員全部都有。代號見 PERMS。這是畫面權限，雲端後端只擋「不在名單的人」。
 *
 * 入口網站同步（#portal）：入口網站 cheeseduke.flowings.app 要 Google 登入，App 不能直接去讀，所以用書籤：
 *   書籤在入口網站讀「物管駕駛艙 → 總表」的 API（/api/internal/logistics-console/hq-ledger?date=，只讀）最近 14 天，
 *   每天每個品號取 row.semiIn（半成品入庫）與 row.actualPick（實際揀貨），放進網址 #portal= 後開啟 App。
 *   App 一開啟就把資料收進 sessionStorage（fe_portal_pending）並清掉網址，登入且資料載入後才寫入：
 *     半成品入庫 → 生產紀錄 id = 'pt-p-日期-品號'；實際揀貨 → 出貨紀錄 id = 'pt-s-日期-品號'（同一天同品號只有一筆，重複同步只更新）。
 *     書籤讀到的日期中，入口網站已經沒有數字的 pt- 紀錄會刪掉（以入口網站為準）。起算日（settings 'portal'.syncFrom，
 *     預設＝期初庫存最晚入帳日的隔天）以前的日期不匯入。品號用產品名稱第一段（「品號 品名」）對應，對不到就新增產品。
 */
'use strict';

/* 入口網站書籤帶來的資料：越早收起來越好（登入畫面或重新載入都不會弄丟），並把很長的網址換掉 */
const PORTAL_PENDING = 'fe_portal_pending';
(function stashPortal() {
  const m = /^#portal=([A-Za-z0-9_-]+)$/.exec(location.hash || '');
  if (!m) return;
  try { sessionStorage.setItem(PORTAL_PENDING, m[1]); } catch (e) {}
  try { history.replaceState(null, '', location.pathname + location.search + '#portal'); } catch (e) {}
})();

// 門市：每間一頁，權限代號 shop_代號（例如 shop_a11）
// pos：POS 銷售明細「倉庫」欄的代號（匯入銷售／報廢檔案時用來分門市）
const SHOPS = [{ id: 'a11', name: 'A11', pos: '5' }, { id: 'jz', name: '京站', pos: '4' }, { id: 'dq', name: '東橋', pos: '24' }];
// POS 倉庫代號 1（01）＝總公司：不匯入門市（總公司的出貨照入口網站總表的實際揀貨帶入，再匯 POS 會重複算）
const POS_HQ = '1';
const posWhName = v => String(v).replace(/^0+(?=\d)/, '') === POS_HQ ? '總公司' : '';
const shopPerm = id => 'shop_' + id;
const PERMS = [
  { id: 'produce', label: '生產與期初庫存', desc: '新增、修改、刪除期初庫存；入口網站同步時存生產數字' },
  { id: 'ship', label: '出貨', desc: '入口網站同步時存出貨數字' },
  { id: 'setting', label: '產品與效期設定', desc: '修改產品單位、保存天數、低庫存警戒量，以及效期預警天數' },
  ...SHOPS.map(x => ({ id: shopPerm(x.id), label: `${x.name}門市`, desc: `登錄、刪除${x.name}門市的入貨、銷售與報廢` })),
];
const PERM_LABEL = Object.fromEntries(PERMS.map(p => [p.id, p.label]));
const isAdmin = () => !!(window.FEAuth && FEAuth.isAdmin());
const can = p => !!(window.FEAuth && FEAuth.can(p));
const myName = () => (window.FEAuth && FEAuth.name()) || '';
const MAX_ROWS = 300;

/* ---------- 基本工具 ---------- */
const TODAY = () => { const n = new Date(); return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`; };
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = n => Number(n || 0).toLocaleString('zh-TW', { maximumFractionDigits: 3 });
const isDate = s => { if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false; const [y, m, d] = s.split('-').map(Number); const z = new Date(Date.UTC(y, m - 1, d)); return z.getUTCFullYear() === y && z.getUTCMonth() === m - 1 && z.getUTCDate() === d; };
const addDays = (date, days) => { if (!isDate(date) || !Number.isFinite(Number(days))) return ''; const [y, m, d] = date.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + Number(days))).toISOString().slice(0, 10); };
const dayDiff = (from, to) => { const p = s => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); }; return Math.round((p(to) - p(from)) / 86400000); };
const shortDate = s => isDate(s) ? s.slice(5).replace('-', '/') : '—';
const $ = id => document.getElementById(id);
const clean = s => String(s ?? '').trim();
const clampQty = q => Math.round((Number(q) + Number.EPSILON) * 1000) / 1000;
const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const uid = () => `id_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
const cyrb53 = (str, seed = 0) => { let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed; for (let i = 0, ch; i < str.length; i++) { ch = str.charCodeAt(i); h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677); } h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507); h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909); h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507); h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909); return 4294967296 * (2097151 & h2) + (h1 >>> 0); };
const productId = name => 'p-' + cyrb53(clean(name)).toString(36);
let lastSeq = 0; const nextSeq = () => { const n = Math.max(Date.now(), lastSeq + 1); lastSeq = n; return n; };
const nowIso = () => new Date().toISOString();
// 現貨（已包裝好的成品）沒有效期資料：存成 pool = 'stock'、有效日期 9999-12-31 的批次，出貨時先扣現貨，不夠才照效期扣半成品
const NO_EXPIRY = '9999-12-31';
const expShow = d => d === NO_EXPIRY ? '—' : d;
// 不需要管理的產品：品名含這些字的（例如「CK-08|YA-23 6朱|擺盤」）不同步、不顯示，所有表格與計算都當作不存在
const EXCLUDE_WORDS = ['擺盤'];
const isExcluded = name => EXCLUDE_WORDS.some(w => String(name || '').includes(w));
const blankState = () => ({ version: 1, products: [], opening: [], movements: [], shops: [], audits: [], txbs: [], settings: { warnDays: 30, defaultShelf: 30, stockDays: 12, stockWarn: 3, semiWarn: 15 } });

/* ---------- 狀態 ---------- */
let data = blankState();
let currentView = 'dashboard';
let editOpening = null;
const loading = () => !FEStore.status().loaded;

const getProduct = name => data.products.find(p => p.name === clean(name));
const getUnit = (name, st = data) => st.products.find(p => p.name === name)?.unit || '個';
const unitsLabel = entries => { const units = [...new Set(entries.map(x => x.unit))]; if (!entries.length) return '0'; if (units.length === 1) return `${fmt(entries.reduce((t, x) => t + x.quantity, 0))}<span class="kpi-unit">${esc(units[0])}</span>`; return `${entries.length}<span class="kpi-unit">筆（多種單位）</span>`; };

function toast(message, error = false, ms = 4200) { const el = $('toast'); el.textContent = message; el.className = `toast${error ? ' error' : ''}`; el.hidden = false; clearTimeout(toast._t); toast._t = setTimeout(() => { el.hidden = true; }, ms); }

/* ---------- 從 FEStore 組出畫面用的資料（共用資料一律先檢查格式） ---------- */
function normProduct(p) {
  if (!p || !clean(p.name)) return null;
  const sd = Number(p.shelfDays), low = Number(p.lowStock);
  return { id: clean(p.id) || productId(p.name), name: clean(p.name), unit: clean(p.unit) || '個', shelfDays: Number.isInteger(sd) && sd >= 0 ? sd : 30, lowStock: low > 0 ? low : 0 };
}
function normSettings(s) {
  const w = Number(s?.warnDays), d = Number(s?.defaultShelf), k = Number(s?.stockDays), kw = Number(s?.stockWarn), mw = Number(s?.semiWarn);
  // stockDays：總公司現貨可放幾天（有效日期＝轉現貨日＋幾天）；stockWarn：現貨剩幾天以內算「現貨到期」；semiWarn：半成品剩幾天以內警示（15 天）
  return { warnDays: Number.isInteger(w) && w > 0 ? w : 30, defaultShelf: Number.isInteger(d) && d >= 0 ? d : 30, stockDays: Number.isInteger(k) && k >= 1 && k <= 365 ? k : 12, stockWarn: Number.isInteger(kw) && kw >= 0 && kw <= 60 ? kw : 3, semiWarn: Number.isInteger(mw) && mw >= 1 && mw <= 365 ? mw : 15 };
}
function sanitizeRec(r) {
  if (!r || typeof r !== 'object' || !r.id) return null;
  const q = Number(r.quantity), product = clean(r.product);
  if (!product || !(q > 0) || !Number.isFinite(q)) return null;
  const base = { id: String(r.id), seq: Number(r.seq) || 0, product, quantity: q, note: clean(r.note), by: clean(r.by), at: r.at || '', editBy: clean(r.editBy), editAt: r.editAt || '' };
  if (r.type === 'shipment') return isDate(r.date) ? { ...base, type: 'shipment', date: r.date, orderNo: clean(r.orderNo) } : null;
  if (r.type === 'convert') return isDate(r.date) ? { ...base, type: 'convert', date: r.date } : null; // 半成品轉現貨
  if (r.type === 'adjust') { // 半成品增減：add 增加一批（有製作日期、有效日期）；sub 減少（可指定哪一批 fromMfg／fromExp）
    if (!isDate(r.date) || (r.dir !== 'add' && r.dir !== 'sub')) return null;
    // pool 'stock'＝現貨增減（入口網站「現貨增減」）；phase 'pack'＝入口網站帶入的包裝區增減，跟轉現貨同時算（出貨前）；
    // phase 'open'＝隔夜差異（總表當天期初跟前一天期末對不上），算在當天一開始
    // phase 'close'＝盤點校正，算在當天最後（所有出貨、增減之後）
    const extra = { ...(r.pool === 'stock' ? { pool: 'stock' } : {}), ...(['pack', 'open', 'close'].includes(r.phase) ? { phase: r.phase } : {}) };
    if (r.dir === 'add') return isDate(r.manufactureDate) && isDate(r.expiryDate) ? { ...base, ...extra, type: 'adjust', dir: 'add', date: r.date, batch: r.pool === 'stock' && clean(r.batch) && clean(r.batch) !== '—' ? clean(r.batch) : '—', manufactureDate: r.manufactureDate, expiryDate: r.expiryDate } : null;
    return { ...base, ...extra, type: 'adjust', dir: 'sub', date: r.date, fromMfg: isDate(r.fromMfg) ? r.fromMfg : '', fromExp: isDate(r.fromExp) ? r.fromExp : '', ...(r.pool === 'stock' && clean(r.fromBatch) ? { fromBatch: clean(r.fromBatch) } : {}) };
  }
  if (!isDate(r.manufactureDate) || !isDate(r.expiryDate)) return null;
  // 還沒轉現貨的半成品沒有批號，只看製作日期與有效日期；現貨（期初現貨、生產轉現貨、全現貨模式的當天生產）才有批號
  const semi = r.pool !== 'stock' && !(r.type === 'production' && isStockModeDay(r.date));
  const lot = { ...base, batch: semi ? '—' : clean(r.batch) || '—', manufactureDate: r.manufactureDate, expiryDate: r.expiryDate, ...(r.pool === 'stock' ? { pool: 'stock' } : {}) };
  if (r.type === 'opening') return isDate(r.entryDate) ? { ...lot, type: 'opening', entryDate: r.entryDate } : null;
  if (r.type === 'production') return isDate(r.date) ? { ...lot, type: 'production', date: r.date } : null;
  return null;
}
// 總公司交易明細的批號（txb）：交易日 tx 的明細，照訂單單號對到排單日 date（揀貨那天），每個品號（第一段）一筆 { 批號: 數量 }；
// 批號空白存成「—」（明細沒寫批號，扣的時候照先到期先出）；unmatched＝訂單不在排單表，只列在核對表、不拿來扣
function sanitizeTxb(r) {
  if (!r || typeof r !== 'object' || !r.id || !isDate(r.tx) || !isDate(r.date)) return null;
  const code = clean(r.code).toUpperCase(); if (!/^[A-Z0-9]{1,8}(-[A-Z0-9]{1,8})?$/.test(code)) return null;
  const batches = {};
  if (r.batches && typeof r.batches === 'object') for (const [b, v] of Object.entries(r.batches).slice(0, 80)) { const k = cleanBatch(b) || '—', n = Number(v); if (n > 0 && n < 1e7) batches[k] = clampQty((batches[k] || 0) + n); }
  if (!Object.keys(batches).length) return null;
  return { id: String(r.id), tx: r.tx, date: r.date, code, batches, n: Number(r.n) || 0, by: clean(r.by), at: r.at || '', ...(r.unmatched ? { unmatched: true, orders: Array.isArray(r.orders) ? r.orders.filter(o => ORDER_RE.test(o)).slice(0, 60) : [] } : {}) };
}
function addVirtualProducts(st) {
  const names = new Set(st.products.map(p => p.name));
  for (const r of [...st.opening, ...st.movements]) if (!names.has(r.product)) { names.add(r.product); st.products.push({ id: productId(r.product), name: r.product, unit: '個', shelfDays: st.settings.defaultShelf, lowStock: 0, virtual: true }); }
  return st;
}
function rebuild() {
  const seen = new Set();
  const products = FEStore.list('products').map(normProduct).filter(p => p && !isExcluded(p.name) && !seen.has(p.name) && seen.add(p.name));
  const settings = normSettings(FEStore.get('settings', 'main'));
  const opening = [], movements = [];
  for (const r of FEStore.list('opening')) { const x = sanitizeRec({ ...r, type: 'opening' }); if (x && !isExcluded(x.product)) opening.push(x); }
  for (const r of FEStore.list('moves')) { const x = sanitizeRec(r); if (x && x.type !== 'opening' && !isExcluded(x.product)) movements.push(x); }
  const shops = [];
  for (const r of FEStore.list('shop')) { const x = sanitizeShop(r); if (x && !isExcluded(x.product)) shops.push(x); }
  const audits = FEStore.list('audit').map(sanitizeAudit).filter(Boolean);
  const txbs = FEStore.list('txb').map(sanitizeTxb).filter(Boolean);
  data = addVirtualProducts({ version: 1, products, opening, movements, shops, audits, txbs, settings });
}

/* ---------- 寫入（先存這台裝置，背景上傳雲端） ---------- */
const kindOfRec = r => r.type === 'opening' ? 'opening' : 'moves';
function recordBody(rec) {
  const b = { id: rec.id, type: rec.type, seq: rec.seq, product: rec.product, quantity: rec.quantity, note: rec.note || '', by: rec.by || '', at: rec.at || '' };
  if (rec.editBy) { b.editBy = rec.editBy; b.editAt = rec.editAt; }
  if (rec.type === 'shipment') { b.date = rec.date; b.orderNo = rec.orderNo || ''; }
  else if (rec.type === 'convert') b.date = rec.date;
  else if (rec.type === 'adjust') { b.date = rec.date; b.dir = rec.dir; if (rec.pool === 'stock') b.pool = 'stock'; if (['pack', 'open', 'close'].includes(rec.phase)) b.phase = rec.phase; if (rec.dir === 'add') { b.manufactureDate = rec.manufactureDate; b.expiryDate = rec.expiryDate; if (rec.batch && rec.batch !== '—') b.batch = rec.batch; } else { b.fromMfg = rec.fromMfg || ''; b.fromExp = rec.fromExp || ''; if (rec.fromBatch) b.fromBatch = rec.fromBatch; } }
  else { b.batch = rec.batch; b.manufactureDate = rec.manufactureDate; b.expiryDate = rec.expiryDate; if (rec.type === 'opening') b.entryDate = rec.entryDate; else b.date = rec.date; if (rec.pool === 'stock') b.pool = 'stock'; }
  return b;
}
function storeRecord(rec) { FEStore.save(kindOfRec(rec), recordBody(rec)); }
const storeProduct = p => FEStore.save('products', { id: p.id, name: p.name, unit: p.unit, shelfDays: p.shelfDays, lowStock: p.lowStock });
function replaceAll(st) {
  const strip = r => { const { virtual, ...x } = r; return x; };
  const uniq = (arr, key) => { const seen = new Set(); return arr.filter(x => !seen.has(key(x)) && seen.add(key(x))); };
  FEStore.replaceKinds({
    products: uniq(st.products, p => p.name).map(p => ({ id: productId(p.name), name: p.name, unit: p.unit, shelfDays: p.shelfDays, lowStock: p.lowStock })),
    settings: [{ id: 'main', warnDays: st.settings.warnDays, defaultShelf: st.settings.defaultShelf, stockDays: st.settings.stockDays, stockWarn: st.settings.stockWarn, semiWarn: st.settings.semiWarn }],
    opening: uniq(st.opening, r => r.id).map(r => strip({ ...r, type: 'opening' })),
    moves: uniq(st.movements, r => r.id).map(strip),
    ...(Array.isArray(st.shops) ? { shop: uniq(st.shops, r => r.id).map(strip) } : {}), // 舊備份沒有門市資料時不動門市
    ...(Array.isArray(st.audits) ? { audit: uniq(st.audits, r => r.id).map(strip) } : {}), // 舊備份沒有盤點資料時不動盤點
    ...(Array.isArray(st.txbs) ? { txb: uniq(st.txbs, r => r.id).map(strip) } : {}), // 舊備份沒有交易明細批號時不動
  });
}
function act(fn) { try { fn(); return true; } catch (err) { toast(err.message || '操作失敗', true, 6000); return false; } }

/* ---------- JSON 備份（與舊的網頁版、離線版通用：version 1） ---------- */
function isValidState(d) { return !!d && d.version === 1 && Array.isArray(d.products) && Array.isArray(d.opening) && Array.isArray(d.movements) && d.opening.length < 100000 && d.movements.length < 300000; }
function normalizeImport(d) {
  return {
    version: 1,
    products: d.products.map(normProduct).filter(Boolean),
    opening: d.opening.map(r => sanitizeRec({ ...r, type: 'opening', entryDate: r.entryDate || r.date })).filter(Boolean),
    movements: d.movements.map(r => sanitizeRec(r)).filter(r => r && r.type !== 'opening'),
    ...(Array.isArray(d.shops) ? { shops: d.shops.map(sanitizeShop).filter(Boolean) } : {}),
    ...(Array.isArray(d.audits) ? { audits: d.audits.map(sanitizeAudit).filter(Boolean) } : {}),
    ...(Array.isArray(d.txbs) ? { txbs: d.txbs.map(sanitizeTxb).filter(Boolean) } : {}),
    settings: normSettings(d.settings),
  };
}
function validateImport(obj) {
  if (!isValidState(obj)) throw Error('這不是本系統的 JSON 備份檔');
  for (const row of [...obj.opening, ...obj.movements]) {
    if (!row || !row.id || !row.product || !(Number(row.quantity) > 0) || !Number.isFinite(Number(row.quantity)) || !(Number(row.quantity) <= 1e12)) throw Error('備份內有無效的數量或產品');
    if (row.type === 'shipment' || row.type === 'convert' || (row.type === 'adjust' && row.dir === 'sub')) { if (!isDate(row.date)) throw Error('出貨／轉現貨／增減日期格式錯誤'); }
    else if (row.type === 'adjust') { if (!isDate(row.date) || !isDate(row.manufactureDate) || !isDate(row.expiryDate)) throw Error('半成品增加的日期格式錯誤'); }
    else if (!isDate(row.expiryDate) || !isDate(row.manufactureDate) || !isDate(row.entryDate || row.date)) throw Error('庫存日期格式錯誤');
  }
  for (const p of obj.products) if (!p.name || !p.unit) throw Error('產品資料不完整');
  return normalizeImport(obj);
}
function exportState() {
  const maxSeq = [...data.opening, ...data.movements].reduce((m, x) => Math.max(m, Number(x.seq) || 0), 0);
  return { version: 1, products: data.products.map(({ virtual, ...p }) => p), opening: data.opening.map(({ type, ...r }) => r), movements: data.movements.map(r => ({ ...r })), shops: data.shops.map(r => ({ ...r })), audits: data.audits.map(r => ({ ...r })), txbs: data.txbs.map(r => ({ ...r })), settings: { ...data.settings }, nextSeq: maxSeq + 1 };
}

/* ---------- 庫存引擎：依日期重放所有事件；同日先入庫，再依出貨順序扣最早到期者 ---------- */
// 同一天的順序：入庫（期初、生產、半成品增加）→ 半成品轉現貨 → 出貨 → 半成品減少（當天結束時盤點扣）
// 批次 pool：'stock' 現貨、'semi' 半成品（全現貨模式的有效期批次也記成 semi，但出貨時一律當現貨看）
// lot.used＝已扣（出貨＋轉成現貨）、lot.shipped＝只算出貨、lot.converted＝轉成現貨的量
// 增減的順序：半成品增加＝當天一開始；入口網站的半成品減少（含轉試吃）＝跟轉現貨同時（出貨前）；現貨增加＝轉現貨之後、出貨前；
//            手動的半成品減少、現貨減少＝當天結束（出貨之後）；隔夜差異（phase 'open'）＝當天最一開始（比當天入庫還早）
const adjPriority = x => x.phase === 'open' ? -1 : x.phase === 'close' ? 3.5 : x.dir === 'add' ? (x.pool === 'stock' ? 1.5 : 0) : (x.pool !== 'stock' && x.phase === 'pack' ? 0.9 : 3);
const baseCode = name => productCodeOf(name).split('|')[0];
// 出貨時這一批的批號：現貨用那批的批號；直接從半成品出的貨用出貨當天的批號；期初現貨沒有批號
const lotBatchOn = (l, day) => l.expiryDate === NO_EXPIRY ? '' : (l.batch && l.batch !== '—' ? l.batch : makeBatch(l.product, day));
/* 可販售期（只用在門市）：蛋糕類（CL 以外）可販售 15 天、第 11 天起提醒；生巧克力（CL 開頭）可販售 10 天、第 7 天起提醒
   （「可販售期」設定可改，存在 settings 'sell'）。門市出庫日（＝排單日，也就是門市入貨紀錄的日期）算第 1 天，最後可販售日＝出庫日＋可販售天數－1。
   總公司只看半成品與現貨的有效日期（製作日期＋保存天數；現貨的製作日期＝轉現貨那天），不套可販售期。 */
const SELL_DEFAULT = { cake: { days: 15, warnFrom: 11 }, choc: { days: 10, warnFrom: 7 } };
const SELL_NAMES = { cake: '蛋糕類', choc: '生巧克力' };
function sellRule() {
  const r = FEStore.get('settings', 'sell') || {};
  const one = (x, d) => { const n = Number(x && x.days), w = Number(x && x.warnFrom), days = Number.isInteger(n) && n >= 1 && n <= 365 ? n : d.days; return { days, warnFrom: Number.isInteger(w) && w >= 1 && w <= days ? w : Math.min(d.warnFrom, days) }; };
  return { cake: one(r.cake, SELL_DEFAULT.cake), choc: one(r.choc, SELL_DEFAULT.choc) };
}
const sellKind = name => String(productCodeOf(name)).toUpperCase().startsWith('CL') ? 'choc' : 'cake';
const sellOf = name => sellRule()[sellKind(name)];
const sellEnd = (name, day1) => addDays(day1, sellOf(name).days - 1);
// 第幾天、剩幾天；剩的天數 ≤ 可販售天數－提醒日 就是「快到期」（例如蛋糕 15 天、第 11 天起：剩 4 天以內）
function sellStatus(name, expiry, today) {
  const d = dayDiff(today, expiry), s = sellOf(name);
  if (d < 0) return { label: `已過期 ${-d} 天`, cls: 'expired', d, warn: false };
  if (d === 0) return { label: '今天最後一天', cls: 'critical', d, warn: true };
  const warn = d <= s.days - s.warnFrom, n = s.days - d;
  return { label: `${n >= 1 ? `第 ${n} 天・` : ''}剩 ${d} 天`, cls: warn ? 'critical' : 'ok', d, warn };
}
// 門市畫面的天數（2026-12-21 起，v111）：平常照「今天」算第幾天、剩幾天、快到期、已過期；晚班按「晚班看隔天即期」（shopNextDay）
// 才照「明天」算（可販售到哪天不變）。12/06～12/20 是一律照明天算，平常看到的天數多 1 天。
// 看隔天時：第 10 天下班時看到的是第 11 天；今天是最後一天的＝明天就不能賣，標「今天最後一天（明天下架）」、算進已過期（下班時下架）
function shopSellStat(name, expiry, today, next = false) {
  if (!next) return sellStatus(name, expiry, today);
  const st = sellStatus(name, expiry, addDays(today, 1));
  if (expiry === today) return { ...st, label: '今天最後一天（明天下架）' };
  if (st.d === 0) return { ...st, label: '明天最後一天' };
  if (st.d < 0) return { ...st, label: `已過期 ${dayDiff(expiry, today)} 天` };
  return st;
}
// 總公司現貨可放幾天（現階段 12 天，「資料與設定」可改）：現貨有效日期＝轉現貨日（製作日期）＋這個天數；半成品照產品的保存天數（30 天）
const stockDaysOf = (st = data) => (st.settings && st.settings.stockDays) || 12;
// 全現貨模式的現貨效期（2026-11-26 起）：製作日算第 1 天，產品保存天數 30 天＝製作日＋29 天
const stockModeExp = (mfg, shelf) => addDays(mfg, Math.max(0, (Number(shelf) || 30) - 1));
// 新增現貨時的有效日期：那天已經是全現貨模式＝製作日＋29 天；之前（半成品模式）＝轉現貨日＋現貨可放天數
const stockExpOn = (mfg, shelf, onDate = mfg) => { const sw = stockFromDate(); return sw && onDate >= sw ? stockModeExp(mfg, shelf) : addDays(mfg, stockDaysOf()); };
// 入口網站帶入的生產轉現貨：有效日期＝當天＋現貨可放天數
const prodExp = (r, st = data) => r.type === 'production' && r.pool === 'stock' && String(r.id).startsWith('pt-q-') ? addDays(r.manufactureDate, stockDaysOf(st)) : r.expiryDate;
const hqOpenCut = (st = data) => (st.opening || []).reduce((m, r) => String(r.id).startsWith('aud-open-') && isDate(r.entryDate) && r.entryDate > m ? r.entryDate : m, '');
function calculateLedger(asOf = '9999-12-31', st = data) {
  const events = [], prio = { production: 0, convert: 1, shipment: 2 };
  // 總公司盤點「當作期初」（重新開始）：那天以前的紀錄不再算（同一天其他的期初也不算，避免重複）
  const cut = hqOpenCut(st);
  // 期初庫存在那天最先入帳（比當天一開始的隔夜差異還早，例如當作期初那天的隔夜差異要扣得到期初）
  for (const x of st.opening) if (x.entryDate <= asOf && !(cut && x.entryDate <= cut && !String(x.id).startsWith('aud-open-'))) events.push({ date: x.entryDate, priority: -2, seq: x.seq || 0, type: 'opening', item: x });
  for (const x of st.movements) if (x.date <= asOf && !(cut && x.date < cut)) events.push({ date: x.date, priority: x.type === 'adjust' ? adjPriority(x) : prio[x.type] ?? 2, seq: x.seq || 0, type: x.type, item: x });
  events.sort((a, b) => cmp(a.date, b.date) || a.priority - b.priority || a.seq - b.seq || cmp(String(a.item.id), String(b.item.id)));
  const lots = [], shipments = new Map(), converts = new Map(), adjusts = new Map(), byProduct = new Map(), packPool = new Map();
  // 總公司交易明細的批號：排單日＋品號第一段 → { 批號: 數量 }（同一天、同一個品號第一段的出貨共用，例如 CK-14 和 CK-14|YB-86，照出貨順序扣）
  const txPool = new Map();
  for (const t of st.txbs || []) { if (t.unmatched || t.date > asOf) continue; const k = t.date + '|' + t.code, m = txPool.get(k) || {}; for (const [b, q] of Object.entries(t.batches)) m[b] = clampQty((m[b] || 0) + q); txPool.set(k, m); }
  const shipGroups = new Map(), txDone = new Set();
  if (txPool.size) for (const ev of events) if (ev.type === 'shipment') { const k = ev.date + '|' + baseCode(ev.item.product); if (txPool.has(k)) { if (!shipGroups.has(k)) shipGroups.set(k, []); shipGroups.get(k).push(ev.item); } }
  const addLot = lot => { lots.push(lot); if (!byProduct.has(lot.product)) byProduct.set(lot.product, []); byProduct.get(lot.product).push(lot); };
  const prior = (l, d) => l.source === 'opening' || l.entryDate < d;
  const noExpFirst = (a, b) => (a.expiryDate === NO_EXPIRY ? 0 : 1) - (b.expiryDate === NO_EXPIRY ? 0 : 1); // 期初現貨沒有效期資料，當最舊的先出
  const tie = (a, b) => cmp(a.expiryDate, b.expiryDate) || cmp(a.manufactureDate, b.manufactureDate) || cmp(a.entryDate, b.entryDate) || a.seq - b.seq || cmp(a.id, b.id);
  // 改用全現貨模式的第一天（2026-11-26 起）：那天一開始，還沒過期的半成品不管製作日期，全部一起轉成現貨——
  // 批號用轉現貨日（那天）；製作日期保留原本的，有效日期＝原本的製作日＋29 天（保存天數 30 天、製作日算第 1 天；記下原本的半成品有效日期）
  const SW = stockFromDate(); let swDone = !SW || SW > asOf;
  const shelfOf = name => { const p = (st.products || []).find(q => q.name === name); return Number(p && p.shelfDays) || Number(st.settings && st.settings.defaultShelf) || 30; };
  const switchAll = d => {
    swDone = true;
    for (const lot of [...lots]) {
      if (lot.pool !== 'semi' || lot.remaining <= 1e-7 || lot.entryDate > d || !isDate(lot.manufactureDate)) continue;
      const ex = stockModeExp(lot.manufactureDate, shelfOf(lot.product)); if (ex < d) continue;
      const q = lot.remaining; lot.remaining = 0; lot.used = clampQty(lot.used + q); lot.converted = clampQty(lot.converted + q);
      addLot({ id: `sw-${d}#${lot.id}`, source: 'convert', pool: 'stock', product: lot.product, batch: makeBatch(lot.product, d) || '—', manufactureDate: lot.manufactureDate, expiryDate: ex, fromMfg: lot.manufactureDate, fromExp: lot.expiryDate, entryDate: d, quantity: q, used: 0, shipped: 0, converted: 0, remaining: q, seq: 0, unit: lot.unit, fromLot: lot.id, switchAll: true });
    }
  };
  for (const e of events) {
    if (!swDone && e.date >= SW) switchAll(SW);
    const x = e.item;
    if (e.type === 'opening' || e.type === 'production') {
      addLot({ id: x.id, source: e.type, pool: x.pool === 'stock' ? 'stock' : 'semi', product: x.product, batch: x.batch, manufactureDate: x.manufactureDate, expiryDate: e.type === 'production' ? prodExp(x, st) : x.expiryDate, entryDate: e.date, quantity: Number(x.quantity), used: 0, shipped: 0, converted: 0, remaining: Number(x.quantity), seq: x.seq || 0, unit: getUnit(x.product, st) });
      continue;
    }
    if (e.type === 'adjust') {
      // 全現貨模式的日子：當天生產的有效期批次存成 semi，現貨增減一律當現貨處理（扣得到當天生產）
      const fullDay = !!SW && e.date >= SW;
      const isStock = x.pool === 'stock', lotBase = { source: 'adjust', product: x.product, entryDate: e.date, used: 0, shipped: 0, converted: 0, adjusted: 0, seq: x.seq || 0, unit: getUnit(x.product, st) };
      if (x.dir === 'add' && !isStock) { addLot({ ...lotBase, id: x.id, pool: 'semi', batch: '—', manufactureDate: x.manufactureDate, expiryDate: x.expiryDate, quantity: Number(x.quantity), remaining: Number(x.quantity) }); continue; }
      if (x.dir === 'add') {
        // 現貨增加：同一天、同一個品號開頭（例如 CK-01 與 CK-01|YB-86 換盒）在包裝區減掉的半成品，照順序變成這裡的現貨（記下來源）；
        //           換盒跟轉現貨一樣，當天算第一天：製作日期與有效日期用這筆紀錄的（入口網站帶入的＝當天、當天＋保存天數）。批號用當天
        // 入口網站帶入的現貨增加（換盒、總表手動、隔夜差異）：有效日期＝製作日期＋現貨可放天數；手動登錄的照紀錄填的
        const pool = packPool.get(baseCode(x.product) + '|' + e.date) || [], parts = [], xExp = String(x.id).startsWith('pt-') && !fullDay ? addDays(x.manufactureDate, stockDaysOf(st)) : x.expiryDate; let need = Number(x.quantity), k = 0;
        for (const p of pool) { if (need <= 1e-7) break; if (p.left <= 1e-7) continue; const q = clampQty(Math.min(need, p.left)); p.left = clampQty(p.left - q); need = clampQty(need - q); addLot({ ...lotBase, id: `${x.id}#${k++}`, pool: 'stock', batch: (x.batch && x.batch !== '—') ? x.batch : makeBatch(x.product, e.date) || '—', manufactureDate: x.manufactureDate, expiryDate: xExp, quantity: q, remaining: q, fromMfg: p.manufactureDate, fromExp: p.expiryDate }); parts.push({ manufactureDate: x.manufactureDate, expiryDate: xExp, quantity: q, from: p.product, fromMfg: p.manufactureDate }); }
        if (need > 1e-7) { addLot({ ...lotBase, id: `${x.id}#${k++}`, pool: 'stock', batch: (x.batch && x.batch !== '—') ? x.batch : makeBatch(x.product, e.date) || '—', manufactureDate: x.manufactureDate, expiryDate: xExp, quantity: need, remaining: need }); parts.push({ manufactureDate: x.manufactureDate, expiryDate: xExp, quantity: need }); }
        adjusts.set(x.id, { required: Number(x.quantity), done: Number(x.quantity), shortage: 0, parts });
        continue;
      }
      // 減少：指定那一批（製作日期／有效日期）就只扣那批，否則從效期最早的扣；已過期的也可以扣
      const from = (byProduct.get(x.product) || []).filter(l => (fullDay && isStock ? true : l.pool === (isStock ? 'stock' : 'semi')) && l.remaining > 1e-7 && l.entryDate <= e.date && (!x.fromMfg || l.manufactureDate === x.fromMfg) && (!x.fromExp || l.expiryDate === x.fromExp) && (!x.fromBatch || l.batch === x.fromBatch)).sort((a, b) => noExpFirst(a, b) || tie(a, b));
      const required = Number(x.quantity), parts = []; let need = required;
      for (const lot of from) { if (need <= 1e-7) break; const q = clampQty(Math.min(need, lot.remaining)); lot.remaining = clampQty(lot.remaining - q); lot.used = clampQty(lot.used + q); lot.adjusted = clampQty((lot.adjusted || 0) + q); need = clampQty(need - q); parts.push({ manufactureDate: lot.manufactureDate, expiryDate: lot.expiryDate, quantity: q, batch: lot.batch }); }
      adjusts.set(x.id, { required, done: clampQty(required - need), shortage: clampQty(need), parts });
      if (!isStock && x.phase === 'pack' && !String(x.id).startsWith('pt-jt-')) { const key = baseCode(x.product) + '|' + e.date; if (!packPool.has(key)) packPool.set(key, []); packPool.get(key).push(...parts.map(p => ({ ...p, product: x.product, left: p.quantity }))); }
      continue;
    }
    const usable = l => l.remaining > 1e-7 && l.expiryDate >= e.date && l.manufactureDate <= e.date && l.entryDate <= e.date;
    if (e.type === 'convert') {
      // 半成品轉現貨：從效期最早的半成品轉（之前的先，當天入庫的最後）；轉現貨那天算第一天（製作日期＝轉現貨日，有效日期＝轉現貨日＋現貨可放天數）
      const from = (byProduct.get(x.product) || []).filter(l => l.pool === 'semi' && usable(l)).sort((a, b) => (prior(a, e.date) ? 0 : 1) - (prior(b, e.date) ? 0 : 1) || tie(a, b));
      const required = Number(x.quantity); let need = required;
      for (const lot of from) {
        if (need <= 1e-7) break;
        const q = clampQty(Math.min(need, lot.remaining));
        lot.remaining = clampQty(lot.remaining - q); lot.used = clampQty(lot.used + q); lot.converted = clampQty(lot.converted + q); need = clampQty(need - q);
        // 半成品轉現貨：轉現貨那天算第一天，批號、製作日期都用轉現貨當天，有效日期＝轉現貨日＋現貨可放天數（記下原本半成品的製作／有效日期）
        addLot({ id: x.id + '#' + lot.id, source: 'convert', pool: 'stock', product: lot.product, batch: makeBatch(lot.product, e.date) || '—', manufactureDate: e.date, expiryDate: addDays(e.date, stockDaysOf(st)), fromMfg: lot.manufactureDate, fromExp: lot.expiryDate, entryDate: e.date, quantity: q, used: 0, shipped: 0, converted: 0, remaining: q, seq: x.seq || 0, unit: lot.unit, fromLot: lot.id });
      }
      converts.set(x.id, { required, moved: clampQty(required - need), shortage: clampQty(need) });
      continue;
    }
    const eligible = (byProduct.get(x.product) || []).filter(usable);
    // 出貨順序
    //   半成品模式：①現貨（之前的、期初、當天轉好的）②半成品（轉現貨，效期最早的先）③當天的生產轉現貨
    //               ④當天的半成品入庫＝出完貨剩下的，前面都不夠時才當最後備用（手動登錄的當天生產也在這裡）
    //   全現貨模式：①既有現貨（效期最早的先）②當天生產
    const B = isStockModeDay(e.date);
    const rank = l => B ? ((prior(l, e.date) || l.source === 'convert') ? 0 : 2) : ((prior(l, e.date) || l.source === 'convert') ? (l.pool === 'stock' ? 0 : 1) : (l.pool === 'stock' ? 2 : 3));
    eligible.sort((a, b) => rank(a) - rank(b) || noExpFirst(a, b) || tie(a, b));
    const allocOf = (lot, amount, tx) => ({ lotId: lot.id, pool: lot.pool, source: lot.source, product: lot.product, batch: lot.batch, manufactureDate: lot.manufactureDate, expiryDate: lot.expiryDate, entryDate: lot.entryDate, quantity: amount, ...(tx ? { tx: true } : {}) });
    const use = (lot, amount) => { lot.remaining = clampQty(lot.remaining - amount); lot.used = clampQty(lot.used + amount); lot.shipped = clampQty(lot.shipped + amount); };
    // 有匯入那天的交易明細：同一天、同一個品號第一段（例如 CA-25 和 CA-25|YC-09）的出貨一起扣，第一筆出貨時整組一次算完
    //   ① 明細的批號：誰的庫存有那個批號就由誰扣（組合品和單品各有各的批）；庫存裡沒有或不夠的記成「批號對不上」（txMiss），
    //      數量照樣改扣別批（2026-11-20 起：數量以總表為準，庫存才會跟總表一致；改扣的算客人的，標 tx、txSub，不分給門市）
    //   ② 明細沒寫批號、或明細比總表少的部分（txNone＝寄門市等）：剩下的批號拿最舊的（先到期先出），分給門市推定批號
    //   ③ 最後才改扣 ① 批號對不上的數量（門市先拿最舊的，2026-11-23 起）
    const gk = e.date + '|' + baseCode(x.product), pool = txPool.get(gk);
    if (pool) {
      if (txDone.has(gk)) continue;
      txDone.add(gk);
      const grp = (shipGroups.get(gk) || [x]).map(it => ({ x: it, remaining: Number(it.quantity), allocations: [], miss: {}, none: 0, elig: (byProduct.get(it.product) || []).filter(usable).sort((a, b) => rank(a) - rank(b) || noExpFirst(a, b) || tie(a, b)) }));
      const take = (g, lot, amount, tx) => { use(lot, amount); g.remaining = clampQty(g.remaining - amount); g.allocations.push(allocOf(lot, amount, tx)); };
      for (const b of Object.keys(pool).filter(k => k !== '—').sort((p, q) => cmp(batchDate(p) || p, batchDate(q) || q))) {
        let need = pool[b];
        const free = g => clampQty(g.remaining - Object.values(g.miss).reduce((t, v) => t + v, 0)); // 扣掉已經記成批號對不上（之後要改扣）的數量
        for (const g of grp) for (const lot of g.elig) { if (need <= 1e-7 || free(g) <= 1e-7) break; if (lot.remaining <= 1e-7 || lotBatchOn(lot, e.date) !== b) continue; const amount = clampQty(Math.min(need, free(g), lot.remaining)); take(g, lot, amount, true); need = clampQty(need - amount); }
        for (const g of grp) { if (need <= 1e-7) break; const left = free(g); if (left <= 1e-7) continue; const m = clampQty(Math.min(need, left)); g.miss[b] = clampQty((g.miss[b] || 0) + m); need = clampQty(need - m); }
      }
      for (const g of grp) {
        const missQ = clampQty(Object.values(g.miss).reduce((t, v) => t + v, 0)); g.none = Math.max(0, clampQty(g.remaining - missQ));
        // 扣掉明細（客人）的批號後，剩下的最舊的先給明細沒涵蓋的（寄門市等）；批號對不上的（客人的）最後才改扣
        let rest = g.none;
        for (const lot of g.elig) { if (rest <= 1e-7 || g.remaining <= 1e-7) break; if (lot.remaining <= 1e-7) continue; const q = clampQty(Math.min(rest, g.remaining, lot.remaining)); take(g, lot, q, false); rest = clampQty(rest - q); }
        for (const lot of g.elig) { if (g.remaining <= 1e-7) break; if (lot.remaining <= 1e-7) continue; take(g, lot, clampQty(Math.min(g.remaining, lot.remaining)), true); g.allocations[g.allocations.length - 1].txSub = true; }
      }
      for (const g of grp) { const required = Number(g.x.quantity), shortage = clampQty(g.remaining); shipments.set(g.x.id, { required, shipped: clampQty(required - shortage), shortage, allocations: g.allocations, tx: true, txMiss: g.miss, txNone: g.none }); }
      continue;
    }
    const required = Number(x.quantity); let remaining = required; const allocations = [];
    for (const lot of eligible) { if (remaining <= 1e-7) break; if (lot.remaining <= 1e-7) continue; const amount = clampQty(Math.min(remaining, lot.remaining)); use(lot, amount); allocations.push(allocOf(lot, amount, false)); remaining = clampQty(remaining - amount); }
    shipments.set(x.id, { required, shipped: clampQty(required - remaining), shortage: clampQty(remaining), allocations });
  }
  if (!swDone) switchAll(SW);
  return { lots, shipments, converts, adjusts };
}
// 依「產品＋現貨／半成品＋批號＋製作日＋有效日」彙整；inQty＝入庫（期初＋生產＋轉入現貨），shipped＝出貨，converted＝轉成現貨
function groupLots(ledger) { const g = new Map(); for (const lot of ledger.lots) { const key = JSON.stringify([lot.product, lot.pool, lot.batch, lot.manufactureDate, lot.expiryDate]); if (!g.has(key)) g.set(key, { product: lot.product, pool: lot.pool, batch: lot.batch, manufactureDate: lot.manufactureDate, expiryDate: lot.expiryDate, opening: 0, production: 0, convert: 0, adjust: 0, inQty: 0, used: 0, shipped: 0, converted: 0, adjusted: 0, remaining: 0, unit: lot.unit, fromMfgs: new Set() }); const r = g.get(key); if (lot.fromMfg) r.fromMfgs.add(lot.fromMfg); r[lot.source] = clampQty((r[lot.source] || 0) + lot.quantity); r.inQty = clampQty(r.inQty + lot.quantity); r.used = clampQty(r.used + lot.used); r.shipped = clampQty(r.shipped + lot.shipped); r.converted = clampQty(r.converted + lot.converted); r.adjusted = clampQty(r.adjusted + (lot.adjusted || 0)); r.remaining = clampQty(r.remaining + lot.remaining); } return [...g.values()].sort((a, b) => productOrder(a.product, b.product) || cmp(a.expiryDate, b.expiryDate) || cmp(a.pool, b.pool) || cmp(a.manufactureDate, b.manufactureDate)); }
// 全 App 共用的品號排序：品號開頭 CK（6吋）→ CC（4吋）→ CA（小小公爵）→ CS（方盒）→ CL（生巧），其他開頭（例如 KA）排在後面，同開頭內照品號
const SORT_PREFIXES = ['CK', 'CC', 'CA', 'CS', 'CL'];
function prefixRank(name) { const px = String(name).split(/[-| ]/)[0].toUpperCase(), i = SORT_PREFIXES.indexOf(px); return i >= 0 ? i : SORT_PREFIXES.length; }
// 排序跟總表一樣（2026-11-20 起）：入口網站同步時記下總表的列順序（settings 'portal' 的 order），照那個順序排；
// 總表沒有的組合品排在它的一般品後面，其他總表沒有的、或還沒同步過，照舊：CK → CC → CA → CS → CL → 其他，同開頭照品號
let ordMemo = { data: null, map: new Map() };
function portalRank(name) {
  if (ordMemo.data !== data) { const o = (FEStore.get('settings', 'portal') || {}).order; ordMemo = { data, map: new Map((Array.isArray(o) ? o : []).map((c, i) => [String(c).toUpperCase(), i])) }; }
  const m = ordMemo.map; if (!m.size) return -1;
  const code = productCodeOf(String(name)).toUpperCase(); if (m.has(code)) return m.get(code);
  const base = code.split('|')[0]; return m.has(base) ? m.get(base) + 0.5 : Infinity;
}
function productOrder(a, b) {
  const ra = portalRank(a), rb = portalRank(b);
  if (ra !== rb) return ra === Infinity ? 1 : rb === Infinity ? -1 : ra - rb;
  return prefixRank(a) - prefixRank(b) || cmp(String(a), String(b));
}
// 從書籤讀到的每天資料排出總表的列順序（新的日子為主，舊日子才有的品號插在它前一列的後面），再併進之前記下的
function portalOrderMerge(days, old) {
  const order = [], ins = seq => { let prev = -1; for (const c of seq) { const i = order.indexOf(c); if (i >= 0) { prev = i; continue; } order.splice(prev + 1, 0, c); prev++; } };
  for (const d of Object.keys(days).sort().reverse()) ins(days[d].map(r => String(r.code).toUpperCase()));
  if (Array.isArray(old)) ins(old.map(c => String(c).toUpperCase()));
  return order.slice(0, 800);
}
const byProductName = list => [...list].sort((a, b) => productOrder(a.name, b.name));
const poolLabel = (pool, date = TODAY()) => isStockModeDay(date) || pool === 'stock' ? '現貨' : '半成品';
function productSummary(ledger, asOf = TODAY()) {
  const by = new Map(); for (const l of ledger.lots) { if (!by.has(l.product)) by.set(l.product, []); by.get(l.product).push(l); }
  return data.products.map(p => { const lots = by.get(p.name) || []; const usable = clampQty(lots.filter(x => x.expiryDate >= asOf).reduce((s, x) => s + x.remaining, 0)); const stock = clampQty(lots.filter(x => x.pool === 'stock' && x.expiryDate >= asOf).reduce((s, x) => s + x.remaining, 0)), semi = clampQty(usable - stock); const expired = clampQty(lots.filter(x => x.expiryDate < asOf).reduce((s, x) => s + x.remaining, 0)); const warning = clampQty(lots.filter(x => x.expiryDate >= asOf && x.expiryDate !== NO_EXPIRY && dayDiff(asOf, x.expiryDate) <= (x.pool === 'stock' ? data.settings.stockWarn : data.settings.semiWarn)).reduce((s, x) => s + x.remaining, 0)); const oldest = lots.filter(x => x.remaining > 0 && x.expiryDate >= asOf && x.expiryDate !== NO_EXPIRY).sort((a, b) => cmp(a.expiryDate, b.expiryDate))[0]?.expiryDate || ''; const produced = clampQty(lots.filter(x => x.source === 'production').reduce((s, x) => s + x.quantity, 0)); const opened = clampQty(lots.filter(x => x.source === 'opening').reduce((s, x) => s + x.quantity, 0)); const used = clampQty(lots.reduce((s, x) => s + x.shipped, 0)); return { ...p, usable, stock, semi, expired, warning, oldest, produced, opened, used }; }).sort((a, b) => productOrder(a.name, b.name));
}
// pool 'stock'：現貨剩「現貨提醒天數」以內是紅色；半成品照原本（7 天內紅、預警天數內黃）
function expiryStatus(expiry, qty, date = TODAY(), pool = '') { if (qty <= 0) return { label: '已用完', cls: 'other' }; if (expiry === NO_EXPIRY) return { label: '現貨', cls: 'future' }; const days = dayDiff(date, expiry); if (days < 0) return { label: '已過期', cls: 'expired' }; if (pool === 'stock') return days <= data.settings.stockWarn ? { label: days === 0 ? '今日到期' : `剩 ${days} 天`, cls: 'critical' } : { label: `剩 ${days} 天`, cls: 'ok' }; if (days <= 7) return { label: days === 0 ? '今日到期' : `剩 ${days} 天`, cls: 'critical' }; if (days <= data.settings.semiWarn) return { label: `剩 ${days} 天（半成品警示）`, cls: 'due' }; return { label: '正常', cls: 'ok' }; }

/* ---------- 表格與畫面 ---------- */
const badge = (label, cls) => `<span class="pill ${cls}">${esc(label)}</span>`;
const td = v => `<td>${v}</td>`;
const tdm = v => `<td class="mono">${esc(v || '—')}</td>`;
const tdWho = r => `<td class="who" title="${esc(r.editBy ? `最後修改：${r.editBy}` : '')}">${esc(r.by || '—')}${r.editBy && r.editBy !== r.by ? '＊' : ''}</td>`;
function table(columns, rows, empty = '尚無資料') {
  if (!rows.length) return `<div class="empty">${esc(loading() ? '正在讀取資料…' : empty)}</div>`;
  const more = rows.length > MAX_ROWS ? `<div class="more">共 ${rows.length} 筆，只顯示前 ${MAX_ROWS} 筆；請用搜尋縮小範圍，或匯出 CSV／Excel 查看全部。</div>` : '';
  return `<table class="data-table"><thead><tr>${columns.map(c => c.endsWith('#') ? `<th class="num">${esc(c.slice(0, -1))}</th>` : `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${rows.slice(0, MAX_ROWS).join('')}</tbody></table>${more}`;
}
function searchable(rows, term, fields) { const q = clean(term).toLowerCase(); return !q ? rows : rows.filter(r => fields.some(k => String(r[k] ?? '').toLowerCase().includes(q))); }
const permFor = type => type === 'shipment' ? 'ship' : 'produce';
const manageCol = type => can(permFor(type)) ? ['管理'] : [];
const manageCell = (kind, id) => String(id).startsWith('pt-') ? (can(permFor(kind)) ? td('<span class="pill other" title="入口網站同步的數字，要修改請在入口網站改後再同步">入口網站</span>') : '') : can(permFor(kind)) ? td(`<div class="segment">${kind === 'opening' ? `<button type="button" class="btn small" data-action="edit-${kind}" data-id="${esc(id)}">修改</button>` : ''}<button type="button" class="btn small danger" data-action="delete-${kind}" data-id="${esc(id)}">刪除</button></div>`) : '';

const VIEWS = { dashboard: ['營運總覽', '每日生產、出貨及批次有效日期，即時統整。'], opening: ['期初庫存建檔', '原始庫存按製作日期分開管理，不需擔心同批不同效期。'], production: ['每日生產紀錄', '入口網站同步帶入的每日生產，自動增加可出貨批次庫存。'], shipment: ['每日出貨紀錄', '入口網站同步帶入的實際揀貨，自動從有效期最近的庫存開始扣除。'], portal: ['入口網站同步', '從入口網站總表帶入每日半成品入庫（生產）與實際揀貨（出貨）。'], batches: ['批次庫存與效期', '依製作日期和有效日期追蹤每一批剩餘量。'], allocations: ['出貨扣批明細', '每張出貨單實際扣除了哪些製作日期，一目了然。'], products: ['產品庫存總表', '總庫存、近效期及過期量依產品清楚呈現。'], manage: ['資料與設定', '備份、效期預警及產品基本設定。'], users: ['人員與權限', '管理誰可以登入，以及每個人能做的事。'] };
VIEWS.picklist = ['今日揀貨單', '今天出庫（寄門市）和宅配要拿哪個效期幾個：宅配先拿最早到期的，比較新的寄門市。'];
VIEWS.adjust = ['半成品／現貨增減', '總公司半成品與現貨的增加、減少（入口網站帶入或手動登錄），庫存、轉現貨與出貨扣批跟著重算。'];
VIEWS.audit = ['庫存盤點', '照批次庫存與有效日期盤點，對齊帳上與實際的批號、效期。'];
VIEWS.batchrule = ['批號產生', '依批號規則，每天生產的自動帶入批號與有效日期。'];
for (const x of SHOPS) VIEWS['shop-' + x.id] = [`${x.name}門市庫存`, `${x.name}門市的入貨批號、銷售、報廢與到期日（出庫日起算），先到期先出。`];
function showView(view) {
  if (!VIEWS[view] || (view === 'users' && !isAdmin()) || (view === 'portal' && window.FEAuth && FEAuth.user() && !canPortal())) { view = 'dashboard'; if (location.hash && location.hash !== '#dashboard') try { history.replaceState(null, '', '#dashboard'); } catch (e) {} }
  const changed = currentView !== view; currentView = view;
  document.querySelectorAll('.section').forEach(e => e.classList.toggle('active', e.id === view));
  document.querySelectorAll('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  $('pageTitle').textContent = VIEWS[view][0]; $('pageSub').textContent = VIEWS[view][1];
  if (view === 'users') loadUsers();
  if (view === 'picklist' && !loading()) renderPickList();
  if (changed) try { window.scrollTo({ top: 0 }); } catch (e) {}
}
function go(view) { if (location.hash.slice(1) !== view) location.hash = view; else showView(view); }

let renderQueued = false;
function scheduleRender() { if (renderQueued) return; renderQueued = true; setTimeout(() => { renderQueued = false; render(); }, 0); }
function render() {
  const today = TODAY(), current = calculateLedger(today), full = calculateLedger(), groups = groupLots(current), prod = productSummary(current, today);
  renderDashboard(today, current, groups, prod); renderOpening(); renderProduction(); renderShipments(full); renderBatches(groups, today); renderAllocations(full); renderProducts(prod); renderSettings(); renderPortal(); renderShops(today); try { renderDailyCheck(today, full); } catch (e) { console.error('每日檢查', e); } renderBatchRule(today); renderAdjust(full); renderAudit(); if (currentView === 'picklist') renderPickList();
  $('productNames').innerHTML = byProductName(data.products).map(p => `<option value="${esc(p.name)}"></option>`).join('');
  const empty = !data.opening.length && !data.movements.length;
  $('welcome').hidden = loading() || !empty || !(isAdmin() || can('produce'));
  $('recordInfo').textContent = loading() ? '讀取中…' : `共 ${data.opening.length + data.movements.length} 筆紀錄｜${data.products.length} 項產品`;
  renderBanner();
}
function renderDashboard(today, current, groups, prod) {
  const todayProductions = data.movements.filter(x => x.type === 'production' && x.date === today).map(x => ({ quantity: x.quantity, unit: getUnit(x.product) }));
  const todayShip = data.movements.filter(x => x.type === 'shipment' && x.date === today).map(x => ({ quantity: current.shipments.get(x.id)?.shipped || 0, unit: getUnit(x.product) }));
  const usableProducts = prod.filter(x => x.usable > 0).length;
  const live = groups.filter(x => x.remaining > 0);
  // 效期預警：現貨剩「現貨提醒天數」以內、半成品 15 天內（期初現貨沒有效期不算）
  const isStk = x => x.pool === 'stock' || (x.batch && x.batch !== '—');
  const dueStock = live.filter(x => isStk(x) && x.expiryDate !== NO_EXPIRY && dayDiff(today, x.expiryDate) >= 0 && dayDiff(today, x.expiryDate) <= data.settings.stockWarn).length;
  const dueSemi = live.filter(x => !isStk(x) && dayDiff(today, x.expiryDate) >= 0 && dayDiff(today, x.expiryDate) <= semiWarnDays()).length, due = dueStock + dueSemi;
  const expired = live.filter(x => x.expiryDate < today).length;
  dashDue = { stock: dueStock, semi: dueSemi, expired };
  $('summaryCards').innerHTML = `<article class="kpi"><div class="kpi-label">今日生產量</div><div class="kpi-value">${unitsLabel(todayProductions)}</div><div class="kpi-desc">已登錄 ${todayProductions.length} 筆生產</div></article><article class="kpi"><div class="kpi-label">今日實際出貨量</div><div class="kpi-value">${unitsLabel(todayShip)}</div><div class="kpi-desc">已登錄 ${todayShip.length} 筆出貨需求</div></article><article class="kpi"><div class="kpi-label">目前有庫存產品</div><div class="kpi-value">${usableProducts}<span class="kpi-unit">種</span></div><div class="kpi-desc">所有庫存以產品個別單位計算</div></article><article class="kpi ${expired ? 'bad' : due ? 'warn' : ''}"><div class="kpi-label">效期預警批次</div><div class="kpi-value">${due}<span class="kpi-unit">批</span></div><div class="kpi-desc">現貨到期 ${dueStock}｜半成品到期 ${dueSemi}｜已過期 ${expired} 批</div></article>`;
  const shortCount = [...current.shipments.values()].filter(x => x.shortage > 0).length;
  const alert = $('shortageAlert'); alert.hidden = shortCount === 0; if (shortCount) alert.innerHTML = `目前有 <strong>${shortCount}</strong> 筆出貨未能足額分配。出貨缺口不列入實際出貨、不產生負庫存，請前往「每日出貨登錄」檢視。`;
  const chartDays = Array.from({ length: 7 }, (_, i) => addDays(today, i - 6));
  const trend = chartDays.map(d => ({ date: d, prod: data.movements.filter(m => m.type === 'production' && m.date === d).reduce((s, m) => s + m.quantity, 0), ship: data.movements.filter(m => m.type === 'shipment' && m.date === d).reduce((s, m) => s + (current.shipments.get(m.id)?.shipped || 0), 0) }));
  const max = Math.max(0, ...trend.flatMap(x => [x.prod, x.ship])); const h = v => v > 0 && max > 0 ? Math.max(2, Math.round(v / max * 100)) : 0;
  $('trendChart').innerHTML = trend.map(x => `<div class="chart-day${x.date === today ? ' today' : ''}" title="${x.date}：生產 ${fmt(x.prod)}，出貨 ${fmt(x.ship)}"><div class="chart-bars"><div class="bar produced" style="height:${h(x.prod)}%"></div><div class="bar shipped" style="height:${h(x.ship)}%"></div></div><span>${x.date === today ? '今天' : shortDate(x.date)}</span></div>`).join('');
  $('chartScale').textContent = max > 0 ? `最高柱 = ${fmt(max)}（混合單位時僅供趨勢參考）` : '近 7 天尚無生產或出貨';
  // 庫存效期預警：分「現貨到期」（剩現貨提醒天數以內）與「半成品到期」（15 天內），已過期的也列；每個品號一列
  const warnRows = [...byProductExpiry(groups).values()].map(p => ({ ...p, sx: p.exps.filter(e => e.kind === 'stock' && (isStockSoon(e, today) || isGone(e, today))), mx: p.exps.filter(e => e.kind === 'semi' && (isSemiSoon(e, today) || isGone(e, today))) })).filter(p => p.sx.length || p.mx.length).sort((a, b) => productOrder(a.product, b.product));
  const chips = (list, u) => list.length ? `<div class="exp-chips">${list.map(e => expChip(e, u, today)).join('')}</div>` : '<span class="who">—</span>';
  $('dashExpiry').innerHTML = table(['產品', `現貨到期（剩 ${data.settings.stockWarn} 天內）與已過期`, `半成品到期（${semiWarnDays()} 天內）與已過期`, '剩餘庫存#'], warnRows.map(p => `<tr>${td(`<strong>${esc(p.product)}</strong>`)}<td class="exp-cell">${chips(p.sx, p.unit)}</td><td class="exp-cell">${chips(p.mx, p.unit)}</td><td class="num">${fmt(p.total)} ${esc(p.unit)}</td></tr>`), '目前沒有快到期或已過期的現貨、半成品');
  // 近期出貨：最近 7 天，每個品號一列，各日期的出貨量列在同一列（有缺口的標紅）
  const since = addDays(today, -6), recent = data.movements.filter(x => x.type === 'shipment' && x.date <= today && x.date >= since);
  $('dashShipments').innerHTML = table(['產品', '最近 7 天出貨（日期新到舊）', '需求量#', '實際出貨#', '缺口#'], groupByProduct(recent, '', []).map(g => { const t = shipTotals(g.recs, current); return `<tr>${td(`<strong>${esc(g.product)}</strong>`)}${chipCell(g.recs, r => shipChip(r, current), 'shipment', g.product)}<td class="num">${fmt(t.req)} ${esc(getUnit(g.product))}</td><td class="num">${fmt(t.shipped)}</td><td class="num">${t.short ? badge(fmt(t.short), 'bad') : '—'}</td></tr>`; }), '最近 7 天沒有出貨紀錄');
}

/* ---------- 登錄紀錄：每個品號一列，各筆紀錄用標籤列在同一列，「明細」看每一筆並修改、刪除 ---------- */
const CHIP_MAX = 12;
const md = d => isDate(d) ? d.slice(5) : (d || '');
// 依品號分組並照 productOrder 排；搜尋字有對到品名時列出全部紀錄，否則只列出有對到的紀錄
function groupByProduct(recs, q, fields, recSort = (a, b) => cmp(b.date || b.entryDate, a.date || a.entryDate) || b.seq - a.seq) {
  const query = clean(q).toLowerCase(), m = new Map();
  for (const r of recs) { if (!m.has(r.product)) m.set(r.product, []); m.get(r.product).push(r); }
  const out = [];
  for (const [product, list] of m) {
    list.sort(recSort);
    const recs2 = !query || product.toLowerCase().includes(query) ? list : list.filter(r => fields.some(k => String(r[k] ?? '').toLowerCase().includes(query)));
    if (recs2.length) out.push({ product, all: list, recs: recs2 });
  }
  return out.sort((a, b) => productOrder(a.product, b.product));
}
const sumQ = (recs, f = r => r.quantity) => clampQty(recs.reduce((s, r) => s + (Number(f(r)) || 0), 0));
function chipCell(recs, chip, kind, product) {
  const more = recs.length > CHIP_MAX ? `<button type="button" class="pill other exp-chip linkchip" data-action="detail-${kind}" data-id="${esc(product)}">還有 ${recs.length - CHIP_MAX} 筆…</button>` : '';
  return `<td class="exp-cell"><div class="exp-chips">${recs.slice(0, CHIP_MAX).map(chip).join('')}${more}</div></td>`;
}
const detailBtn = (kind, product) => td(`<button type="button" class="btn small" data-action="detail-${kind}" data-id="${esc(product)}">明細${(kind !== 'opening' || !can(permFor(kind))) ? '' : '／修改'}</button>`);
const unitOf = r => esc(getUnit(r.product));
const lotLabel = r => r.batch && r.batch !== '—' ? r.batch : `製 ${md(r.manufactureDate)}`;
const openingChip = r => `<span class="pill ${r.pool === 'stock' ? 'future' : 'other'} exp-chip" title="${esc(`入帳 ${r.entryDate}｜製作 ${r.manufactureDate}｜效期 ${expShow(r.expiryDate)}${r.note ? '｜' + r.note : ''}${r.by ? '｜' + r.by : ''}`)}"><span class="mono">${esc(lotLabel(r))}</span> ${r.expiryDate === NO_EXPIRY ? '' : '效期 ' + esc(md(r.expiryDate)) + ' '}${esc(fmt(r.quantity))} ${unitOf(r)}</span>`;
const prodKind = r => r.pool === 'stock' ? '生產轉現貨' : /當天生產/.test(r.note) ? '當天生產' : /半成品入庫/.test(r.note) ? '半成品入庫' : '';
const prodChip = r => `<span class="pill ${r.pool === 'stock' ? 'future' : 'ok'} exp-chip" title="${esc(`${r.date}${r.batch !== '—' ? '｜批號 ' + r.batch : '｜半成品（轉現貨後才有批號）'}｜製作 ${r.manufactureDate}｜效期 ${expShow(prodExp(r))}${r.note ? '｜' + r.note : ''}${r.by ? '｜' + r.by : ''}`)}"><span class="mono">${esc(md(r.date))}</span> ${esc(fmt(r.quantity))} ${unitOf(r)}${prodKind(r) === '生產轉現貨' ? '（轉現貨）' : ''}</span>`;
function shipChip(r, ledger) { const s = ledger.shipments.get(r.id) || { shipped: 0, shortage: r.quantity }; return `<span class="pill ${s.shortage ? 'bad' : 'other'} exp-chip" title="${esc(`${r.date}｜${r.orderNo || '—'}｜需求 ${fmt(r.quantity)}｜實際出貨 ${fmt(s.shipped)}${s.shortage ? '｜缺 ' + fmt(s.shortage) : ''}${r.note ? '｜' + r.note : ''}`)}"><span class="mono">${esc(md(r.date))}</span> ${esc(fmt(r.quantity))} ${unitOf(r)}${s.shortage ? `（缺 ${esc(fmt(s.shortage))}）` : ''}</span>`; }
function shipTotals(recs, ledger) { let req = 0, shipped = 0, short = 0; for (const r of recs) { const s = ledger.shipments.get(r.id) || { shipped: 0, shortage: r.quantity }; req += r.quantity; shipped += s.shipped; short += s.shortage; } return { req: clampQty(req), shipped: clampQty(shipped), short: clampQty(short) }; }
function renderOpening() {
  const groups = groupByProduct(data.opening, $('openingFilter').value, ['batch', 'manufactureDate', 'entryDate', 'expiryDate', 'note', 'by'], (a, b) => cmp(b.entryDate, a.entryDate) || (a.expiryDate === NO_EXPIRY ? -1 : b.expiryDate === NO_EXPIRY ? 1 : cmp(a.expiryDate, b.expiryDate)) || b.seq - a.seq);
  $('openingCount').textContent = `共 ${groups.length} 項產品、${data.opening.length} 筆建檔；每個品號一列，點「明細」看每一筆${can('produce') ? '並修改、刪除' : ''}`;
  $('openingTable').innerHTML = table(['產品', '期初批次（批號、有效日期、數量）', '筆數#', '原始庫存合計#', '入帳日期', '明細'], groups.map(g => { const ds = g.recs.map(r => r.entryDate).sort(); return `<tr>${td(`<strong>${esc(g.product)}</strong>`)}${chipCell(g.recs, openingChip, 'opening', g.product)}<td class="num">${g.recs.length}</td><td class="num">${fmt(sumQ(g.recs))} ${esc(getUnit(g.product))}</td>${tdm(ds[0] === ds[ds.length - 1] ? ds[0] : `${md(ds[0])}～${md(ds[ds.length - 1])}`)}${detailBtn('opening', g.product)}</tr>`; }), '尚未建立期初庫存' + (can('produce') ? '，請使用上方表單新增' : ''));
}
function renderProduction() {
  const list = data.movements.filter(x => x.type === 'production');
  const groups = groupByProduct(list, $('productionFilter').value, ['date', 'batch', 'manufactureDate', 'expiryDate', 'note', 'by']);
  $('productionCount').textContent = `共 ${groups.length} 項產品、${list.length} 筆生產；每個品號一列，日期新的在前，點「明細」看每一筆${can('produce') ? '並修改、刪除' : ''}`;
  $('productionTable').innerHTML = table(['產品', '生產紀錄（日期新到舊，綠＝半成品／當天生產、藍＝生產轉現貨）', '筆數#', '生產合計#', '最近生產日', '明細'], groups.map(g => `<tr>${td(`<strong>${esc(g.product)}</strong>`)}${chipCell(g.recs, prodChip, 'production', g.product)}<td class="num">${g.recs.length}</td><td class="num">${fmt(sumQ(g.recs))} ${esc(getUnit(g.product))}</td>${tdm(g.recs[0].date)}${detailBtn('production', g.product)}</tr>`), '尚未登錄生產紀錄');
}
function renderShipments(ledger) {
  const list = data.movements.filter(x => x.type === 'shipment');
  const groups = groupByProduct(list, $('shipmentFilter').value, ['date', 'orderNo', 'note', 'by']);
  $('shipmentCount').textContent = `共 ${groups.length} 項產品、${list.length} 筆出貨；每個品號一列，日期新的在前（紅＝有缺口），點「明細」看每一筆${can('ship') ? '並修改、刪除' : ''}`;
  $('shipmentTable').innerHTML = table(['產品', '出貨紀錄（日期新到舊，紅＝有缺口）', '筆數#', '需求合計#', '實際出貨#', '缺口#', '最近出貨日', '明細'], groups.map(g => { const t = shipTotals(g.recs, ledger); return `<tr>${td(`<strong>${esc(g.product)}</strong>`)}${chipCell(g.recs, r => shipChip(r, ledger), 'shipment', g.product)}<td class="num">${g.recs.length}</td><td class="num">${fmt(t.req)} ${esc(getUnit(g.product))}</td><td class="num">${fmt(t.shipped)}</td><td class="num">${t.short ? badge(fmt(t.short), 'bad') : '—'}</td>${tdm(g.recs[0].date)}${detailBtn('shipment', g.product)}</tr>`; }), '尚未登錄出貨紀錄');
}
// 明細視窗：列出這個品號的每一筆紀錄（舊版的一筆一列），可以修改、刪除
async function openDetail(kind, product) {
  const ledger = calculateLedger(), unit = esc(getUnit(product));
  const byDate = (a, b) => cmp(b.date || b.entryDate, a.date || a.entryDate) || b.seq - a.seq;
  let title = '', html = '';
  if (kind === 'opening') {
    const rows = data.opening.filter(x => x.product === product).sort(byDate);
    title = `「${product}」的期初庫存（${rows.length} 筆）`;
    html = table(['入帳日期', '批號', '製作日期', '有效日期', '原始庫存#', '備註', '登錄人', ...manageCol('opening')], rows.map(x => `<tr>${tdm(x.entryDate)}${tdm(x.batch)}${tdm(x.manufactureDate)}${tdm(expShow(x.expiryDate))}<td class="num">${fmt(x.quantity)} ${unit}</td>${td(esc(x.note || '—'))}${tdWho(x)}${manageCell('opening', x.id)}</tr>`));
  } else if (kind === 'production') {
    const rows = data.movements.filter(x => x.type === 'production' && x.product === product).sort(byDate);
    title = `「${product}」的生產紀錄（${rows.length} 筆）`;
    html = table(['入庫日期', '類別', '批號', '製作日期', '有效日期', '數量#', '備註', '登錄人', ...manageCol('production')], rows.map(x => `<tr>${tdm(x.date)}${td(esc(prodKind(x) || '生產'))}${tdm(x.batch)}${tdm(x.manufactureDate)}${tdm(expShow(x.expiryDate))}<td class="num">${fmt(x.quantity)} ${unit}</td>${td(esc(x.note || '—'))}${tdWho(x)}${manageCell('production', x.id)}</tr>`));
  } else if (kind === 'shipment') {
    const rows = data.movements.filter(x => x.type === 'shipment' && x.product === product).sort(byDate);
    title = `「${product}」的出貨紀錄（${rows.length} 筆）`;
    html = table(['出貨日期', '出貨單號／客戶', '需求量#', '實際出貨#', '缺口', '扣貨批數#', '備註', '登錄人', ...manageCol('shipment')], rows.map(x => { const s = ledger.shipments.get(x.id) || { shipped: 0, shortage: x.quantity, allocations: [] }; return `<tr>${tdm(x.date)}${td(esc(x.orderNo || '—'))}<td class="num">${fmt(x.quantity)} ${unit}</td><td class="num">${fmt(s.shipped)}</td>${td(s.shortage ? badge(`${fmt(s.shortage)} 未配`, 'bad') : badge('足額', 'ok'))}<td class="num">${s.allocations.length}</td>${td(esc(x.note || '—'))}${tdWho(x)}${manageCell('shipment', x.id)}</tr>`; }));
  } else {
    const day = allocDay(), rows = allocationRows(ledger).filter(x => x.product === product && x.date === day);
    title = `「${product}」${day} 的出貨扣批明細（${rows.length} 筆）`;
    html = table(['出貨日', '出貨單號／客戶', '扣除批號', '製作日期', '有效日期', '數量#', '類別'], rows.map(x => `<tr>${tdm(x.date)}${td(esc(x.orderNo || '—'))}${x.kind === 'shortage' ? td(badge('未分配', 'bad')) : td(`<span class="mono">${esc(x.batch)}</span> ${badge(x.pool, x.pool === '現貨' ? 'future' : 'other')}`)}${tdm(x.manufactureDate)}${tdm(expShow(x.expiryDate))}<td class="num">${fmt(x.quantity)} ${esc(x.unit)}</td>${td(x.kind === 'shortage' ? badge('出貨缺口', 'bad') : badge('已分配', 'ok'))}</tr>`));
  }
  await modal({ title, html: `<div class="table-scroll">${html}</div>`, ok: '關閉', wide: true, noCancel: true });
}
const closeModal = () => { if (!$('modal').hidden) $('modalCancel').click(); };
// 每個產品一列：同一個有效日期合在一起，不同有效日期分開列（顏色＝效期狀態）；逐批號的明細用「匯出 CSV」
// 排列照 productOrder（品號開頭 CK、CC、CA、CS、CL）
// 半成品警示天數（現階段 15 天，「資料與設定」可改）
const semiWarnDays = () => data.settings.semiWarn || 15;
// 現貨到期：現貨剩「現貨提醒天數」以內（不含已過期）；半成品到期：半成品 15 天內（不含已過期）；已過期：兩種都算
const isGone = (e, today) => e.expiry !== NO_EXPIRY && dayDiff(today, e.expiry) < 0;
const isStockSoon = (e, today) => { if (e.kind !== 'stock' || e.expiry === NO_EXPIRY) return false; const d = dayDiff(today, e.expiry); return d >= 0 && d <= data.settings.stockWarn; };
const isSemiSoon = (e, today) => { if (e.kind !== 'semi' || e.expiry === NO_EXPIRY) return false; const d = dayDiff(today, e.expiry); return d >= 0 && d <= semiWarnDays(); };
let batchMode = 'all';
// 彙整成標籤：groups（groupLots 結果）→ Map(產品 → { product, unit, stock, semi, total, exps: [標籤] })，只算有剩的
//   現貨：每個「批號＋有效日期」一個標籤（kind 'stock'）；半成品：每個有效日期一個標籤（kind 'semi'，沒有批號，記製作日期）
function byProductExpiry(groups) {
  const byP = new Map();
  for (const g of groups) {
    if (!byP.has(g.product)) byP.set(g.product, { product: g.product, unit: g.unit, stock: 0, semi: 0, total: 0, exps: new Map() });
    if (!(g.remaining > 0)) continue;
    const p = byP.get(g.product), isStock = g.pool === 'stock' || (g.batch && g.batch !== '—'), key = isStock ? `S|${g.batch}|${g.expiryDate}` : `M|${g.expiryDate}`;
    if (!p.exps.has(key)) p.exps.set(key, { kind: isStock ? 'stock' : 'semi', expiry: g.expiryDate, batch: isStock ? g.batch : '', mfgs: new Set(), stock: 0, semi: 0, total: 0 });
    const e = p.exps.get(key), k = g.pool === 'stock' ? 'stock' : 'semi';
    e[k] = clampQty(e[k] + g.remaining); e.total = clampQty(e.total + g.remaining); e.mfgs.add(g.manufactureDate);
    p[k] = clampQty(p[k] + g.remaining); p.total = clampQty(p.total + g.remaining);
  }
  // 排序：期初現貨（沒有效期）在最前面，其他照有效日期由早到晚；同一天現貨在前
  for (const p of byP.values()) p.exps = [...p.exps.values()].sort((a, b) => (a.expiry === NO_EXPIRY ? 0 : 1) - (b.expiry === NO_EXPIRY ? 0 : 1) || cmp(a.expiry, b.expiry) || (a.kind === 'stock' ? 0 : 1) - (b.kind === 'stock' ? 0 : 1) || cmp(a.batch, b.batch));
  return byP;
}
// 標籤（顏色＝效期狀態）：現貨寫批號＋有效日期；半成品寫製作日期＋有效日期
function expChip(e, unit, today) {
  const s = expiryStatus(e.expiry, e.total, today, e.kind === 'stock' ? 'stock' : ''), mfg = [...e.mfgs].sort(), q = `${esc(fmt(e.total))} ${esc(unit)}`;
  if (e.kind === 'stock') {
    if (e.expiry === NO_EXPIRY) return `<span class="pill ${s.cls} exp-chip" title="期初現貨（入口網站帶入，沒有批號與效期資料）"><span class="mono">期初現貨</span> ${q}</span>`;
    return `<span class="pill ${s.cls} exp-chip" title="${esc(`現貨｜批號 ${e.batch}｜製作（轉現貨）${mfg.join('、')}｜有效日期 ${e.expiry}｜${s.label}`)}"><span class="mono">${esc(e.batch)}</span> 現貨・效期 <span class="mono">${esc(e.expiry)}</span>・${q}</span>`;
  }
  return `<span class="pill ${s.cls} exp-chip" title="${esc(`半成品（轉現貨後才有批號）｜製作 ${mfg.join('、')}｜有效日期 ${e.expiry}｜${s.label}`)}"><span class="mono">製 ${esc(md(mfg[0]))}</span> 半成品・效期 <span class="mono">${esc(e.expiry)}</span>・${q}</span>`;
}
function renderBatches(groups, today) {
  const byP = byProductExpiry(groups), sw = data.settings.stockWarn;
  // 篩選：全部｜現貨到期（剩現貨提醒天數以內）｜半成品到期（15 天內）｜已過期；篩選時每列只顯示符合的有效日期
  const inRange = (e, m) => m === 'stockSoon' ? isStockSoon(e, today) : m === 'semiSoon' ? isSemiSoon(e, today) : isGone(e, today);
  const inMode = e => batchMode === 'all' || inRange(e, batchMode);
  const MODES = { stockSoon: [`現貨到期（剩 ${sw} 天內）`, 'batchStockN'], semiSoon: [`半成品到期（${semiWarnDays()} 天內）`, 'batchSemiN'], expired: ['已過期', 'batchExpN'] };
  // 按鈕上的紅色數字：幾項產品（品號）有現貨到期／半成品到期／已過期的庫存
  for (const [m, [lab, id]] of Object.entries(MODES)) {
    const n = [...byP.values()].filter(p => p.exps.some(e => inRange(e, m))).length, el = $(id);
    el.hidden = !n; el.textContent = n; el.parentElement.title = n ? `${n} 項產品${lab}` : `沒有${lab}的產品`;
  }
  const list = [...byP.values()].map(p => { const all = p.exps, exps = all.filter(inMode); return { ...p, exps, match: clampQty(exps.reduce((s, e) => s + e.total, 0)), expText: all.map(e => `${e.expiry} ${e.batch}`).join(' ') }; });
  const base = batchMode !== 'all' ? list.filter(p => p.exps.length) : $('batchLive').checked ? list.filter(p => p.total > 0) : list;
  const rows = searchable(base, $('batchFilter').value, ['product', 'expText']).sort((a, b) => (a.total > 0 ? 0 : 1) - (b.total > 0 ? 0 : 1) || productOrder(a.product, b.product));
  const nExp = list.reduce((s, p) => s + p.exps.length, 0), modeName = (MODES[batchMode] || [''])[0];
  document.querySelectorAll('#batchSeg [data-bmode]').forEach(b => b.classList.toggle('on', b.dataset.bmode === batchMode));
  $('batchCount').textContent = batchMode === 'all' ? `目前有庫存的產品 ${list.filter(p => p.total > 0).length} 項、共 ${nExp} 個批次；${stockFromDate() && stockFromDate() <= TODAY() ? `全現貨模式（${md(stockFromDate())} 起）：現貨有效日期＝製作日＋29 天` : `現貨有效日期＝轉現貨日＋${stockDaysOf()} 天`}，半成品＝製作日期＋保存天數；依品號 ${SORT_PREFIXES.join('、')} 排列` : `${modeName}：${base.length} 項產品、${nExp} 個批次，共 ${fmt(clampQty(base.reduce((s, p) => s + p.match, 0)))} 個`;
  const cell = (list, u) => `<td class="exp-cell">${list.length ? `<div class="exp-chips">${list.map(e => expChip(e, u, today)).join('')}</div>` : '<span class="who">—</span>'}</td>`;
  $('batchTable').innerHTML = table(['產品', `現貨（批號・有效日期；可放 ${stockDaysOf()} 天）`, '半成品（製作日期・有效日期）', '現貨#', '半成品#', '剩餘庫存#'], rows.map(p => `<tr>${td(`<strong>${esc(p.product)}</strong>`)}${cell(p.exps.filter(e => e.kind === 'stock'), p.unit)}${cell(p.exps.filter(e => e.kind === 'semi'), p.unit)}<td class="num">${p.stock ? fmt(p.stock) : '—'}</td><td class="num">${p.semi ? fmt(p.semi) : '—'}</td><td class="num">${fmt(p.total)} ${esc(p.unit)}</td></tr>`), batchMode === 'all' ? '尚無批次庫存紀錄' : `目前沒有${modeName}的庫存`);
}
function allocationRows(ledger) { const rows = []; for (const sh of [...data.movements.filter(x => x.type === 'shipment')].sort((a, b) => cmp(b.date, a.date) || productOrder(a.product, b.product) || b.seq - a.seq)) { const r = ledger.shipments.get(sh.id); if (!r) continue; for (const a of r.allocations) rows.push({ date: sh.date, orderNo: sh.orderNo || '', product: sh.product, batch: a.batch, pool: poolLabel(a.pool, sh.date), manufactureDate: a.manufactureDate, expiryDate: a.expiryDate, quantity: a.quantity, unit: getUnit(sh.product), kind: 'allocated' }); if (r.shortage) rows.push({ date: sh.date, orderNo: sh.orderNo || '', product: sh.product, batch: '未分配', manufactureDate: '', expiryDate: '', quantity: r.shortage, unit: getUnit(sh.product), kind: 'shortage' }); } return rows; }
// 出貨扣批明細：一次看一天（預設最近一天有出貨的日子），每個品號一列，列出那天扣了哪些批號／製作日期（現貨／半成品）
let allocDate = '';
const shipDates = () => [...new Set(data.movements.filter(x => x.type === 'shipment').map(x => x.date))].sort();
function allocDay() { if (isDate(allocDate)) return allocDate; const t = TODAY(), ds = shipDates().filter(d => d <= t); return ds.length ? ds[ds.length - 1] : t; }
function renderAllocations(ledger) {
  renderTxRecon(ledger, allocDay());
  const day = allocDay(), dates = shipDates(), prev = dates.filter(d => d < day).pop(), next = dates.find(d => d > day);
  const di = $('allocationDate'); if (document.activeElement !== di) di.value = day;
  for (const [id, d] of [['allocPrev', prev], ['allocNext', next]]) { const b = $(id); b.disabled = !d; b.dataset.date = d || ''; b.title = d ? `跳到 ${d}` : '沒有更多有出貨的日子'; }
  const byP = new Map();
  for (const x of allocationRows(ledger)) {
    if (x.date !== day) continue;
    if (!byP.has(x.product)) byP.set(x.product, { product: x.product, parts: new Map(), short: 0, orders: new Set(), text: '' });
    const g = byP.get(x.product); if (x.orderNo) g.orders.add(x.orderNo);
    if (x.kind === 'shortage') { g.short = clampQty(g.short + x.quantity); continue; }
    const lab = lotLabel(x), k = lab + '|' + x.pool, a = g.parts.get(k) || { lab, pool: x.pool, q: 0, exp: x.expiryDate, mfg: x.manufactureDate };
    a.q = clampQty(a.q + x.quantity); g.parts.set(k, a); g.text += ` ${lab} ${x.pool} ${x.manufactureDate} ${x.orderNo}`;
  }
  const reqOf = new Map(); for (const r of data.movements) if (r.type === 'shipment' && r.date === day) reqOf.set(r.product, clampQty((reqOf.get(r.product) || 0) + r.quantity));
  const rows = searchable([...byP.values()], $('allocationFilter').value, ['product', 'text']).sort((a, b) => productOrder(a.product, b.product));
  const tot = (list, f) => clampQty(list.reduce((s, g) => s + f(g), 0)), qOf = g => tot([...g.parts.values()], a => a.q);
  const stockQ = tot(rows, g => tot([...g.parts.values()].filter(a => a.pool === '現貨'), a => a.q)), allQ = tot(rows, qOf), shortQ = tot(rows, g => g.short);
  $('allocationCount').textContent = rows.length ? `${day}：${rows.length} 項產品，扣貨 ${fmt(allQ)} 個（現貨 ${fmt(stockQ)}、半成品 ${fmt(clampQty(allQ - stockQ))}）${shortQ ? `，缺口 ${fmt(shortQ)} 個` : ''}；用上方的日期或「前一天／後一天」切換` : `${day} 沒有出貨扣批紀錄`;
  const chip = a => `<span class="pill ${a.pool === '現貨' ? 'future' : 'other'} exp-chip" title="${esc(`${a.pool}｜${a.lab}｜製作 ${a.mfg}｜效期 ${expShow(a.exp)}`)}"><span class="mono">${esc(a.lab)}</span> ${esc(a.pool)} ×${esc(fmt(a.q))}</span>`;
  $('allocationTable').innerHTML = table(['產品', `${md(day)} 扣的批號／製作日期（先到期先扣）`, '出貨需求#', '扣貨#', '缺口#', '明細'], rows.map(g => `<tr>${td(`<strong>${esc(g.product)}</strong>`)}<td class="exp-cell"><div class="exp-chips">${[...g.parts.values()].map(chip).join('')}${g.short ? `<span class="pill bad exp-chip">缺 ${esc(fmt(g.short))}</span>` : ''}</div></td><td class="num">${fmt(reqOf.get(g.product) || 0)}</td><td class="num">${fmt(qOf(g))} ${esc(getUnit(g.product))}</td><td class="num">${g.short ? badge(fmt(g.short), 'bad') : '—'}</td>${detailBtn('allocation', g.product)}</tr>`), `${day} 沒有出貨扣批紀錄`);
}
/* ---------- 今日揀貨單（總公司，2026-12-02 起） ----------
   今天出庫（寄門市）和宅配要拿哪個效期幾個。數量用入口網站 daily-summary 的需求分開欄位（入口網站同步時存在 settings 'demand'，只存今天）：
   出庫＝demandOutbound、宅配今＝demandHomeToday、專屬宅配＝demandSpecial（另外生產，不從現貨分，只列數量）。
   效期：照現在的帳，把那天的出貨先拿掉（那天的生產、增減照算），剩下的庫存照先到期先出分——宅配先拿最早到期的，再分給出庫
   （使用者決定：門市入貨後還要再賣 15 天，比較新的寄門市）。之前就有的庫存先、當天生產的最後；期初現貨（沒有效期）當最舊的。擺盤不列。 */
function pickListData() {
  const dm = FEStore.get('settings', 'demand') || {}, day = isDate(dm.date) ? dm.date : '';
  if (!day || !dm.rows) return { day, dm, rows: [] };
  const L = calculateLedger(day, { ...data, movements: data.movements.filter(m => !(m.type === 'shipment' && m.date === day)) });
  const byCode = new Map(); for (const p of data.products) { if (p.virtual) continue; const c = productCodeOf(p.name).toUpperCase(); if (!byCode.has(c)) byCode.set(c, p); }
  const old = l => l.source === 'opening' || l.entryDate < day ? 0 : 1, noExp = l => l.expiryDate === NO_EXPIRY ? 0 : 1, rows = [];
  for (const [code, v] of Object.entries(dm.rows)) {
    const [out, home, special, , nm] = v, p = byCode.get(code), name = p ? p.name : `${code} ${nm || ''}`.trim();
    if (isExcluded(name) || !(out > 0 || home > 0 || special > 0)) continue;
    const lots = p ? L.lots.filter(l => l.product === p.name && l.remaining > 1e-7 && l.entryDate <= day && (l.expiryDate === NO_EXPIRY || l.expiryDate >= day)).map(l => ({ l, left: l.remaining }))
      .sort((a, b) => old(a.l) - old(b.l) || noExp(a.l) - noExp(b.l) || cmp(a.l.expiryDate, b.l.expiryDate) || cmp(a.l.manufactureDate, b.l.manufactureDate) || cmp(a.l.entryDate, b.l.entryDate)) : [];
    const take = need => {
      const parts = [];
      for (const x of lots) {
        if (need <= 1e-7) break; if (x.left <= 1e-7) continue;
        const q = clampQty(Math.min(need, x.left)); x.left = clampQty(x.left - q); need = clampQty(need - q);
        const b = x.l.expiryDate === NO_EXPIRY ? '' : lotBatchOn(x.l, x.l.entryDate) || '', k = `${x.l.expiryDate}|${b}`, o = parts.find(y => y.k === k);
        if (o) o.q = clampQty(o.q + q); else parts.push({ k, exp: x.l.expiryDate, batch: b, q });
      }
      return { parts, short: need };
    };
    const H = take(home), O = take(out); // 宅配先拿最早到期的，剩下的給出庫
    rows.push({ code, name, out, home, special, H, O, short: clampQty(H.short + O.short) });
  }
  rows.sort((a, b) => productOrder(a.code, b.code));
  return { day, dm, rows };
}
const pickExpLab = x => x.exp === NO_EXPIRY ? '期初現貨' : `效期 ${md(x.exp)}`;
function renderPickList() {
  const box = $('pickTable'), info = $('pickInfo'); if (!box) return;
  const { day, dm, rows } = pickListData();
  if (!day) { info.textContent = '還沒有今天的需求資料'; box.innerHTML = '<div class="empty">入口網站同步時會帶入今天的出庫、宅配需求。按右上角「重新同步」。</div>'; return; }
  const chips = (parts, cls) => parts.map(x => `<span class="pill ${cls} exp-chip"><span class="mono">${esc(pickExpLab(x))}</span>${x.batch ? `・<span class="mono">${esc(x.batch)}</span>` : ''} ×${esc(fmt(x.q))}</span>`).join('');
  const tot = f => clampQty(sumQ(rows, f));
  info.textContent = `${day}${day !== TODAY() ? '（不是今天：今天的需求還沒同步進來）' : ''}・總表${dm.status === 'locked' ? '已鎖帳' : '還沒鎖帳，數字可能會變'}：宅配 ${fmt(tot(r => r.home))} 個、出庫 ${fmt(tot(r => r.out))} 個、專屬宅配 ${fmt(tot(r => r.special))} 個（${rows.length} 項產品）；上次同步 ${dm.at ? new Date(dm.at).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' }) : '—'}。宅配先拿最早到期的，比較新的寄門市；專屬宅配另外生產，只列數量。`;
  box.innerHTML = table(['產品', '宅配今#', '宅配要拿（效期・批號）', '出庫#', '出庫要拿（效期・批號）', '專屬宅配#', '不夠#'], rows.map(r => `<tr class="${r.short ? 'row-on' : ''}">${td(`<strong>${esc(r.name)}</strong>`)}<td class="num">${r.home ? fmt(r.home) : '—'}</td><td class="exp-cell"><div class="exp-chips">${chips(r.H.parts, 'other') || '—'}</div></td><td class="num">${r.out ? fmt(r.out) : '—'}</td><td class="exp-cell"><div class="exp-chips">${chips(r.O.parts, 'future') || '—'}</div></td><td class="num">${r.special ? fmt(r.special) : '—'}</td><td class="num">${r.short ? badge(fmt(r.short), 'bad') : '—'}</td></tr>`), '今天沒有出庫或宅配');
}
// 列印：開一個只有揀貨單的視窗（A4 直式），最後一欄留給揀貨的人打勾
function pickPrint() {
  const { day, dm, rows } = pickListData(); if (!day) { toast('還沒有今天的需求資料', true); return; }
  const lab = parts => parts.map(x => esc(`${pickExpLab(x)}${x.batch ? `（${x.batch}）` : ''} ×${fmt(x.q)}`)).join('<br>') || '—';
  const body = rows.map(r => `<tr><td>${esc(r.name)}</td><td class="n">${r.home ? fmt(r.home) : ''}</td><td>${r.home ? lab(r.H.parts) : ''}</td><td class="n">${r.out ? fmt(r.out) : ''}</td><td>${r.out ? lab(r.O.parts) : ''}</td><td class="n">${r.special ? fmt(r.special) : ''}</td><td class="n">${r.short ? fmt(r.short) : ''}</td><td></td></tr>`).join('');
  const w = window.open('', '_blank'); if (!w) { toast('瀏覽器擋住了新視窗，請允許這個網站開彈出視窗', true); return; }
  w.document.write(`<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><title>今日揀貨單 ${esc(day)}</title><style>body{font-family:"Noto Sans TC","PingFang TC","Microsoft JhengHei",sans-serif;color:#1E160E;margin:16px}h1{font-size:18px;color:#0F3F25;margin:0 0 4px}p{font-size:12px;margin:0 0 10px}table{border-collapse:collapse;width:100%;font-size:12px}th,td{border:1px solid #4A7C59;padding:4px 6px;vertical-align:top;text-align:left}th{background:#F5EDD8;color:#0F3F25}.n{text-align:right;white-space:nowrap}@page{size:A4 portrait;margin:10mm}</style></head><body><h1>今日揀貨單 ${esc(day)}</h1><p>總表${dm.status === 'locked' ? '已鎖帳' : '還沒鎖帳'}；宅配先拿最早到期的，比較新的寄門市；專屬宅配另外生產。列印 ${esc(new Date().toLocaleString('zh-TW'))}</p><table><thead><tr><th>產品</th><th>宅配今</th><th>宅配要拿</th><th>出庫</th><th>出庫要拿</th><th>專屬宅配</th><th>不夠</th><th>拿好</th></tr></thead><tbody>${body}</tbody></table><script>window.onload=function(){window.print()}<\/script></body></html>`);
  w.document.close();
}
// 交易明細核對（總公司）：這一天（排單日）總表的實際揀貨 vs 交易明細的數量與批號
// 交易明細照開單日扣（不對排單表）的第一天：揀貨總表 11/30 起沒有排單（2026-12-02 改）
const TX_OPEN_FROM = '2026-11-30';
const allocBatch = (a, day) => a.expiryDate === NO_EXPIRY ? '期初現貨' : (a.batch && a.batch !== '—' ? a.batch : makeBatch(a.product, day) || '—');
const txBatchLab = b => b === '—' ? '沒寫批號' : batchMd(b) ? `${b.slice(4, 6)}（${batchMd(b)}）` : b;
// 交易明細核對的資料（每個品號第一段一列）：總表需求 req、交易明細 det（客人）、寄門市 shop（門市入貨，排單日＝這天）、App 扣的批號 app、批號對不上 miss
// adj＝調整明細表上總公司的出庫、領取：寄門市的調撥（出庫）和其他出庫（例如 KA-20 3 個）都在裡面。
// gap＝總表 −（明細＋調整單）：整天的出庫跟總表核對；那天的調整明細表還沒匯時，先用寄門市（揀貨總表）代替調整單（2026-11-23 起，之前兩個都扣、重複算）
// full＝這天的明細到齊了（這天和隔天開單的交易明細都匯入了：很多訂單揀貨隔天才開單）；due＝還缺哪幾天開單的明細
function txReconData(ledger, day) {
  const recs = data.txbs.filter(r => r.date === day && !r.unmatched), unm = data.txbs.filter(r => r.unmatched && r.tx === day);
  const by = new Map(), g = bc => { if (!by.has(bc)) by.set(bc, { code: bc, req: 0, det: {}, app: {}, miss: 0, none: 0, shop: 0, adj: 0 }); return by.get(bc); };
  const mk = FEStore.get('settings', 'sys-' + day), hasAdj = !!mk; for (const [c, q] of Object.entries((mk && mk.hqOut) || {})) g(c).adj = clampQty(Number(q) || 0);
  for (const r of recs) { const x = g(r.code); for (const [b, q] of Object.entries(r.batches)) x.det[b] = clampQty((x.det[b] || 0) + q); }
  for (const sh of data.movements) {
    if (sh.type !== 'shipment' || sh.date !== day) continue;
    const x = g(baseCode(sh.product)), L = ledger.shipments.get(sh.id); x.req = clampQty(x.req + sh.quantity); if (!L) continue;
    for (const a of L.allocations) { const b = allocBatch(a, day); x.app[b] = clampQty((x.app[b] || 0) + a.quantity); }
    if (L.tx) { x.miss = clampQty(x.miss + Object.values(L.txMiss || {}).reduce((t, v) => t + v, 0)); x.none = clampQty(x.none + (L.txNone || 0)); }
  }
  for (const r of data.shops) if (r.type === 'in' && String(r.id).startsWith('pt-in-') && shopFrom(r) === day) { const x = g(baseCode(r.product)); x.shop = clampQty(x.shop + r.quantity); }
  const rows = [...by.values()].map(x => { const detQ = sumQ(Object.values(x.det), v => v); return { ...x, detQ, gap: clampQty(x.req - detQ - (hasAdj ? x.adj : x.shop)) }; }).sort((a, b) => productOrder(a.code, b.code));
  // 照開單日扣的日子（TX_OPEN_FROM 起）只要那天開單的明細；以前照排單日的要那天和隔天開單的都匯入
  const byTx = day >= TX_OPEN_FROM, txDays = new Set(data.txbs.map(t => t.tx)), due = (byTx ? [day] : [day, addDays(day, 1)]).filter(t => !txDays.has(t) && !txNoneOn(t));
  return { recs, unm, rows, full: !due.length, due, hasAdj, byTx };
}
function renderTxRecon(ledger, day) {
  const box = $('txRecon'), info = $('txInfo'); if (!box) return;
  const R = txReconData(ledger, day), { recs, unm } = R;
  const src = new Map(); for (const r of recs) src.set(r.tx, clampQty((src.get(r.tx) || 0) + sumQ(Object.values(r.batches), v => v)));
  const unmQ = sumQ(unm, r => sumQ(Object.values(r.batches), v => v));
  if (!recs.length) {
    info.textContent = `跟上面同一天（${day}）。這天還沒有交易明細，批號照先到期先出`;
    box.innerHTML = `<div class="empty">${unm.length ? `${md(day)} 開單的交易明細有 ${fmt(unmQ)} 個對不到排單表（見下方）。` : ''}按「匯入系統報表」選前一天的交易明細表（和調整明細表）：總公司（倉庫 1）的數量照總表、批號照明細扣，對不上的會列在這裡。</div>${unm.length ? txUnmatchedHtml(unm) : ''}`;
    return;
  }
  const chips = (m, cls) => Object.entries(m).sort((a, b) => cmp(a[0], b[0])).map(([b, q]) => `<span class="pill ${cls} exp-chip" title="${esc(b)}"><span class="mono">${esc(txBatchLab(b))}</span> ×${esc(fmt(q))}</span>`).join('');
  const issue = x => x.miss || (R.full && x.gap);
  const rows = R.rows.map(x => {
    const ok = !x.miss && !x.gap;
    const st = ok ? badge('一致', 'ok') : [x.miss ? `<span title="交易明細上的批號，App 庫存裡沒有或不夠；數量已照先到期先出改扣別批（庫存跟總表一致），常見原因是前一天開單的明細還沒匯入">${badge(`批號對不上 ${fmt(x.miss)}`, 'bad')}</span>` : '', x.gap ? `<span title="${esc(x.gap > 0 ? '總表的出貨比交易明細＋調整單（總公司出庫、領取）多：試吃、還沒開單（等隔天的明細）、調整明細表還沒匯、總表打錯…' : '交易明細＋調整單比總表的出貨多：總表少記、出庫日期跟揀貨日不同…')}">${badge(x.gap > 0 ? `總表多 ${fmt(x.gap)}` : `明細＋出庫多 ${fmt(-x.gap)}`, R.full ? 'due' : 'other')}</span>` : ''].filter(Boolean).join(' ');
    return `<tr class="${issue(x) ? 'row-on' : ''}">${td(`<strong class="mono">${esc(x.code)}</strong>`)}<td class="num">${fmt(x.req)}</td><td class="num">${fmt(x.detQ)}</td><td class="num">${fmt(x.shop)}</td><td class="num">${x.adj ? fmt(x.adj) : '—'}</td><td class="num">${x.gap ? fmt(x.gap) : '—'}</td><td class="exp-cell"><div class="exp-chips">${chips(x.det, 'other') || '—'}</div></td><td class="exp-cell"><div class="exp-chips">${chips(x.app, 'future') || '—'}</div></td>${td(st)}</tr>`;
  });
  const tot = f => clampQty(R.rows.reduce((t, x) => t + f(x), 0)), bad = R.rows.filter(issue).length;
  info.textContent = `跟上面同一天（${day}）：總表 ${fmt(tot(x => x.req))} 個＝交易明細 ${fmt(tot(x => x.detQ))} 個（${[...src.entries()].sort().map(([t, q]) => `${md(t)} 開單 ${fmt(q)}`).join('、')}）${R.hasAdj ? `＋調整單（總公司出庫、領取，含寄門市的調撥）${fmt(tot(x => x.adj))} 個（揀貨總表寄門市 ${fmt(tot(x => x.shop))} 個）` : `＋寄門市 ${fmt(tot(x => x.shop))} 個（這天的調整明細表還沒匯，先用揀貨總表的寄門市）`}${tot(x => x.gap) ? `，差 ${fmt(tot(x => x.gap))} 個` : ''}；${R.full ? '明細已到齊' : `還缺 ${R.due.map(md).join('、')} 開單的明細${R.byTx ? '' : '（很多訂單揀貨隔天才開單）'}，差的數字先參考就好`}${R.byTx ? '。交易明細照開單日扣（不對排單表），隔天才開單的訂單算在隔天，所以「差」和「批號對不上」只是參考' : ''}${bad ? `；${bad} 項要看` : '；沒有要處理的'}`;
  box.innerHTML = table(['品號', '總表需求#', '明細#', '寄門市#', '調整單#', '差#', '明細的批號', 'App 扣的批號（明細優先，剩下的先到期先出）', '核對'], rows, '') + (unm.length ? txUnmatchedHtml(unm) : '');
}
function txUnmatchedHtml(unm) {
  const q = sumQ(unm, r => sumQ(Object.values(r.batches), v => v)), ords = [...new Set(unm.flatMap(r => r.orders || []))];
  return `<p class="modal-note" style="margin:10px 14px"><button type="button" class="btn small need-ship" data-action="tx-rematch" style="float:right;margin-left:8px">改成照開單日扣</button>這天開單、舊版匯入時對不到排單表的明細 ${fmt(q)} 個，還沒拿來扣（下次匯入系統報表時會自動改成照開單日扣，也可以按右邊的按鈕）：${esc(unm.map(r => `${r.code} ×${fmt(sumQ(Object.values(r.batches), v => v))}`).join('、'))}${ords.length ? `（訂單 ${esc(ords.slice(0, 6).join('、'))}${ords.length > 6 ? '…' : ''}）` : ''}</p>`;
}
const WEEK = ['週日', '週一', '週二', '週三', '週四', '週五', '週六'];
/* ---------- 每日檢查（營運總覽最上面，2026-11-20 起） ----------
   最近 7 天（昨天往前）每天一列，看每一步有沒有做、哪裡要處理：
   入口網站同步（那天有總表帶入的紀錄）、交易明細（那天開單的有沒有匯）、調整明細（那天的有沒有匯；匯入時存在 settings「sys-日期」）、
   總公司核對（那天排單：批號對不上、總表 vs 明細＋寄門市；明細要那天和隔天開單的都匯入才算到齊）、
   生產 vs 總表（調整明細表的生產 vs 總表的半成品轉現貨＋生產轉現貨＋現貨增加，照現在的資料即時比）、
   門市（入貨、銷售、缺口、待確認、入庫單 vs 入貨）。下面一行是今天的到期提醒。按格子跳到那一頁那一天。 */
let dashDue = { stock: 0, semi: 0, expired: 0 };
const shopAlertN = {};
const sysMark = d => FEStore.get('settings', 'sys-' + d);
// 交易明細表匯過、那天總公司沒有開單（例如週末：檔案裡只有門市的列或運費）：記在 imk-日期 的 hqNone（2026-12-09 起），每日檢查標「沒有開單」、不算沒匯
const txNoneOn = d => { const r = FEStore.get('settings', 'imk-' + d); return !!(r && r.hqNone); };
// 門市入庫單對揀貨總表的排單（每個品號第一段）：picks／recvs＝{ 日期: { 品號: 數量 } }。入庫照日期先後，先補最早還沒收齊的排單（入庫日前 2 天到當天），
// 一天的排單可以分好幾張入庫單收。回傳 need（排單還沒收到的）、surplus（入庫單多出來的＝揀貨總表沒有）、used（每個入庫日補了哪幾天的排單）
// 晚到的入庫（2026-12-08 起）：補完入庫日前 2 天到當天的排單還多的，再補入庫日前 3～RECV_LATE 天還沒收齊的排單（早的先），
// 照原本的排單算（入貨日、批號、可販售期都照排單），不記成入庫少收＋多收補記。
// 12/04 寄 A11 的 81 個 12/07 才入庫，之前被記成 12/04 入庫少收＋12/07 多收補記（品項待確認、沒有批號、可販售期從 12/07 起算，晚了 3 天）
const RECV_LATE = 7;
const recvLateDays = d => { const o = []; for (let k = RECV_LATE; k >= 3; k--) o.push(addDays(d, -k)); return o; };
function recvMatch(picks, recvs) {
  const need = {}, surplus = {}, used = {}; for (const [d, m] of Object.entries(picks)) need[d] = { ...m };
  for (const d of Object.keys(recvs).sort()) for (const [c, q0] of Object.entries(recvs[d] || {})) {
    let q = Number(q0) || 0;
    for (const p of [addDays(d, -2), addDays(d, -1), d, ...recvLateDays(d)]) { if (q <= 1e-7) break; const n = (need[p] && need[p][c]) || 0; if (n <= 1e-7) continue; const t = clampQty(Math.min(n, q)); need[p][c] = clampQty(n - t); q = clampQty(q - t); (used[d] = used[d] || new Set()).add(p); }
    if (q > 1e-7) (surplus[d] = surplus[d] || {})[c] = clampQty(q);
  }
  return { need, surplus, used };
}
// 門市入貨的入庫狀態（2026-12-02 起，不另外存、每次照資料算）：入口網站帶進來的入貨（排單日）對調整明細表的入庫單
// （sys-日期 的 recv；入庫日前 2 天到當天、照品號第一段，跟 recvMatch 一樣）。入庫單只有品號第一段，所以同一天同一個品號第一段（一般品和烙印）一起判斷：
//   wait 待入庫：帶進來了、入庫單還沒對齊（批號推定、待確認）；ok 已入庫：入庫單對齊了（數量確認）；
//   short 少收：排單日起 3 天的調整明細表都匯了、還沒收齊（已照入庫單扣回＝入庫少收紀錄）；over 多收：照入庫單補記的入貨（adj-in-）
// 盤點歸零日（含）以前的、盤盈、期初不算。回傳 Map(入貨紀錄 id → { st, got, tot, day })
const RECV_ST = { wait: ['待入庫', 'due'], ok: ['已入庫', 'ok'], short: ['少收', 'bad'], over: ['多收補記', 'other'] };
let recvStMemo = { data: null, m: new Map() };
function shopRecvStatus(sid) {
  if (recvStMemo.data !== data) recvStMemo = { data, m: new Map() };
  if (recvStMemo.m.has(sid)) return recvStMemo.m.get(sid);
  const rs = shopReset(sid), cut = rs ? rs.cut : '', out = new Map(), groups = new Map(), picks = {}, recvs = {};
  for (const r of data.shops) {
    if (r.shop !== sid || r.type !== 'in' || r.aud || r.first || r.xfrom || (cut && r.date <= cut)) continue;
    if (String(r.id).startsWith('adj-in-')) { out.set(r.id, { st: 'over', pend: !!r.pend, day: r.date }); continue; }
    const c = baseCode(r.product), k = r.date + '|' + c, m = picks[r.date] = picks[r.date] || {};
    m[c] = clampQty((m[c] || 0) + r.quantity); groups.set(k, [...(groups.get(k) || []), r.id]);
  }
  for (const mk of FEStore.list('settings')) if (/^sys-\d{4}-\d{2}-\d{2}$/.test(mk.id) && mk.recv && mk.recv[sid] && !(cut && mk.date <= cut)) recvs[mk.date] = mk.recv[sid];
  const M = recvMatch(picks, recvs);
  for (const [k, ids] of groups) {
    const [d, c] = k.split('|'), tot = picks[d][c], need = clampQty(Math.max(0, (M.need[d] || {})[c] || 0)), got = clampQty(tot - need);
    const st = need <= 1e-7 ? 'ok' : [d, addDays(d, 1), addDays(d, 2)].every(x => markCovers(sysMark(x), sid)) ? 'short' : 'wait';
    for (const id of ids) out.set(id, { st, got, tot, day: d });
  }
  recvStMemo.m.set(sid, out); return out;
}
// 開始用系統報表的那天：第一次匯入的交易明細（開單日）或調整明細的日期；還沒匯過＝''
const sysRepStart = () => [...data.txbs.map(t => t.tx), ...FEStore.list('settings').filter(r => /^sys-\d{4}-\d{2}-\d{2}$/.test(r.id)).map(r => r.date)].sort()[0] || '';
const shopBaseTot = (sid, d) => { const m = {}; for (const r of data.shops) if (r.shop === sid && r.type === 'in' && String(r.id).startsWith('pt-in-') && r.date === d) { const c = baseCode(r.product); m[c] = clampQty((m[c] || 0) + r.quantity); } return m; };
const sameTot = (a, b) => { const ks = new Set([...Object.keys(a), ...Object.keys(b)]); return [...ks].every(k => Math.abs((a[k] || 0) - (b[k] || 0)) < 1e-7); };
function renderDailyCheck(today, ledger) {
  const box = $('dailyCheck'); if (!box) return;
  const from = syncFromDate(), days = [1, 2, 3, 4, 5, 6, 7].map(k => addDays(today, -k)).filter(d => !from || d >= from);
  const portal = new Set(data.movements.filter(r => String(r.id).startsWith('pt-')).map(r => r.date)), txDays = new Set(data.txbs.map(t => t.tx));
  const Ls = new Map(SHOPS.map(s => [s.id, shopLedger(s.id)])), plan = shopBatchPlan();
  // 入庫單（調整明細）照先進先出對 App 的排單入貨（揀貨總表帶入的）
  const allMarks = FEStore.list('settings').filter(r => /^sys-\d{4}-\d{2}-\d{2}$/.test(r.id));
  const recvM = new Map(SHOPS.map(s => { const picks = {}, recvs = {}, rs = shopReset(s.id), cut = rs ? rs.cut : ''; for (const r of data.shops) if (r.shop === s.id && r.type === 'in' && !r.aud && !r.xfrom && !(cut && r.date <= cut)) { const c = baseCode(r.product), m = picks[r.date] = picks[r.date] || {}; m[c] = clampQty((m[c] || 0) + r.quantity); } for (const mk of allMarks) if (mk.recv && mk.recv[s.id] && !(cut && mk.date <= cut)) recvs[mk.date] = mk.recv[s.id]; return [s.id, Object.keys(recvs).length ? recvMatch(picks, recvs) : null]; }));
  const B = (t, cls, title = '') => `<span class="pill ${cls}"${title ? ` title="${esc(title)}"` : ''}>${esc(t)}</span>`;
  const link = (view, d, html) => `<button type="button" class="chk-go" data-action="chk-go" data-view="${esc(view)}" data-date="${esc(d)}">${html}</button>`;
  // 開始用系統報表的那天（第一次匯入交易明細或調整明細）以前的「沒匯」不算要處理；都還沒匯過就從昨天算
  const repStart = sysRepStart() || addDays(today, -1);
  const lastPortal = [...portal].filter(d => d <= today).sort().pop() || '';
  let todo = 0;
  const rows = days.map(d => {
    const flag = (html, bad) => { if (bad) todo++; return html; };
    // 之後的日子有總表資料、這天沒有＝那天總表沒有數字（例如公休；API 一次讀 14 天，有的話會一起帶入）
    const c1 = portal.has(d) ? B('已同步', 'ok') : d < lastPortal ? B('沒有資料', 'other', '這天總表沒有數字（例如公休）') : flag(B('沒同步', 'due', `這天還沒有從入口網站帶入生產、出貨。App 每 ${PORTAL_AUTO_MIN} 分鐘會自動用入口網站 API 同步（一次讀最近 14 天）；要馬上同步，到「入口網站同步」按「立即同步」`), true);
    const early = d < repStart, mk = sysMark(d);
    const c2 = link('allocations', d, txDays.has(d) ? B('已匯入', 'ok') : txNoneOn(d) ? B('沒有開單', 'other', `${md(d)} 的交易明細表匯過，總公司那天沒有開單（檔案裡只有門市的列或運費），不用處理`) : early ? B('—', 'other', '還沒開始用系統報表') : flag(B('沒匯', 'due', `${md(d)} 開單的交易明細表還沒匯入（按「匯入系統報表」）`), true));
    const c3 = markHq(mk) ? B('已匯入', 'ok') : mk ? flag(B('門市已上傳', 'due', `${SHOPS.filter(s => markCovers(mk, s.id)).map(s => s.name).join('、')} 自己上傳過 ${md(d)} 的調整明細表；總公司還沒匯入全部（生產、出庫和其他門市），按「匯入系統報表」`), true) : early ? B('—', 'other', '還沒開始用系統報表') : flag(B('沒匯', 'due', `${md(d)} 的調整明細表還沒匯入（按「匯入系統報表」）`), true);
    // 總公司核對（這天：TX_OPEN_FROM 起是開單日，以前是排單日）
    // 照開單日扣的日子：隔天才開單的訂單算在隔天，「差」和「批號對不上」常常是日子錯開，只當參考、不算要處理
    const R = txReconData(ledger, d); let c4 = B('—', 'other', '這天還沒有交易明細');
    if (R.recs.length) {
      const missQ = clampQty(sumQ(R.rows, x => x.miss)), gapQ = clampQty(sumQ(R.rows, x => Math.abs(x.gap))), parts = [];
      if (missQ) parts.push(R.byTx ? B(`批號對不上 ${fmt(missQ)}`, 'other', '交易明細上的批號，這天 App 庫存裡沒有或不夠（照開單日扣，前一天出貨時可能已經扣完）；數量照總表、庫存跟總表一致，只是改扣別批') : flag(B(`批號對不上 ${fmt(missQ)}`, 'bad', '交易明細上的批號，App 庫存裡沒有或不夠（數量已照先到期先出改扣別批，庫存跟總表一致）：先補匯前一天的明細，還在就查總表的轉現貨、換盒'), true));
      if (!R.full) for (const t of R.due) parts.push(t >= today ? B(`等 ${md(t)} 明細`, 'other', `${md(t)} 開單的明細明天才有；很多訂單揀貨隔天才開單`) : flag(B(`缺 ${md(t)} 明細`, 'due', `${md(t)} 開單的交易明細沒匯入，這天的核對不完整`), true));
      else if (gapQ) parts.push(R.byTx ? B(`差 ${fmt(gapQ)}`, 'other', '總表的出貨 ≠ 交易明細＋調整單：交易明細照開單日算，隔天才開單的訂單算在隔天，只是參考') : flag(B(`差 ${fmt(gapQ)}`, 'due', '總表的出貨 ≠ 交易明細＋調整單（總公司出庫、領取；沒匯調整明細時用寄門市），到「出貨扣批明細」看是哪個品號'), true));
      if (!parts.length) parts.push(B('一致', 'ok'));
      c4 = link('allocations', d, parts.join(' '));
    }
    // 生產 vs 總表
    let c5 = '—';
    if (mk && mk.prod && Object.keys(mk.prod).length) {
      const app = stockInOn(d), codes = [...new Set([...Object.keys(mk.prod), ...Object.keys(app)])].sort(productOrder), diff = codes.filter(c => Math.abs((mk.prod[c] || 0) - (app[c] || 0)) > 1e-7);
      c5 = !portal.has(d) ? B('總表還沒同步', 'other') : !diff.length ? B('一致', 'ok') : flag(B(`${diff.length} 項不同`, 'due', diff.slice(0, 12).map(c => `${c} 系統 ${fmt(mk.prod[c] || 0)}／總表 ${fmt(app[c] || 0)}`).join('、')), true);
    }
    // 門市：第一關 商品總計（揀貨總表帶入的入貨）→ 第二關 入庫單（以入庫單為準）→ 門市銷售
    const g1 = [], g2 = [], g3 = [], nSale = SHOPS.filter(s => data.shops.some(r => r.shop === s.id && r.type === 'sale' && r.date === d)).length;
    for (const s of SHOPS) {
      const recs = data.shops.filter(r => r.shop === s.id && r.date === d), out = Ls.get(s.id).outs;
      // 第一關
      const pt = recs.filter(r => r.type === 'in' && String(r.id).startsWith('pt-in-')), hqIn = recs.filter(r => r.type === 'in' && String(r.id).startsWith('adj-in-') && !String(r.id).endsWith('-p') && !String(r.id).endsWith('-c')), carryIn = recs.filter(r => r.type === 'in' && String(r.id).endsWith('-c')), gotP = recs.filter(r => r.type === 'in' && String(r.id).endsWith('-p') && !r.pend);
      if (pt.length) g1.push(link('shop-' + s.id, d, B(`${s.name} ${fmt(sumQ(pt))}`, 'ok', `${md(d)} 排單寄${s.name}：${pt.length} 項、${fmt(sumQ(pt))} 個（照商品總計帶入）`)));
      if (carryIn.length) g1.push(link('shop-' + s.id, d, B(`${s.name} ${fmt(sumQ(carryIn))}（盤點前排單）`, 'ok', `盤點歸零前排單、這天才入庫的貨，照入庫日記成入貨：${carryIn.map(r => `${r.product}×${fmt(r.quantity)}`).join('、')}`)));
      if (hqIn.length) g1.push(link('shop-' + s.id, d, B(`${s.name}總公司單 ${fmt(sumQ(hqIn))}`, 'other', `揀貨總表「總公司訂、取貨門市是${s.name}」的單（商品總計不算），入庫單有收到、所以記成入貨：${hqIn.map(r => `${r.product}×${fmt(r.quantity)}`).join('、')}`)));
      // 門市之間調撥（調整明細表門市的出庫 → 另一間門市的入庫）
      const xo = recs.filter(r => r.type === 'xout'), xi = recs.filter(r => r.type === 'in' && r.xfrom);
      if (xo.length) g2.push(link('shop-' + s.id, d, B(`${s.name}調出 ${fmt(sumQ(xo))}`, 'other', `門市之間調撥：${xo.map(r => `${r.product}×${fmt(r.quantity)}${r.xto ? ` → ${shopName(r.xto)}` : '（還沒對到調入）'}`).join('、')}`)));
      if (xi.length) g2.push(link('shop-' + s.id, d, B(`${s.name}調入 ${fmt(sumQ(xi))}`, 'other', `門市之間調撥：${xi.map(r => `${r.product}×${fmt(r.quantity)}（${shopName(r.xfrom)}寄的）`).join('、')}`)));
      // 第二關
      const rsS = shopReset(s.id), R = rsS && d <= rsS.cut ? null : recvM.get(s.id), rv = mk && mk.recv && mk.recv[s.id];
      if (rv && R) { const extra = clampQty(sumQ(Object.values(R.surplus[d] || {}), q => q)); if (extra > 1e-7) g2.push(link('shop-' + s.id, d, flag(B(`${s.name}入庫多 ${fmt(extra)}`, 'due', `${md(d)} 的入庫單有、App 的入貨沒有：${Object.entries(R.surplus[d]).map(([c, q]) => `${c}×${fmt(q)}`).join('、')}。重新匯入那天的調整明細表會照入庫單補記`), true))); }
      if (gotP.length) g2.push(link('shop-' + s.id, d, B(`${s.name}多收 ${fmt(sumQ(gotP))}（已補記）`, 'other', `入庫單多收、門市確認過品項：${gotP.map(r => `${r.product}×${fmt(r.quantity)}`).join('、')}`)));
      const pendR = recs.filter(r => r.type === 'in' && r.pend);
      if (pendR.length) g2.push(link('shop-' + s.id, d, B(`${s.name}品項待確認 ${fmt(sumQ(pendR))}`, 'due', `入庫單多收、找不到含烙印的品名（入庫單沒有烙印），先記成一般品：${pendR.map(r => `${baseCode(r.product)}×${fmt(r.quantity)}`).join('、')}`)));
      if (R && [d, addDays(d, 1), addDays(d, 2)].every(x => markCovers(sysMark(x), s.id)) && R.need[d]) {
        const done = {}; for (const r of recs) if (r.type === 'short') { const c = baseCode(r.product); done[c] = clampQty((done[c] || 0) + r.quantity); }
        const miss = clampQty(sumQ(Object.entries(R.need[d]), ([c, q]) => Math.max(0, q - (done[c] || 0)))), cut = clampQty(sumQ(Object.values(done), q => q));
        if (miss > 1e-7) g2.push(link('shop-' + s.id, d, flag(B(`${s.name}少收 ${fmt(miss)}`, 'due', `${md(d)} 揀貨總表寄了、排單後 2 天內的入庫單沒收到：${Object.entries(R.need[d]).filter(([, q]) => q > 1e-7).map(([c, q]) => `${c}×${fmt(q)}`).join('、')}。重新匯入調整明細表會照入庫單扣回`), true)));
        else if (cut > 1e-7) g2.push(link('shop-' + s.id, d, B(`${s.name}入庫少收 ${fmt(cut)}（已扣）`, 'other', '揀貨總表寄了、入庫單沒收到，已照入庫單從門市入貨扣回')));
      }
      // 待入庫：這天排單寄門市的貨，入庫單還沒對齊（等隔 1～2 天的調整明細表；批號推定、待確認）
      { const RSs = shopRecvStatus(s.id), waitQ = clampQty(sumQ(recs.filter(r => r.type === 'in' && (RSs.get(r.id) || {}).st === 'wait'), r => r.quantity));
        if (waitQ > 1e-7) g2.push(link('shop-' + s.id, d, B(`${s.name}待入庫 ${fmt(waitQ)}`, 'other', `${md(d)} 排單寄${s.name}的貨，入庫單還沒對齊（等 ${md(addDays(d, 1))}、${md(addDays(d, 2))} 的調整明細表）；批號是推定、待確認，數量先算進門市庫存`))); }
      // 門市銷售
      const short = clampQty(sumQ(recs.filter(r => r.type !== 'in'), r => (out.get(r.id) || {}).short || 0));
      const pend = recs.filter(r => r.type === 'in' && !r.batch && !r.aud).filter(r => { const p = plan.get(r.id) || []; return sumQ(p.filter(x => x.confirmed), x => x.qty) < r.quantity - 1e-7; }).length;
      if (txDays.has(d) && !recs.some(r => r.type === 'sale')) g3.push(link('shop-' + s.id, d, flag(B(`${s.name}銷售沒匯`, 'due', `${md(d)} 的交易明細已匯入，但${s.name}沒有銷售紀錄（沒有門市權限的人匯入時不會存門市的部分）`), true)));
      if (short) g3.push(link('shop-' + s.id, d, flag(B(`${s.name}缺口 ${fmt(short)}`, 'bad', '銷售／報廢／領取比門市庫存多：舊貨沒建檔（門市期初盤點）、入貨沒帶入'), true)));
      if (pend) g3.push(link('shop-' + s.id, d, B(`${s.name}批號待確認 ${pend}`, 'other', '寄門市的有好幾個批號、還沒確認（不影響數量和可販售日）')));
    }
    const cG1 = g1.length ? `<div class="exp-chips">${g1.join(' ')}</div>` : B('—', 'other', '這天沒有寄這三家門市（或還沒從揀貨總表帶入）');
    const cG2 = g2.length ? `<div class="exp-chips">${g2.join(' ')}</div>` : !mk ? B('—', 'other', '這天的調整明細表還沒匯') : B('一致', 'ok', '入庫單跟門市出庫量對得上（以入庫單為準）');
    const cG3 = `<div class="exp-chips"><span class="chk-sum">銷售 ${nSale}/${SHOPS.length}</span>${g3.length ? ' ' + g3.join(' ') : ''}</div>`;
    return `<tr>${td(`<strong>${esc(md(d))}</strong> <span class="who">${esc(WEEK[new Date(d + 'T00:00:00').getDay()])}</span>`)}${td(c1)}${td(c2)}${td(c3)}<td class="exp-cell">${c4}</td>${td(c5)}<td class="exp-cell">${cG1}</td><td class="exp-cell">${cG2}</td><td class="exp-cell">${cG3}</td></tr>`;
  });
  $('dcInfo').textContent = days.length ? `最近 ${days.length} 天（昨天往前）。每天早上：「匯入系統報表」選前一天的交易明細表和調整明細表（門市前一天關店後自己上傳過的不會重複）→ 看這張表（生產、出貨每 ${PORTAL_AUTO_MIN} 分鐘自動從入口網站 API 同步）${todo ? `；有 ${todo} 格要處理（滑鼠移到格子上看原因，按一下跳到那一頁）` : '；目前沒有要處理的'}` : '還沒有資料';
  box.innerHTML = table(['日期', '入口網站同步', '交易明細（開單日）', '調整明細', '總公司核對', '生產 vs 總表', '門市①商品總計', '門市②入庫單', '門市銷售'], rows, '還沒有資料');
  const sd = SHOPS.map(s => { const n = shopAlertN[s.id] || {}; return n.soon || n.exp ? link('shop-' + s.id, '', `${esc(s.name)}${n.soon ? ` ${B(`快到期 ${n.soon} 項`, 'due')}` : ''}${n.exp ? ` ${B(`已過期 ${n.exp} 項`, 'bad')}` : ''}`) : ''; }).filter(Boolean);
  const hq = [dashDue.stock ? B(`現貨到期 ${dashDue.stock} 批`, 'due') : '', dashDue.semi ? B(`半成品到期 ${dashDue.semi} 批`, 'due') : '', dashDue.expired ? B(`已過期 ${dashDue.expired} 批`, 'bad') : ''].filter(Boolean);
  $('dcDue').innerHTML = `<strong>今天的到期提醒</strong>：總公司 ${hq.length ? link('batches', '', hq.join(' ')) : '沒有'}；門市 ${sd.length ? sd.join('、') : '沒有'}`;
}

/* ---------- 總公司交易明細（POS 匯出，倉庫 1＝總公司）→ 出貨批號 ----------
   數量以總表的實際揀貨為準，交易明細只用來決定扣哪個批號。交易明細記的是開單日、總表記的是揀貨日（排單日），
   所以用訂單單號找它在揀貨總表哪一天的「MMDD排」（沒勾刪單；雲端後端 pickOrders），照那天扣：
   同一張訂單出現在好幾天時，優先開單當天，再來是之前最近的一天，最後才是之後的；批號的製造日期晚於那天的不算（那天還沒做出來）。
   沒有訂單單號的列算開單當天；對不到排單表的列存成 unmatched（只在核對表列出，不拿來扣）。只看同步範圍的品號（CK、CC、CA…），烙印、運費等不算。
   存成 txb：id txb-交易日-排單日-品號（unmatched：txb-交易日-x-品號），同一個交易日再匯入一次會取代上次的。 */
function parseTxDetail(text, fallbackDate) {
  const rows = splitTable(text); let hi = -1, col = {};
  for (let i = 0; i < Math.min(rows.length, 8) && hi < 0; i++) {
    const f = re => rows[i].findIndex(c => re.test(c)), code = f(/品號|商品編號|商品代碼|貨號|sku/i), qty = f(/數量|qty/i);
    if (code >= 0 && qty >= 0) hi = i, col = { code, qty, batch: f(/批號|批次|^lot/i), date: f(/日期|date/i), wh: f(/倉庫|倉別|庫別/), order: f(/訂單單號|訂單編號|銷貨單號|^單號/) };
  }
  if (hi < 0) throw Error('找不到標題列：要有「品號」和「數量」欄');
  if (col.batch < 0) throw Error('找不到「批號」欄');
  if (col.date < 0 && !isDate(fallbackDate)) throw Error('檔案沒有日期欄，請選開單日期');
  const pf = portalPrefixes(), out = [], skip = { wh: 0, other: 0, bad: 0 }, days = new Set();
  rows.slice(hi + 1).forEach(cells => {
    if (cells.some(c => /^(合計|小計|總計|total)/i.test(c))) return;
    // 檔案包含哪幾天（所有倉庫、所有品號都算）：總公司那天沒有開單時，每日檢查標「沒有開單」（2026-12-09 起）
    if (col.date >= 0) { const d0 = parseCellDate(cells[col.date]); if (d0) days.add(d0); }
    if (col.wh >= 0 && String(cells[col.wh] || '').replace(/^0+(?=\d)/, '') !== POS_HQ) { skip.wh++; return; }
    const code = clean(cells[col.code]).toUpperCase(); if (!code) return;
    if (!pf.includes(codePrefix(code))) { skip.other++; return; }
    const q = numCell(cells[col.qty]), date = col.date >= 0 ? parseCellDate(cells[col.date]) : fallbackDate;
    if (!(q > 0) || q >= 1e7 || !date) { skip.bad++; return; }
    out.push({ code: code.split('|')[0], q, batch: cleanBatch(cells[col.batch]), tx: date, order: col.order >= 0 ? orderNo(cells[col.order]) : '' });
  });
  return { rows: out, skip, hasWh: col.wh >= 0, hasOrder: col.order >= 0, days: [...days].sort() };
}
// 這一列是哪一天揀貨的：cands＝這張訂單出現在哪幾天的排單（沒勾刪單）
function txPickDay(row, cands) {
  const bd = batchDate(row.batch), ok = cands.filter(d => !bd || d >= bd).sort();
  if (!ok.length) return '';
  if (ok.includes(row.tx)) return row.tx;
  const before = ok.filter(d => d < row.tx); return before.length ? before[before.length - 1] : ok[0];
}
// 到揀貨總表找這些開單日的訂單排在哪一天：開單日前 3 天到後 14 天（預購會晚幾天才揀貨），最晚到明天；雲端後端一次最多 31 天，分批讀
const TX_BEFORE = 3, TX_AFTER = 14;
const txPickWindow = txs => { const t1 = addDays(TODAY(), 1); return [...new Set(txs.flatMap(t => Array.from({ length: TX_BEFORE + TX_AFTER + 1 }, (_, i) => addDays(t, i - TX_BEFORE)).filter(d => d <= t1)))].sort(); };
async function pickOrdersOn(dates) {
  const days = {};
  try { for (let i = 0; i < dates.length; i += 31) { const j = await FEAuth.api('pickOrders', { dates: dates.slice(i, i + 31) }); Object.assign(days, j.days || {}); } }
  catch (e) { throw Error(e.code === 'unknown_action' ? '雲端後端還沒更新，不能用訂單單號對排單日。請先照使用說明更新雲端後端（Code.gs）' : '讀不到揀貨總表：' + (e.message || e)); }
  const where = new Map(); for (const [d, v] of Object.entries(days)) if (v && v.found) for (const o of v.orders || []) { if (!where.has(o)) where.set(o, []); where.get(o).push(d); }
  return { days, where };
}
// 交易明細（總公司）→ 分組（還沒存）。2026-12-02 起不對排單表：揀貨總表 11/30 起沒有排單，使用者決定「總公司不需要扣排單表，
// 只要把交易明細表的批號扣掉，剩下的再分配給門市」，所以每一列照開單日扣（排單日＝開單日），不會再有對不到排單表的列。
// 以前的做法（用訂單單號到揀貨總表找排單日：pickOrdersOn、txPickDay）留著沒用。
async function txBuild(r) {
  const txs = [...new Set(r.rows.map(x => x.tx))].sort(), missing = [];
  const groups = new Map(); let unmQ = 0;
  for (const x of r.rows) {
    const d = x.tx, un = false, key = `${x.tx}|${d}|${x.code}`;
    const g = groups.get(key) || { tx: x.tx, date: un ? x.tx : d, code: x.code, batches: {}, n: 0, unmatched: un, orders: new Set() };
    g.batches[x.batch || '—'] = clampQty((g.batches[x.batch || '—'] || 0) + x.q); g.n++; if (un) { g.orders.add(x.order); unmQ += x.q; }
    groups.set(key, g);
  }
  const all = [...groups.values()], byDay = new Map();
  for (const g of all) { if (g.unmatched) continue; const v = byDay.get(g.date) || { q: 0, codes: new Set() }; v.q = clampQty(v.q + sumQ(Object.values(g.batches), q => q)); v.codes.add(g.code); byDay.set(g.date, v); }
  return { txs, all, byDay, unmQ, missing, old: data.txbs.filter(t => txs.includes(t.tx)).length, total: sumQ(r.rows, x => x.q), n: r.rows.length };
}
// 漏匯的開單日：已匯入（含這次）最早到最晚之間、總表那天有出貨、卻沒有交易明細的日子
function txGaps(extra = []) {
  const have = new Set([...data.txbs.map(t => t.tx), ...extra]), ds = [...have].sort(); if (!ds.length) return [];
  const ship = new Set(data.movements.filter(m => m.type === 'shipment').map(m => m.date)), out = [];
  for (let d = ds[0]; d < ds[ds.length - 1]; d = addDays(d, 1)) if (!have.has(d) && ship.has(d) && !txNoneOn(d)) out.push(d);
  return out;
}
const txGapNote = gaps => gaps.length ? `還沒匯 ${gaps.map(md).join('、')} 開單的交易明細：${gaps.map(d => `${md(addDays(d, -1))}、${md(d)}`).join('；')} 排單的核對會不完整，可能出現假的「批號對不上」，有的話請一起匯入` : '';
function txPreviewHtml(P, RM) {
  const reqOn = d => sumQ(data.movements.filter(m => m.type === 'shipment' && m.date === d), m => m.quantity);
  const rowsHtml = [...P.byDay.entries()].sort().map(([d, v]) => `<tr>${tdm(d)}<td class="num">${fmt(v.q)}</td><td class="num">${v.codes.size}</td><td class="num">${fmt(reqOn(d))}</td></tr>`);
  const gaps = txGaps(P.txs);
  return `<p class="modal-note">${P.txs.map(md).join('、')} 開單、總公司 ${fmt(P.total)} 個（${P.n} 列），<strong>照開單日扣批號</strong>（不對排單表）。${P.old ? `會取代上次匯入的 ${P.old} 筆。` : ''}出貨數量照總表，明細只決定扣哪個批號；扣掉明細（客人）的批號後，剩下的就是分給門市的批號。</p>
    <div class="table-scroll">${table(['開單日', '明細#', '品號數#', '那天總表需求#'], rowsHtml, '沒有總公司的明細')}</div>
    ${P.unmQ ? `<p class="modal-note">對不到排單表的 ${fmt(P.unmQ)} 個（開單日前 ${TX_BEFORE} 天到後 ${TX_AFTER} 天的排單表都沒有這張訂單）先不拿來扣，會列在核對表；之後揀貨總表出現這張訂單時，下次匯入會自動重對：${esc([...new Set(P.all.filter(g => g.unmatched).flatMap(g => [...g.orders]))].slice(0, 8).join('、'))}</p>` : ''}
    ${RM && RM.n ? `<p class="modal-note"><strong>之前對不到排單表的 ${fmt(RM.q)} 個</strong>：${esc(RM.list.slice(0, 6).join('、'))}${RM.list.length > 6 ? '…' : ''}，會一起改成照開單日扣。</p>` : ''}
    ${gaps.length ? `<div class="notice warning">${esc(txGapNote(gaps))}。</div>` : ''}`;
}
const txUnId = g => `txb-${g.tx}-x-${g.code}-${[...g.orders][0] || ''}`;
function txSave(P) {
  const who = myName(), at = nowIso(), recs = P.all.map(g => ({ id: g.unmatched ? txUnId(g) : `txb-${g.tx}-${g.date}-${g.code}`, tx: g.tx, date: g.date, code: g.code, batches: g.batches, n: g.n, by: who, at, ...(g.unmatched ? { unmatched: true, orders: [...g.orders].filter(Boolean).slice(0, 60) } : {}) }));
  const keep = new Set(recs.map(x => x.id)), removes = data.txbs.filter(t => P.txs.includes(t.tx) && !keep.has(t.id)).map(t => t.id);
  if (removes.length) FEStore.removeMany('txb', removes);
  FEStore.saveMany('txb', recs);
  const lastTx = P.txs[P.txs.length - 1], latest = [...P.byDay.keys()].sort().pop(); if (P.byDay.has(lastTx)) allocDate = lastTx; else if (latest) allocDate = latest;
}
// 之前對不到排單表的交易明細（舊版匯入的）：2026-12-02 起不對排單表，直接改成照開單日扣（跟那天同品號的明細合在一起）。
// skipTx＝這次要重新匯入的開單日（會整批取代，不用改）
async function txRematchPlan(skipTx = []) {
  const un = data.txbs.filter(t => t.unmatched && !skipTx.includes(t.tx));
  const res = { n: 0, q: 0, list: [], saves: [], removes: [] };
  if (!un.length) return res;
  const saves = new Map();
  for (const t of un) {
    const d = t.tx, id = `txb-${t.tx}-${d}-${t.code}`, base = saves.get(id) || data.txbs.find(x => x.id === id && !x.unmatched) || { id, tx: t.tx, date: d, code: t.code, batches: {}, n: 0, by: myName(), at: nowIso() };
    const m = { ...base, batches: { ...base.batches } }; for (const [b, q] of Object.entries(t.batches)) m.batches[b] = clampQty((m.batches[b] || 0) + q); m.n = (m.n || 0) + (t.n || 0);
    saves.set(id, m); res.removes.push(t.id); res.n++;
    const q = sumQ(Object.values(t.batches), v => v); res.q = clampQty(res.q + q); res.list.push(`${(t.orders || []).join('／') || '沒有訂單單號'} ${t.code}×${fmt(q)} → ${md(d)} 開單日`);
  }
  res.saves = [...saves.values()];
  return res;
}
function txRematchApply(RM) { if (!RM || !RM.n) return; FEStore.removeMany('txb', RM.removes); FEStore.saveMany('txb', RM.saves); }
async function txRematchNow() {
  if (!can('ship')) return;
  let RM; try { RM = await txRematchPlan(); } catch (e) { toast(e.message, true, 10000); return; }
  if (!RM.n) { toast('沒有還沒扣的交易明細', false, 5000); return; }
  act(() => { txRematchApply(RM); toast(`之前對不到排單表的 ${fmt(RM.q)} 個改成照開單日扣：${RM.list.slice(0, 4).join('、')}${RM.list.length > 4 ? '…' : ''}。出貨扣批已重算`, false, 9000); });
}

/* ---------- 系統報表匯入（交易明細表＋調整明細表，2026-11-20 起） ----------
   一個畫面選一或多個檔案（每天早上匯前一天的），App 照標題列認出是哪一種報表：
   交易明細表（品號、數量、批號、倉庫…）：倉庫 1＝總公司 → 出貨批號（見上方交易明細）；4、5、24 → 三家門市的銷售（跟門市頁的匯入一樣，imp-sale-…）
   調整明細表（單號、調整類別／類別名稱、倉庫代號、+/-…）：
     領取（門市倉庫，－）→ 門市「領取」紀錄（imp-take-…），從門市庫存扣
     耗損（門市倉庫，－，2026-12-05 起）→ 門市「報廢」紀錄（imp-waste-…；員工摔壞、已過效期等），從門市庫存扣，過期的也扣得到
     入庫（門市倉庫，＋）→ 只核對：跟揀貨總表寄那家門市的數量比（排單日＝入庫日或前 1～2 天）；門市入貨照排單日記（揀貨總表帶入），
                           對到的排單日 App 還沒有入貨就一起從揀貨總表帶入
     生產（倉庫 01，＋）→ 只核對：跟總表那天變成現貨的數量比（半成品轉現貨＋生產轉現貨＋現貨增加；全現貨模式＝當天生產，不算換盒等現貨增加）
     出庫（門市倉庫，－，2026-12-05 起）→ 門市之間調撥：寄出的門市記「調出」（id xfer-out-…）；另一間門市同品號、同數量、出庫日到後 2 天的入庫＝「調入」（xfer-in-…，不對排單）
     其他（總公司的出庫、領取…）不匯入：總公司的增減照總表
   兩種報表都只看同步範圍的品號（CK、CC、CA、CL、CS、KA）。 */
const ADJ_KIND = { A1: '生產', A2: '出庫', A3: '入庫', A4: '耗損', '002': '領取' };
function reportKind(text) {
  for (const row of splitTable(String(text).split('\n').slice(0, 10).join('\n'))) {
    const has = re => row.some(c => re.test(c));
    if (has(/調整類別|類別名稱/) && has(/倉庫/) && has(/品號/)) return 'adj';
    if (has(/庫存單位/) && has(/倉庫/) && has(/批號/) && has(/數量/) && !has(/單號|金額|單價|售價|客戶|會員|發票/)) return 'binv';
    if (has(/品號/) && has(/數量/) && has(/批號/)) return 'tx';
  }
  return '';
}
function parseAdjDetail(text) {
  const rows = splitTable(text); let hi = -1, col = {};
  for (let i = 0; i < Math.min(rows.length, 8) && hi < 0; i++) {
    const f = re => rows[i].findIndex(c => re.test(c));
    const name = f(/類別名稱/), kind = f(/調整類別/), code = f(/品號/), qty = f(/數量/), wh = f(/倉庫/);
    if ((name >= 0 || kind >= 0) && code >= 0 && qty >= 0 && wh >= 0) hi = i, col = { name, kind, code, qty, wh, sign: f(/^(\+|＋)\s*\/\s*(-|－)$|加減|正負/), date: f(/日期/), doc: f(/單號/), batch: f(/批號|批次/) };
  }
  if (hi < 0) throw Error('找不到調整明細表的標題列（要有品號、數量、倉庫代號、調整類別）');
  const pf = portalPrefixes(), out = [], skip = { other: 0, bad: 0 }, occ = lineCounter();
  rows.slice(hi + 1).forEach(cells => {
    if (cells.some(c => /^(合計|小計|總計|total)/i.test(c))) return;
    const code = clean(cells[col.code]).toUpperCase(); if (!code) return;
    if (!pf.includes(codePrefix(code))) { skip.other++; return; }
    const kind = (col.name >= 0 && clean(cells[col.name])) || ADJ_KIND[clean(cells[col.kind])] || clean(cells[col.kind]);
    const q = numCell(cells[col.qty]), date = col.date >= 0 ? parseCellDate(cells[col.date]) : '';
    if (!(q > 0) || q >= 1e7 || !date) { skip.bad++; return; }
    // 新版調整明細表（2026-12-04 起）沒有「+/-」欄：領取、出庫、耗損是減，其他（生產、入庫）是加
    const sv = col.sign >= 0 ? clean(cells[col.sign]) : '', sign = sv ? (/[-－−]/.test(sv) ? '-' : '+') : (/領取|出庫|耗損|報廢|調出/.test(kind) ? '-' : '+');
    const doc = col.doc >= 0 ? clean(cells[col.doc]) : '', wh = clean(cells[col.wh]).replace(/^0+(?=\d)/, '');
    // 每一列的代號（重複匯入時認出帶入過的）：單號＋日期＋類別＋倉庫＋品號＋數量（不含批號，新舊格式都一樣），同一張單一模一樣的列照順序編號
    const lk = [doc, date, kind, wh, code, q].join('|');
    out.push({ doc, date, kind, code: code.split('|')[0], wh, sign, q, batch: col.batch >= 0 ? cleanBatch(cells[col.batch]) : '', h: lineHash(lk + '#' + occ(lk)) });
  });
  return { rows: out, skip, dates: [...new Set(out.map(x => x.date))].sort(), hasBatch: col.batch >= 0 };
}
// 總表那天變成現貨的數量（每個品號第一段）：半成品轉現貨＋生產轉現貨＋現貨增加；全現貨模式＝當天生產（總表的實際生產）
// 全現貨模式不算現貨增加（2026-12-04 起）：換盒（手動現貨把原味改成組合品）、隔夜差異都是現貨增加，POS 的生產單沒有這些
function stockInOn(d) {
  const m = {}, all = isStockModeDay(d), add = (p, q) => { const c = baseCode(p); m[c] = clampQty((m[c] || 0) + Number(q)); };
  for (const r of data.movements) {
    if (r.date !== d) continue;
    if (r.type === 'convert') add(r.product, r.quantity);
    else if (r.type === 'production' && (all || r.pool === 'stock')) add(r.product, r.quantity);
    else if (r.type === 'adjust' && r.dir === 'add' && r.pool === 'stock' && !all) add(r.product, r.quantity);
  }
  return m;
}
const whLabel = wh => wh === POS_HQ ? '總公司' : (SHOPS.find(s => s.pos === wh) || {}).name || `倉庫 ${wh}`;
const SYS_ACCEPT = '.xlsx,.xls,.xlsm,.ods,.csv,.txt,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel';
// 調整明細表的紀錄（settings sys-日期）：shops＝哪幾間門市的部分匯過、hq＝總公司的部分（生產、出庫）匯過。
// 2026-12-05 以前的紀錄沒有 shops（一次匯全部門市）＝總公司和三家門市都匯過
const markHq = mk => !!mk && (!mk.shops || !!mk.hq);
const markCovers = (mk, sid) => !!mk && (!mk.shops || !!mk.hq || !!mk.shops[sid]);
/* 匯入系統報表（2026-12-05 起門市分開上傳）：
   scope＝門市 id：那間門市自己上傳（每天關店後上傳今天的），只匯那間門市倉庫的銷售、領取、耗損、入庫；總公司的部分不動
   scope＝''：總公司隔天早上匯入全部門市＋總公司。帶入過的列（門市上傳過、之前匯過）略過，沒帶入過的才加上去（見 lineHash） */
async function openSysImport(scope = '') {
  const S = scope ? SHOPS.find(s => s.id === scope) : null;
  if (scope && (!S || !can(shopPerm(scope)))) return;
  if (!scope && !can('ship') && !SHOPS.some(s => can(shopPerm(s.id)))) return;
  const picked = { tx: [], adj: [] };
  const intro = S
    ? `<p class="modal-note">每天關店後上傳<strong>今天</strong>的交易明細表和調整明細表（不用選倉庫，匯出全部就好）。<strong>三家門市</strong>（${esc(SHOPS.map(s => s.name).join('、'))}）的銷售、領取、耗損、入庫都會帶入，誰先關店上傳都一樣。</p>
      <p class="modal-note"><strong>帶入過的不會重複扣</strong>：比較早下班的門市先上傳，晚下班的再上傳時，只會加上之後才結帳的；總公司隔天早上再匯入一次全部（含總公司的部分），漏的會補上。</p>`
    : `<p class="modal-note">每天早上把前一天的<strong>交易明細表</strong>和<strong>調整明細表</strong>（倉庫都選全部）選進來。門市前一天自己上傳過的，<strong>帶入過的不會重複</strong>，沒帶入過的才加上去。</p>
      <ul class="modal-note" style="margin:0 0 10px 1.2em;padding:0"><li>交易明細表：倉庫 1（總公司）→ 出貨批號（扣掉這些客人的批號，剩下的就是寄門市的）；倉庫 ${esc(SHOPS.map(s => `${s.pos}＝${s.name}`).join('、'))} → 門市銷售</li><li>調整明細表：門市的<strong>領取</strong>、<strong>耗損</strong>（記成報廢）從門市庫存扣；門市的<strong>出庫</strong>＝門市之間調撥（寄出的門市扣、收到的門市記成調入）；門市<strong>入庫</strong>跟門市出庫量核對，入庫單上的<strong>批號</strong>記成門市入貨的批號；總公司<strong>出庫</strong>的批號＝那天寄門市的批號；<strong>生產</strong>跟總表核對</li></ul>`;
  const pr = modal({ title: S ? `上傳今天的門市報表（從${S.name}頁面）` : '匯入系統報表（全部門市＋總公司）', ok: '下一步', wide: true,
    html: `${intro}
      <div class="form-grid"><div class="field span2"><label for="sys-tx">交易明細表（可以一次選好幾個）</label><input id="sys-tx" type="file" multiple accept="${SYS_ACCEPT}"></div>
      <div class="field span2"><label for="sys-adj">調整明細表（可以一次選好幾個）</label><input id="sys-adj" type="file" multiple accept="${SYS_ACCEPT}"></div></div>
      ${S ? '' : `<label class="tog" for="sys-redo" style="white-space:normal;align-items:flex-start;margin:4px 0 8px"><input id="sys-redo" type="checkbox"> <span>重算檔案裡那幾天的門市銷售：照這次的交易明細表取代上次匯入的數字（規則改過、要照新規則重算時用；檔案要是那天<strong>完整</strong>的交易明細表）</span></label>`}
      <div id="sys-prev"></div><p class="modal-error" hidden></p>`,
    collect: b => { const ok = [...picked.tx, ...picked.adj].filter(f => f.kind && !f.err); if (!ok.length) throw Error('請選交易明細表或調整明細表'); const rd = b.querySelector('#sys-redo'); ok.redo = !!(rd && rd.checked); return ok; } });
  const body = $('modalBody'), prev = body.querySelector('#sys-prev');
  const SLOT = { tx: '交易明細表', adj: '調整明細表' };
  const note = x => {
    if (x.err) return `<div class="notice warning"><strong>${esc(x.name)}</strong>：${esc(x.err)}</div>`;
    const moved = x.kind !== x.slot ? `（放在「${SLOT[x.slot]}」，但內容是${SLOT[x.kind]}，照${SLOT[x.kind]}匯入）` : '';
    if (x.kind === 'tx') {
      const ds = [...new Set(x.shop.groups.map(g => g.date).filter(Boolean))].sort().map(md).join('、') || '—';
      if (S) { const per = SHOPS.map(s => `${s.name} ${fmt(sumQ(x.shop.groups.filter(g => g.shop === s.id).flatMap(g => g.items)))}`).join('、'); return `<div class="notice"><strong>交易明細表</strong>「${esc(x.name)}」${moved}：${esc(ds)}，門市銷售 ${esc(per)} 個（總公司的部分等總公司隔天早上匯入）</div>`; }
      const txs = [...new Set(x.hq.rows.map(r => r.tx))].sort(), per = SHOPS.map(s => `${s.name} ${fmt(sumQ(x.shop.groups.filter(g => g.shop === s.id).flatMap(g => g.items)))}`).join('、');
      return `<div class="notice"><strong>交易明細表</strong>「${esc(x.name)}」${moved}：開單日 ${esc(txs.map(md).join('、') || '—')}；總公司 ${fmt(sumQ(x.hq.rows, r => r.q))} 個、門市銷售 ${esc(per)} 個</div>`;
    }
    const a = x.adj, sum = (k, w) => sumQ(a.rows.filter(r => r.kind === k && r.wh === w), r => r.q);
    const old = a.hasBatch ? '' : '<br><span class="who">這份是舊格式（沒有「批號」欄）：門市入貨的批號只能照總公司出貨推定。</span>';
    const by = k => { const m = new Map(); for (const r of a.rows) if (r.kind === k && SHOPS.some(s => s.pos === r.wh)) m.set(r.wh, clampQty((m.get(r.wh) || 0) + r.q)); return [...m].map(([w, q]) => `${whLabel(w)} ${fmt(q)}`).join('、') || '—'; };
    return `<div class="notice"><strong>調整明細表</strong>「${esc(x.name)}」${moved}：日期 ${esc(a.dates.map(md).join('、') || '—')}；${S ? '' : `生產 ${fmt(sum('生產', POS_HQ))} 個、總公司出庫 ${fmt(sum('出庫', POS_HQ))} 個、`}門市入庫 ${esc(by('入庫'))}、領取 ${esc(by('領取'))}、耗損 ${esc(by('耗損'))}${old}</div>`;
  };
  for (const slot of ['tx', 'adj']) body.querySelector('#sys-' + slot).addEventListener('change', async e => {
    prev.innerHTML = '<p class="who">讀取中…</p>';
    const list = [];
    for (const f of [...(e.target.files || [])]) {
      const x = { name: f.name, kind: '', slot };
      try {
        x.text = await readTableFile(f); x.kind = reportKind(x.text);
        if (x.kind === 'tx') { x.hq = S ? { rows: [], hasOrder: false } : parseTxDetail(x.text, ''); x.shop = parseShopPaste(x.text, SHOPS[0].id); }
        else if (x.kind === 'adj') x.adj = parseAdjDetail(x.text);
        else if (x.kind === 'binv') x.err = '這是批號庫存表：請到「庫存盤點」頁的「門市批號校正」上傳（用來校正門市入貨的批號）';
        else x.err = '認不出是哪一種報表（要有交易明細表或調整明細表的標題列）';
      } catch (err) { x.err = err.message || String(err); }
      list.push(x);
    }
    picked[slot] = list;
    prev.innerHTML = [...picked.tx, ...picked.adj].map(note).join('');
  });
  const files = await pr; if (!files) return;
  return sysImportStep2(files, scope);
}
async function sysImportStep2(files, scope = '') {
  const S = scope ? SHOPS.find(s => s.id === scope) : null;
  // 門市上傳（2026-12-05 起）：三家門市的資料都帶入，誰先關店上傳都一樣（帶入過的列略過）；總公司的部分（倉庫 1）等總公司隔天早上匯入
  // 權限：上傳的人有這間門市的權限，就可以一起存三家門市的紀錄（使用者決定）。「這天這間門市的調整明細表匯過」只記上傳的那間（判斷少收用，別間門市可能還沒關店）
  const canShop = sid => can(shopPerm(sid)) || (!!S && can(shopPerm(S.id))), covShop = sid => !scope || sid === scope;
  // 門市上傳只帶入今天和昨天的列（2026-12-08 起）：12/07 有門市上傳了一整週的調整明細表，之前的入庫被重新核對，A11 多記了 12/01、12/02 的入庫少收 194 個；
  // 之前的日子要重匯，請總公司用「匯入系統報表」
  const oldCut = S ? addDays(TODAY(), -1) : '', oldN = new Map(), isOld = d => !!(oldCut && d && d < oldCut && (oldN.set(d, (oldN.get(d) || 0) + 1), true));
  const txFiles = files.filter(f => f.kind === 'tx'), adjFiles = files.filter(f => f.kind === 'adj'), adjRows = adjFiles.flatMap(f => f.adj.rows).filter(x => !isOld(x.date));
  toast('整理中…', false, 20000);
  // 帶入過的列（settings imk-日期）：再匯入同一列就略過；這次選了好幾個檔案、內容重複的也只算一次
  const knownMemo = new Map(), seen = new Map(), dupN = new Map();
  const knownOf = (type, sid, d) => { const k = `${type}|${sid}|${d}`; if (!knownMemo.has(k)) { const r = FEStore.get('settings', 'imk-' + d), a = r && r[type] && r[type][sid]; knownMemo.set(k, Array.isArray(a) ? new Set(a) : null); } return knownMemo.get(k); };
  // ha：舊算法的代號（v100 以前記下的代號是交易時間四捨五入），兩個有一個帶入過就算帶入過
  const fresh = (type, sid, d, h, ha = '') => { const k = `${type}|${sid}|${d}`, kn = knownOf(type, sid, d); let s = seen.get(k); if (!s) seen.set(k, s = new Set()); if ((kn && (kn.has(h) || (ha && kn.has(ha)))) || s.has(h)) { dupN.set(k, (dupN.get(k) || 0) + 1); return false; } s.add(h); return true; };
  const dupSum = pre => sumQ([...dupN].filter(([k]) => k.startsWith(pre)), ([, n]) => n);
  // 調整明細表：分類（門市自己上傳時只看那間門市的倉庫）
  const takeRaw = [], wasteRaw = [], recv = new Map(), recvB = new Map(), prod = new Map(), other = new Map(), hqOut = new Map(), hqOutB = new Map();
  const addB = (map, k, c, b, q) => { const m = map.get(k) || {}, o = m[c] = m[c] || {}; o[b] = clampQty((o[b] || 0) + q); map.set(k, m); };
  // 門市之間調撥（2026-12-05 起）：門市倉庫的「出庫」＝寄出的門市（從那間門市扣）；另一間門市同一個品號、同數量（同一張單加總）、
  // 出庫日當天到後 2 天的「入庫」＝調入（不是總公司寄的，不對排單）。這次的檔案裡對不到的，再找之前匯過、還沒對到調入的調出
  const shopOfWh = wh => SHOPS.find(y => y.pos === wh), docN = v => Number(String(v).replace(/\D/g, '').slice(-9)) || 0;
  const docSum = rows => { const m = new Map(); for (const x of rows) { const k = [x.wh, x.doc, x.date, x.code].join('|'), o = m.get(k) || { sid: shopOfWh(x.wh).id, doc: x.doc, date: x.date, code: x.code, q: 0, rows: [], b: {} }; o.q = clampQty(o.q + x.q); o.rows.push(x); if (x.batch) o.b[x.batch] = clampQty((o.b[x.batch] || 0) + x.q); m.set(k, o); } return [...m.values()]; };
  const xOuts = docSum(adjRows.filter(x => x.kind === '出庫' && x.sign === '-' && shopOfWh(x.wh))), xIns = docSum(adjRows.filter(x => x.kind === '入庫' && x.sign === '+' && shopOfWh(x.wh)));
  for (const o of [...xOuts].sort((a, b) => cmp(a.date, b.date) || docN(a.doc) - docN(b.doc))) {
    const c = xIns.filter(i => !i.out && i.sid !== o.sid && i.code === o.code && Math.abs(i.q - o.q) < 1e-7 && i.date >= o.date && i.date <= addDays(o.date, 2)).sort((a, b) => cmp(a.date, b.date) || Math.abs(docN(a.doc) - docN(o.doc)) - Math.abs(docN(b.doc) - docN(o.doc)))[0];
    if (c) { c.out = o; o.in = c; }
  }
  const xUsed = new Set(xOuts.map(o => `xfer-out-${o.sid}-${o.date}-${o.doc}-${o.code}`));
  for (const i of xIns) {
    if (i.out) continue;
    const y = data.shops.filter(r => r.type === 'xout' && !xUsed.has(r.id) && r.shop !== i.sid && baseCode(r.product) === i.code && Math.abs(r.quantity - i.q) < 1e-7 && r.date <= i.date && r.date >= addDays(i.date, -2) && (!r.xto || (r.xto === i.sid && r.xinDoc === i.doc))).sort((a, b) => cmp(b.date, a.date))[0];
    if (y) { i.outRec = y; xUsed.add(y.id); }
  }
  const xRow = new Set(xIns.filter(i => i.out || i.outRec).flatMap(i => i.rows)), recvFix = [];
  for (const x of xRow) { const s = shopOfWh(x.wh), kn = x.h && knownOf('recv', s.id, x.date); if (kn && kn.has(x.h)) recvFix.push({ sid: s.id, d: x.date, code: x.code, q: x.q, b: x.batch, h: x.h }); }
  for (const x of adjRows) {
    const s = SHOPS.find(y => y.pos === x.wh);
    if (scope && !s) continue;
    if (s && x.kind === '出庫' && x.sign === '-') continue; // 門市調出：另外記（xOuts）
    if (xRow.has(x)) continue; // 門市調入：另外記
    const type = !s ? '' : x.kind === '領取' && x.sign === '-' ? 'take' : x.kind === '耗損' && x.sign === '-' ? 'waste' : x.kind === '入庫' && x.sign === '+' ? 'recv' : '';
    if (type && x.h && !fresh(type, s.id, x.date, x.h)) continue;
    if (type === 'take') takeRaw.push({ ...x, shop: s.id });
    else if (type === 'waste') wasteRaw.push({ ...x, shop: s.id });
    else if (type === 'recv') { const k = s.id + '|' + x.date, m = recv.get(k) || {}; m[x.code] = clampQty((m[x.code] || 0) + x.q); recv.set(k, m); if (x.batch) addB(recvB, k, x.code, x.batch, x.q); }
    else if (x.kind === '生產' && x.wh === POS_HQ && x.sign === '+') { const m = prod.get(x.date) || {}; m[x.code] = clampQty((m[x.code] || 0) + x.q); prod.set(x.date, m); }
    else {
      if (x.wh === POS_HQ && x.sign === '-') { const m = hqOut.get(x.date) || {}; m[x.code] = clampQty((m[x.code] || 0) + x.q); hqOut.set(x.date, m); if (x.kind === '出庫' && x.batch) addB(hqOutB, x.date, x.code, x.batch, x.q); }
      const k = `${whLabel(x.wh)}的${x.kind}`; other.set(k, clampQty((other.get(k) || 0) + x.q));
    }
  }
  // 入庫：之前帶入過的（有記代號）＋這次新的；之前是舊版匯入（沒有代號）就照這次的檔案取代
  for (const f of recvFix) { const k = f.sid + '|' + f.d; if (!recv.has(k)) recv.set(k, {}); }
  for (const [k, m] of [...recv]) {
    const [sid, d] = k.split('|'); if (!knownOf('recv', sid, d)) continue;
    const mk = sysMark(d), u = { ...((mk && mk.recv && mk.recv[sid]) || {}) }, ub = JSON.parse(JSON.stringify((mk && mk.recvB && mk.recvB[sid]) || {}));
    for (const [c, q] of Object.entries(m)) u[c] = clampQty((u[c] || 0) + q);
    for (const [c, bs] of Object.entries(recvB.get(k) || {})) for (const [b, q] of Object.entries(bs)) { const o = ub[c] = ub[c] || {}; o[b] = clampQty((o[b] || 0) + q); }
    recv.set(k, u); if (Object.keys(ub).length) recvB.set(k, ub);
  }
  // 之前當成入庫單（總公司寄的）帶入過、這次對到調出的列：從入庫單扣回來（入庫單只記代號、不記單號，所以要扣）
  for (const f of recvFix) {
    const k = f.sid + '|' + f.d, u = recv.get(k); if (!u) continue; u[f.code] = clampQty(Math.max(0, (u[f.code] || 0) - f.q)); if (u[f.code] <= 1e-7) delete u[f.code];
    const ub = recvB.get(k); if (ub && f.b && ub[f.code] && ub[f.code][f.b]) { ub[f.code][f.b] = clampQty(Math.max(0, ub[f.code][f.b] - f.q)); if (ub[f.code][f.b] <= 1e-7) delete ub[f.code][f.b]; if (!Object.keys(ub[f.code]).length) delete ub[f.code]; }
  }
  // 這次的調整明細表包含哪幾天（判斷少收要排單後 3 天的調整明細表都匯了）
  const covDays = new Set(adjRows.map(x => x.date)), covered = (sid, d) => (covShop(sid) && covDays.has(d)) || markCovers(sysMark(d), sid);
  // 門市入庫 → 揀貨總表的排單（照入庫日先後，先補最早還沒收齊的排單：入庫日當天或前 2 天；一天的排單可以分好幾張入庫單收）
  // 補完還多的＝揀貨總表寄門市沒有的入庫：入庫單只有品號第一段（沒有烙印），所以到揀貨總表「訂購人或指定倉是總公司、取貨門市是門市」的單（hq）
  // 找出完整品名（含烙印）→ 記成門市入貨（入貨日＝排單日，id adj-in-門市-排單日-品號）；找不到的不記（不猜一般品），每日檢查標「入庫多」，請門市手動登錄實際品項
  // 以入庫單為準（2026-11-23 起，第二關）：多收的照入庫單補記，品名找不到的記成「品項待確認」（pend，不是一般品，門市在入貨確認選實際品項）；
  // 排單後 2 天內的入庫單都沒收到的（少收）扣回來，記成「入庫少收」（type short）。要那三天的入庫單都匯了才判斷少收
  const recvRes = [], adjIn = [], pendIn = [], shortIn = [], shortEval = [], fill = new Set(); let recvErr = '';
  const ctx = [];
  if (recv.size) {
    const rdays = [...new Set([...recv.keys()].map(k => k.split('|')[1]))].sort(), minD = rdays[0], maxD = rdays[rdays.length - 1];
    const want = []; for (let d = addDays(minD, -4); d <= maxD; d = addDays(d, 1)) want.push(d);
    let days = {};
    try { days = await fetchStoreOutDays(want); } catch (e) { recvErr = '讀不到門市出庫量，門市入庫沒有核對：' + storeOutErr(e); }
    const pf = portalPrefixes();
    const pickTot = (d, s) => {
      const v = days[d], m = {}; if (!v || !v.found) return m;
      for (const x of ((v.stores || {})[s.name] || [])) {
        const code = clean(x[0]), name = clean(x[1]), q = Number(x[2]); if (!(q > 0) || isExcluded(name)) continue;
        const mp = code ? null : matchProductCell(name), c = (code || (mp ? productCodeOf(mp.name) : '')).toUpperCase().split('|')[0];
        if (!c || !pf.includes(codePrefix(c))) continue; m[c] = clampQty((m[c] || 0) + q);
      }
      return m;
    };
    if (!recvErr) for (const s of SHOPS) {
      const mine = rdays.filter(d => recv.has(s.id + '|' + d)); if (!mine.length) continue;
      // 第一輪：照揀貨總表（商品總計）找出入庫單對到哪幾天的排單，App 沒有那天的入貨就先帶入
      const picks = {}; for (const d of want) { const t = pickTot(d, s); if (Object.keys(t).length) picks[d] = t; }
      // hq：總公司訂、取貨門市是這家的單 [{ day, code, name, left }]
      const hqRows = []; for (const d of want) { const v = days[d]; if (!v || !v.found) continue; for (const x of ((v.hq || {})[s.name] || [])) { const q = Number(x[2]), code = clean(x[0]).toUpperCase(), name = clean(x[1]); if (q > 0 && !isExcluded(name)) hqRows.push({ day: d, code, name, left: q }); } }
      // 之前匯過的入庫（這次沒有的日子）也算進去，才知道哪幾天的排單已經收過
      const recvs = {}; for (const d of want) { if (recv.has(s.id + '|' + d)) continue; const mk = sysMark(d), rv = mk && mk.recv && mk.recv[s.id]; if (rv) recvs[d] = rv; }
      for (const d of mine) recvs[d] = recv.get(s.id + '|' + d);
      const M = recvMatch(picks, recvs);
      for (const d of mine) {
        const used = [...(M.used[d] || [])].sort();
        for (const p of used) if (canStoreOut(s.id) && !data.shops.some(r => r.shop === s.id && r.type === 'in' && r.date === p && String(r.id).startsWith('pt-in-'))) fill.add(p);
        recvRes.push({ sid: s.id, date: d, q: sumQ(Object.values(recv.get(s.id + '|' + d)), v => v), used, found: [], unfound: [], short: [] });
      }
      ctx.push({ s, mine, recvs, hqRows, apiPicks: picks, usedP: new Set(mine.flatMap(d => [...(M.used[d] || [])])) });
    }
  }
  // 對到的排單日 App 還沒有門市入貨（例如那天忘了同步）→ 先從揀貨總表帶入（門市銷售的組合品要用到入貨的訂單單號）
  const fillDays = [...fill].sort();
  if (fillDays.length) { await syncStoreOut(fillDays, { quiet: true }); rebuild(); }
  // 第二輪：照 App 實際的門市入貨（揀貨總表帶入的、門市手動登錄的；這次要重算的補記不算）對入庫單，以入庫單為準：多收補記、少收扣回
  for (const { s, mine, recvs, hqRows, apiPicks, usedP } of ctx) {
    const rs = shopReset(s.id), cut = rs ? rs.cut : '', planAll = shopBatchPlan();
    // 晚到的入庫（2026-12-08 起）：入庫最晚補到排單後 RECV_LATE 天，這次檔案的入庫日前後的入庫單都要算進來（之前匯過的存在 sys-日期；
    // 例如重匯比較早的日子，之後晚到的入庫也要算）。排單從 lo 起算：lo 往後 RECV_LATE 天內的排單可能補到 lo 以前的排單該用的入庫，
    // 所以少收只判斷 evalFrom（這次最早的入庫日往前 RECV_LATE 天）以後的排單
    const lo = addDays(mine[0], -2 * RECV_LATE), hi = [addDays(mine[mine.length - 1], RECV_LATE), TODAY()].sort()[0], evalFrom = addDays(mine[0], -RECV_LATE);
    for (let d = lo; d <= hi; d = addDays(d, 1)) { if (recvs[d] || mine.includes(d)) continue; const mk = sysMark(d), rv = mk && mk.recv && mk.recv[s.id]; if (rv) recvs[d] = rv; }
    if (cut) for (const d of Object.keys(recvs)) if (d <= cut) delete recvs[d]; // 歸零以前的入庫已經盤進去了
    const picks = {}, carry = [];
    for (const r of data.shops) if (r.shop === s.id && r.type === 'in' && !r.aud && !r.xfrom && !String(r.id).startsWith('adj-in-') && r.date >= lo && r.date <= hi) {
      if (cut && r.date <= cut) { carry.push({ day: r.date, product: r.product, left: r.quantity, parts: (planAll.get(r.id) || []).map(x => ({ ...x })) }); continue; } // 歸零前排單的：入庫在歸零後的才算（照入庫日）
      const c = baseCode(r.product), m = picks[r.date] = picks[r.date] || {}; m[c] = clampQty((m[c] || 0) + r.quantity);
    }
    // 對到的排單日 App 還是沒有這間門市的入貨（匯入的帳號沒有這間門市的權限、不能補帶，或補帶失敗）→ 先照入口網站的出庫量核對入庫單，
    // 不記成多收、也不判斷少收（2026-12-14 起，v110）。之前 12/12 京站帳號匯入三家門市的調整明細表，A11、東橋 12/11 的入庫單整批記成
    // 「品項待確認」，12/14 總公司同步帶入 12/11 的門市入貨後就重複了（A11 163 個、東橋 203 個）
    const virt = new Set();
    for (const P of usedP) {
      if (P < lo || P > hi || !apiPicks[P] || (cut && P <= cut) || data.shops.some(r => r.shop === s.id && r.type === 'in' && r.date === P && String(r.id).startsWith('pt-in-'))) continue;
      virt.add(P); const m = picks[P] = picks[P] || {};
      for (const [c, q] of Object.entries(apiPicks[P])) m[c] = clampQty((m[c] || 0) + q);
    }
    const M = recvMatch(picks, recvs);
    for (const d of mine) {
      const rr = recvRes.find(x => x.sid === s.id && x.date === d), sur = M.surplus[d] || {};
      rr.virt = [...virt];
      if (cut && d <= cut) { rr.used = []; rr.beforeReset = true; continue; }
      for (const [c, q] of Object.entries(sur)) {
        let left = q;
        // 盤點歸零前排單、歸零後才入庫：品名、批號照那筆入貨，入貨日＝入庫日
        for (const h of carry) {
          if (left <= 1e-7) break; if (h.left <= 1e-7 || h.day < addDays(d, -2) || baseCode(h.product) !== c) continue;
          const t = clampQty(Math.min(left, h.left)); h.left = clampQty(h.left - t); left = clampQty(left - t);
          const scan = {}; let need = t; for (const pt of h.parts) { if (need <= 1e-7) break; if (!pt.batch || pt.qty <= 1e-7) continue; const u = clampQty(Math.min(need, pt.qty)); pt.qty = clampQty(pt.qty - u); need = clampQty(need - u); scan[pt.batch] = clampQty((scan[pt.batch] || 0) + u); }
          const f = { sid: s.id, date: d, rday: d, product: h.product, q: t, carry: h.day, scan }; rr.found.push(f); adjIn.push(f);
        }
        for (const h of hqRows) {
          if (left <= 1e-7) break; if (h.left <= 1e-7 || h.day < addDays(d, -2) || h.day > d) continue;
          const p = (h.code && matchProductCell(h.code)) || matchProductCell(h.name); if (!p || baseCode(p.name) !== c) continue;
          const t = clampQty(Math.min(left, h.left)); h.left = clampQty(h.left - t); left = clampQty(left - t);
          const f = { sid: s.id, date: h.day, rday: d, product: p.name, q: t }; rr.found.push(f); adjIn.push(f);
        }
        if (left > 1e-7) { rr.unfound.push([c, left]); pendIn.push({ sid: s.id, date: d, code: c, q: left }); }
      }
      rr.short = Object.entries(M.need).filter(([p]) => rr.used.includes(p)).flatMap(([p, m]) => Object.entries(m).filter(([, q]) => q > 1e-7).map(([c, q]) => `${md(p)} ${c}×${fmt(q)}`));
    }
    // 少收：排單日 P、P＋1、P＋2 這間門市的調整明細表都匯了（那天門市沒有入庫單也算），P 還沒收齊的
    // 晚到的入庫補回排單以後，之前記的入庫少收在這裡重新判斷（沒有少收就刪掉，shortDrop）
    for (const P of Object.keys(picks)) {
      if (virt.has(P) || P < evalFrom || ![P, addDays(P, 1), addDays(P, 2)].every(x => covered(s.id, x))) continue;
      shortEval.push({ sid: s.id, date: P });
      for (const [c, q] of Object.entries(M.need[P] || {})) if (q > 1e-7) shortIn.push({ sid: s.id, date: P, code: c, q });
    }
  }
  // 揀貨總表 hq 單找到的多收 → 門市入貨紀錄（入貨日＝排單日；同一間門市再匯入一次會取代這次範圍內的）
  const adjInRecs = [], adjInDrop = [], who0 = myName(), at0 = nowIso(), acc = new Map();
  for (const x of adjIn) { if (!canShop(x.sid)) continue; const id = `adj-in-${x.sid}-${x.date}-${productCodeOf(x.product)}${x.carry ? '-c' : ''}`, a = acc.get(id) || { ...x, id, q: 0, scan: {} }; a.q = clampQty(a.q + x.q); if ((x.rday || '') > (a.rday || '')) a.rday = x.rday; for (const [b, q] of Object.entries(x.scan || {})) a.scan[b] = clampQty((a.scan[b] || 0) + q); acc.set(id, a); }
  for (const x of acc.values()) { const old = data.shops.find(r => r.id === x.id), sc = Object.keys(x.scan).length ? { scan: x.scan } : {}; adjInRecs.push(old ? { ...old, product: x.product, quantity: x.q, rday: x.rday, ...sc, ...stampEdit() } : { id: x.id, shop: x.sid, type: 'in', date: x.date, fromDate: x.date, rday: x.rday, product: x.product, quantity: x.q, batch: '', ...sc, expiryDate: shopExpiryFor(x.product, x.date), note: x.carry ? `盤點歸零後才入庫（${md(x.carry)} 排單）` : '揀貨總表：總公司訂的門市單（對入庫單）', seq: nextSeq(), by: who0, at: at0 }); }
  // 品項待確認的多收（找不到品名）：先記成同一個品號第一段的一般品＋pend（門市確認過品項的保留門市選的）
  for (const x of pendIn) {
    if (!canShop(x.sid)) continue; const p = matchProductCell(x.code); if (!p) continue;
    const id = `adj-in-${x.sid}-${x.date}-${x.code}-p`, old = data.shops.find(r => r.id === id);
    adjInRecs.push(old ? { ...old, quantity: x.q, rday: x.date, ...stampEdit() } : { id, shop: x.sid, type: 'in', date: x.date, fromDate: x.date, rday: x.date, product: p.name, quantity: x.q, batch: '', pend: true, expiryDate: shopExpiryFor(p.name, x.date), note: '入庫單多收（品項待確認：入庫單沒有烙印，請門市選實際品項）', seq: nextSeq(), by: who0, at: at0 });
  }
  // 入庫少收：從那天的門市入貨扣回（扣那天這個品號第一段數量最多的品項；門市帳同一個品號第一段互相扣）
  const shortRecs = [], shortDrop = [];
  for (const x of shortIn) {
    if (!canShop(x.sid)) continue;
    const ins = data.shops.filter(r => r.shop === x.sid && r.type === 'in' && !r.aud && !r.xfrom && r.date === x.date && baseCode(r.product) === x.code).sort((a, b) => b.quantity - a.quantity), p = ins[0] ? ins[0].product : (matchProductCell(x.code) || {}).name; if (!p) continue;
    const id = `adj-short-${x.sid}-${x.date}-${x.code}`, old = data.shops.find(r => r.id === id);
    shortRecs.push(old ? { ...old, quantity: x.q, ...stampEdit() } : { id, shop: x.sid, type: 'short', date: x.date, product: p, quantity: x.q, batch: '', note: '入庫少收（排單後 2 天內的入庫單都沒收到）', seq: nextSeq(), by: who0, at: at0 });
  }
  for (const e of shortEval) for (const r of data.shops) if (r.shop === e.sid && r.date === e.date && String(r.id).startsWith(`adj-short-${e.sid}-${e.date}-`) && !shortRecs.some(y => y.id === r.id)) shortDrop.push(r.id);
  // 只重算這次檔案裡入庫日的補記（2026-12-08 起）：之前匯入某天會刪掉那間門市入庫日前 2 天的補記，那幾天的入庫這次沒有重算
  // （例如門市晚上只上傳今天的報表，昨天的多收補記就不見了）。補記的 rday＝入庫日；之前記的沒有 rday：品項待確認（-p）、盤點歸零後才入庫（-c）
  // 的入貨日就是入庫日，揀貨總表找到的（入貨日＝排單日）那天起 3 天裡有入庫單的日子都在這次的檔案裡才重算
  for (const { s, mine, recvs } of ctx) for (const r of data.shops) {
    const id = String(r.id); if (r.shop !== s.id || !id.startsWith('adj-in-') || adjInRecs.some(y => y.id === id)) continue;
    const src = r.rday || (id.endsWith('-p') || id.endsWith('-c') ? r.date : ''), ds = src ? [src] : [r.date, addDays(r.date, 1), addDays(r.date, 2)].filter(x => recvs[x] || mine.includes(x));
    if (ds.length && ds.every(x => mine.includes(x))) adjInDrop.push(id);
  }
  // 門市領取、耗損 → 產品（補帶入貨可能新增產品，所以放在補帶之後）；調整明細表只有品號第一段，對到一般品（例如 CK-01 6原）
  const takeUn = new Set(), groupAdj = raw => { const g = new Map(); for (const x of raw) { const p = matchProductCell(x.code); if (!p || isExcluded(p.name)) { takeUn.add(x.code); continue; } const k = x.shop + '|' + x.date, m = g.get(k) || new Map(); m.set(p.name, clampQty((m.get(p.name) || 0) + x.q)); g.set(k, m); } return g; };
  const take = groupAdj(takeRaw), waste = groupAdj(wasteRaw);
  // 門市調出 → 寄出的門市扣（調出單上的批號先扣）；對到的調入 → 收到的門市的入貨（id 照單號，再匯入一次只會更新同一筆）
  const xferRecs = [], xferUn = new Set(), xStart = shopStartDate(), xOk = (sid, d) => canShop(sid) && (!xStart || d >= xStart);
  for (const o of xOuts) {
    const p = matchProductCell(o.code); if (!p || isExcluded(p.name)) { xferUn.add(o.code); continue; } if (!xOk(o.sid, o.date)) continue;
    const id = `xfer-out-${o.sid}-${o.date}-${o.doc}-${o.code}`, old = data.shops.find(r => r.id === id), to = o.in ? { xto: o.in.sid, xtoDate: o.in.date, xinDoc: o.in.doc } : old && old.xto ? { xto: old.xto, xtoDate: old.xtoDate, xinDoc: old.xinDoc } : {};
    const { xto: _a, xtoDate: _b, xinDoc: _c, pref: _d, ...keep } = old || {};
    const base = { shop: o.sid, type: 'xout', date: o.date, product: p.name, quantity: o.q, ...(Object.keys(o.b).length ? { pref: o.b } : {}), xdoc: o.doc, ...to, note: `門市調撥：調出${to.xto ? '到' + shopName(to.xto) : '（還沒對到調入）'}` };
    xferRecs.push(old ? { ...keep, ...base, ...stampEdit() } : { id, ...base, batch: '', seq: nextSeq(), by: who0, at: at0 });
  }
  for (const i of xIns) {
    if (!i.out && !i.outRec) continue;
    const p = matchProductCell(i.code); if (!p || isExcluded(p.name)) { xferUn.add(i.code); continue; } if (!xOk(i.sid, i.date)) continue;
    const from = i.out ? i.out.sid : i.outRec.shop, outId = i.out ? `xfer-out-${i.out.sid}-${i.out.date}-${i.out.doc}-${i.out.code}` : i.outRec.id;
    if (i.outRec && canShop(i.outRec.shop)) xferRecs.push({ ...i.outRec, xto: i.sid, xtoDate: i.date, xinDoc: i.doc, note: `門市調撥：調出到${shopName(i.sid)}`, ...stampEdit() });
    const id = `xfer-in-${i.sid}-${i.date}-${i.doc}-${i.code}`, old = data.shops.find(r => r.id === id), { scan: _s, ...keep } = old || {};
    const base = { shop: i.sid, type: 'in', date: i.date, fromDate: i.date, product: p.name, quantity: i.q, xfrom: from, xout: outId, ...(Object.keys(i.b).length ? { scan: i.b } : {}), expiryDate: shopExpiryFor(p.name, i.date), note: `門市調撥：由${shopName(from)}調入` };
    xferRecs.push(old ? { ...keep, ...base, ...stampEdit() } : { id, ...base, batch: '', seq: nextSeq(), by: who0, at: at0 });
  }
  // 交易明細表：總公司 → 出貨批號（總公司匯入才有）；門市 → 銷售（只扣門市自己的帳）
  let P = null, txErr = '';
  // 勾「重算」時只重算門市銷售：總公司出貨批號不動（舊的日子再匯一次可能照新規則改到總公司的資料）
  const hqRows = scope || files.redo ? [] : txFiles.flatMap(f => f.hq.rows);
  if (hqRows.length && can('ship')) { try { P = await txBuild({ rows: hqRows, hasOrder: txFiles.some(f => f.hq.hasOrder) }); } catch (e) { txErr = e.message; } }
  let RM = null; if (!scope && !files.redo && can('ship')) { try { RM = await txRematchPlan(P ? P.txs : []); } catch (e) { RM = null; } }
  // 檔案包含、但總公司沒有開單的日子（2026-12-09 起）：記下來，每日檢查改標「沒有開單」，不會一直顯示「沒匯」（12/05 總公司只有一列運費、12/06 週日沒有開單）
  const txNone = !scope && !files.redo && can('ship') && !txErr ? [...new Set(txFiles.flatMap(f => (f.hq && f.hq.days) || []))].filter(d => d < TODAY() && !hqRows.some(x => x.tx === d) && !data.txbs.some(t => t.tx === d) && !txNoneOn(d)).sort() : [];
  const sStart = shopStartDate();
  // 門市帳起算日以前的列不記代號（本來就不匯入）；沒有這間門市權限的、門市上傳時其他門市的列不匯入
  // 重算（2026-12-07 起）：這次的檔案包含這間門市這天帶入過的全部列（例如總公司隔天匯入全部、或重新匯入那天完整的交易明細表），
  // 就照這次的檔案重新整理那天的銷售、取代上次的數字（組合品的規則改過時，之前帶入的也會照新規則重算）；只有一部分的檔案照舊只加上沒帶入過的
  const hAll = new Map(); for (const f of txFiles) for (const [k, a] of [...((f.shop && f.shop.hashes) || []), ...((f.shop && f.shop.alts) || [])]) { const x = hAll.get(k) || hAll.set(k, new Set()).get(k); for (const h of a) x.add(h); }
  // 勾「重算」（總公司匯入才有）：檔案裡每一天都照這次的檔案取代（之前沒記代號的日子本來就是取代）
  const redo = new Set([...hAll].filter(([k, x]) => { const [sid, d] = k.split('|'); if (!d || !canShop(sid) || (sStart && d < sStart) || (oldCut && d < oldCut)) return false; const kn = knownOf('sale', sid, d); return kn && kn.size && (files.redo && !scope || [...kn].every(h => x.has(h))); }).map(([k]) => k));
  // 數量檢查（2026-12-08 起）：同一天的交易明細表是累計的，加上去以後這間門市這天的銷售不會比檔案整天的數量多。
  // 會多出來＝代號對不上（同一天用不同的匯出方式上傳，12/06 三家門市的銷售被重複帶入約兩倍）：檔案的數量不比之前帶入的少就照檔案取代，比較少（比較早匯出的檔案）就不加
  const qOf = g => sumQ(g.items, i => i.quantity), best = new Map(), qFile = new Map();
  txFiles.forEach((f, fi) => { const m = new Map(); for (const g of (f.shop && f.shop.groups) || []) if (g.date) m.set(g.shop + '|' + g.date, (m.get(g.shop + '|' + g.date) || 0) + qOf(g)); for (const [k, q] of m) if (!qFile.has(k) || q >= qFile.get(k)) { qFile.set(k, q); best.set(k, fi); } });
  const dSeen = new Map(), dryFresh = (sid, d, h, ha) => { const k = sid + '|' + d, kn = knownOf('sale', sid, d); let x = dSeen.get(k); if (!x) dSeen.set(k, x = new Set()); if ((kn && (kn.has(h) || (ha && kn.has(ha)))) || x.has(h)) return false; x.add(h); return true; };
  const qNew = new Map(); for (const f of txFiles) for (const g of parseShopPaste(f.text, SHOPS[0].id, { skip: (sid, d, h, ha) => !d || (oldCut && d < oldCut) || !canShop(sid) || (sStart && d < sStart) || redo.has(sid + '|' + d) || !dryFresh(sid, d, h, ha) }).groups) if (g.date) qNew.set(g.shop + '|' + g.date, (qNew.get(g.shop + '|' + g.date) || 0) + qOf(g));
  const over = new Map(); // 門市|日期 → { had, add, full, act: 'redo'（照檔案取代）| 'skip'（不加） }
  for (const [k, n] of qNew) {
    if (!(n > 0) || redo.has(k)) continue; const [sid, d] = k.split('|'), full = qFile.get(k) || 0;
    const had = sumQ(data.shops.filter(r => r.shop === sid && r.type === 'sale' && r.date === d && String(r.id).startsWith(`imp-sale-${sid}-${d}-`)), r => r.quantity);
    if (had > 0 && had + n > full + 1e-6) { const act = full >= had ? 'redo' : 'skip'; over.set(k, { had, add: n, full, act }); if (act === 'redo') redo.add(k); }
  }
  const freshRedo = (sid, d, h) => { const k = `sale|${sid}|${d}`; let x = seen.get(k); if (!x) seen.set(k, x = new Set()); if (x.has(h)) return false; x.add(h); return true; };
  // 取代的日子只用這次的檔案裡最完整的一份（同一天選了好幾份不同匯出方式的檔案時，代號對不上也不會重複）
  const skipOver = (k) => { dupN.set('sale|' + k, (dupN.get('sale|' + k) || 0) + 1); return true; };
  const saleSkip = fi => (shop, d, h, ha) => { const k = shop + '|' + d; return !canShop(shop) || isOld(d) ? true : (sStart && d && d < sStart) ? false : over.has(k) && over.get(k).act === 'skip' ? skipOver(k) : redo.has(k) ? (best.has(k) && best.get(k) !== fi) || !freshRedo(shop, d, h) : !fresh('sale', shop, d, h, ha); };
  const accCtx = ordAccCtx(); // 同一個訂單單號、不同天刷的配件（v106）
  const salesAll = mergeShopGroups(txFiles.flatMap((f, fi) => parseShopPaste(f.text, SHOPS[0].id, { skip: saleSkip(fi), acc: accCtx }).groups).filter(g => g.date && canShop(g.shop)));
  const sales = salesAll.filter(g => !sStart || g.date >= sStart), salesBefore = salesAll.filter(g => sStart && g.date < sStart);
  const adjGroups = g => [...g.entries()].map(([k, m]) => { const [shop, date] = k.split('|'); return { shop, date, items: [...m].map(([product, quantity]) => ({ product, quantity })).sort((a, b) => productOrder(a.product, b.product)) }; }).filter(g => canShop(g.shop) && (!sStart || g.date >= sStart));
  const takes = adjGroups(take), wastes = adjGroups(waste);
  const ADJ_NOTE = { take: '調整明細：領取', waste: '調整明細：耗損' };
  // 加上去（記過代號的日子、或第一次匯）或取代（之前用舊版匯入、沒有代號：照這次的檔案取代上次的數字）
  const impMode = (type, sid, d) => type === 'sale' && redo.has(sid + '|' + d) ? 'replace' : knownOf(type, sid, d) ? 'add' : data.shops.some(r => r.shop === sid && r.type === type && r.date === d && String(r.id).startsWith(`imp-${type}-${sid}-${d}-`)) ? 'replace' : 'add';
  const impRecs = (g, type) => (g.mode === 'replace' ? shopImportRecords : shopImportAdd)(g.shop, type, g.date, g.items, ADJ_NOTE[type] || '批次匯入');
  // 預估缺口（門市銷售、領取一起算）
  let list = [...data.shops.filter(y => !adjInDrop.includes(y.id) && !shortDrop.includes(y.id) && !adjInRecs.some(z => z.id === y.id) && !shortRecs.some(z => z.id === y.id) && !xferRecs.some(z => z.id === y.id)), ...adjInRecs, ...shortRecs, ...xferRecs]; const planned = [];
  for (const [type, gs] of [['sale', sales], ['take', takes], ['waste', wastes]]) for (const g0 of gs) { const g = { ...g0, mode: impMode(type, g0.shop, g0.date) }, x = impRecs(g, type); list = [...list.filter(y => !x.removes.includes(y.id) && !x.recs.some(z => z.id === y.id)), ...x.recs]; planned.push({ type, ...g, ...x }); }
  const Ls = new Map([...new Set([...planned.map(g => g.shop), ...xferRecs.map(r => r.shop)])].map(s => [s, shopLedger(s, list)]));
  const back = ordBackPlan(accCtx, list, canShop); // 先刷蛋糕、之後才刷配件：回頭改那天的一般品（v107）
  const shortOf = g => sumQ(g.recs, r => ((Ls.get(g.shop).outs.get(r.id)) || {}).short || 0);
  // 生產核對
  const prodRes = [...prod.entries()].sort().map(([d, m]) => { const app = stockInOn(d), codes = [...new Set([...Object.keys(m), ...Object.keys(app)])].sort(productOrder); return { d, n: codes.length, diff: codes.map(c => [c, m[c] || 0, app[c] || 0]).filter(x => Math.abs(x[1] - x[2]) > 1e-7), synced: data.movements.some(r => r.date === d && r.type === 'shipment') }; });
  toast('整理好了，請看預覽', false, 2000);
  const sec = (title, inner) => `<h3 style="margin:14px 0 6px">${title}</h3>${inner}`;
  const impQ = (type, g) => sumQ(data.shops.filter(r => r.shop === g.shop && r.type === type && r.date === g.date && String(r.id).startsWith(`imp-${type}-${g.shop}-${g.date}-`)), r => r.quantity);
  const modeB = (gs, dupQ, type = '') => gs.some(g => g.mode === 'replace') ? badge(type ? `取代上次（原本 ${fmt(sumQ(gs.filter(g => g.mode === 'replace'), g => impQ(type, g)))} 個）` : '取代上次', 'other') : gs.length ? badge('加上去', 'ok') : dupQ ? badge('都帶入過了', 'other') : '—';
  const saleRows = SHOPS.map(s => {
    const gs = planned.filter(g => g.type === 'sale' && g.shop === s.id), dd = [...dupN].filter(([k]) => k.startsWith(`sale|${s.id}|`)), dupQ = sumQ(dd, ([, n]) => n);
    if (!gs.length && !dupQ) return '';
    const ds = [...new Set([...gs.map(g => g.date), ...dd.map(([k]) => k.split('|')[2])])].sort(), sh = sumQ(gs, shortOf);
    return `<tr>${td(esc(s.name))}${td(esc(ds.map(md).join('、')))}<td class="num">${gs.reduce((n, g) => n + g.items.length, 0)}</td><td class="num">${fmt(sumQ(gs.flatMap(g => g.items)))}</td><td class="num">${dupQ ? fmt(dupQ) : '—'}</td><td class="num">${sh ? badge(fmt(sh), 'bad') : '—'}</td>${td(modeB(gs, dupQ, 'sale'))}</tr>`;
  }).filter(Boolean);
  const adjRowsOf = type => planned.filter(g => g.type === type).map(g => { const sh = shortOf(g); return `<tr>${td(esc(shopName(g.shop)))}${tdm(g.date)}${td(esc(g.items.map(i => `${i.product} ×${fmt(i.quantity)}`).join('、')))}<td class="num">${sh ? badge(fmt(sh), 'bad') : '—'}</td>${td(modeB([g], 0))}</tr>`; });
  const wasteRows = adjRowsOf('waste'), takeRows = adjRowsOf('take');
  const xferRows = xferRecs.filter(r => r.type === 'xout').map(r => { const sh = ((Ls.get(r.shop).outs.get(r.id)) || {}).short || 0, i = xferRecs.find(y => y.type === 'in' && y.xout === r.id) || data.shops.find(y => y.type === 'in' && y.xout === r.id); return `<tr>${td(esc(shopName(r.shop)))}${tdm(r.date)}${td(esc(r.product))}<td class="num">${fmt(r.quantity)}</td>${td(r.xto ? esc(`${shopName(r.xto)}（${md(r.xtoDate || (i && i.date) || r.date)}）`) : badge('還沒對到調入', 'other'))}${td(r.pref ? `<span class="mono">${esc(Object.entries(r.pref).map(([b, q]) => `${b}×${fmt(q)}`).join('、'))}</span>` : '—')}<td class="num">${sh ? badge(fmt(sh), 'bad') : '—'}</td></tr>`; });
  const recvRows = recvRes.map(x => `<tr>${td(esc(shopName(x.sid)))}${tdm(x.date)}<td class="num">${fmt(x.q)}</td>${td(x.used.length ? x.used.map(p => md(p) + ' 排單').join('、') + (fillDays.some(p => x.used.includes(p) && !(x.virt || []).includes(p)) ? '（剛從揀貨總表補帶入）' : '') + ((x.virt || []).some(p => x.used.includes(p)) ? `（${x.virt.filter(p => x.used.includes(p)).map(md).join('、')} 的門市入貨 App 還沒有：先照入口網站的出庫量核對，總公司同步後就會帶入）` : '') : '—')}${td([x.beforeReset ? badge('盤點歸零前，不算', 'other') : '', (x.found || []).length ? badge('記成入貨', 'due') + ' ' + esc(x.found.map(f => f.carry ? `${f.product}×${fmt(f.q)}（${md(f.carry)} 排單、盤點後才入庫）` : `${f.product}×${fmt(f.q)}（${md(f.date)} 排單）`).join('、')) : '', (x.unfound || []).length ? badge('品項待確認', 'due') + ' ' + esc(x.unfound.map(([c, q]) => `${c}×${fmt(q)}`).join('、')) : ''].filter(Boolean).join(' ') || badge('都在排單裡', 'ok'))}${td(x.short && x.short.length ? esc(x.short.slice(0, 6).join('、')) : '—')}</tr>`);
  const prodRows = prodRes.map(x => `<tr>${tdm(x.d)}<td class="num">${x.n}</td>${td(!x.synced ? badge('總表還沒同步這天', 'due') : !x.diff.length ? badge('全部一致', 'ok') : badge(`${x.diff.length} 項不同`, 'due') + ' ' + esc(x.diff.slice(0, 8).map(([c, a, b]) => `${c} 系統 ${fmt(a)}／總表 ${fmt(b)}`).join('、')))}</tr>`);
  // 帶入過、這次略過的列
  const dupTxt = [['sale|', '銷售'], ['take|', '領取'], ['waste|', '耗損'], ['recv|', '入庫']].map(([p, lab]) => { const n = dupSum(p); return n ? `${lab} ${n} 列` : ''; }).filter(Boolean).join('、');
  // 批號：入庫單上的批號（門市入貨的批號）、總公司出庫的批號（寄門市的）
  const rbQ = sumQ([...recvB.values()].flatMap(m => Object.values(m).flatMap(bs => Object.values(bs))), q => q), obDays = [...hqOutB.keys()].sort();
  const oldFmt = adjFiles.filter(f => !f.adj.hasBatch).map(f => f.name);
  const batchTxt = [rbQ ? `入庫單上的批號 ${fmt(rbQ)} 個，記成門市入貨的批號（取代推定）` : '', obDays.length ? `總公司出庫的批號（${obDays.map(md).join('、')}），當成那天寄門市的批號` : '', oldFmt.length ? `「${oldFmt.join('」「')}」是舊格式（沒有批號欄），門市入貨的批號只能照總公司出貨推定` : ''].filter(Boolean);
  const html = [
    dupTxt ? `<div class="notice">門市上傳過、或之前匯過的列<strong>不會再帶入</strong>：${esc(dupTxt)}。沒帶入過的才加上去。</div>` : '',
    hqRows.length ? sec('總公司出貨批號（交易明細・倉庫 1）', !can('ship') ? '<p class="modal-note">你沒有「出貨」權限，總公司的部分不會匯入。</p>' : txErr ? `<div class="notice warning">${esc(txErr)}；總公司的部分這次不會匯入。</div>` : txPreviewHtml(P, RM)) : (RM && RM.n ? sec('之前對不到排單表的交易明細', `<p class="modal-note"><strong>這次對到了 ${fmt(RM.q)} 個</strong>：${esc(RM.list.slice(0, 6).join('、'))}，會改成那天的批號。</p>`) : ''),
    txNone.length ? `<p class="modal-note">${esc(txNone.map(md).join('、'))} 總公司沒有開單（檔案裡只有門市的列或運費），營運總覽的每日檢查會標「沒有開單」，不算沒匯。</p>` : '',
    oldN.size ? `<div class="notice warning">門市上傳只帶入今天和昨天（${md(oldCut)} 起）的資料：檔案裡 ${esc([...oldN.keys()].sort().map(md).join('、'))} 的列不匯入。之前的日子要重匯，請總公司用「匯入系統報表」。</div>` : '',
    saleRows.length || salesBefore.length ? sec(`門市銷售（交易明細・倉庫 ${esc(SHOPS.map(s => s.pos).join('、'))}）`, `${over.size ? `<div class="notice warning"><strong>這次的檔案跟之前帶入的列對不上</strong>（同一天用不同的匯出方式上傳），照數量判斷，不會重複扣：${esc([...over].map(([k, o]) => { const [sid, d] = k.split('|'); return `${shopName(sid)} ${md(d)} 之前帶入 ${fmt(o.had)} 個、檔案整天 ${fmt(o.full)} 個 → ${o.act === 'redo' ? '照這次的檔案取代' : '檔案比之前帶入的少，不加上去'}`; }).join('；'))}</div>` : ''}${saleRows.length ? `<div class="table-scroll">${table(['門市', '日期', '品項#', '這次加上去#', '帶入過略過（列）#', '缺口#', '方式'], saleRows, '')}</div>` : ''}${salesBefore.length ? `<p class="modal-note">${esc([...new Set(salesBefore.map(g => md(g.date)))].join('、'))} 在門市帳起算日（${md(sStart)}）以前，不匯入。</p>` : ''}<p class="modal-note">${accCtx.n ? `同一個訂單單號、不同張單（或不同天）刷的烙印／腰帶照訂單單號組回組合品 ${fmt(accCtx.n)} 個。` : ''}${back.n ? `<strong>先刷蛋糕、之後才刷烙印／腰帶的</strong>：回頭把 ${esc([...back.days].sort((a, b) => cmp(a.split('|')[1], b.split('|')[1])).map(k => `${shopName(k.split('|')[0])} ${md(k.split('|')[1])}`).join('、'))} 算成一般品的 ${fmt(back.n)} 個改成組合品。` : ''}${files.redo && !scope ? '<strong>重算</strong>：檔案裡每一天都照這次的檔案<strong>取代</strong>上次匯入的數字（總公司出貨批號不動）。' : '帶入過的列略過、沒帶入過的加上去；檔案包含這天帶入過的全部列（例如隔天匯入完整的檔案）、或之前用舊版匯入的日子，照這次的檔案<strong>取代</strong>上次的數字。'}先扣 POS 上的批號，門市沒有那個批號才照先到期先扣。只扣門市自己的帳，跟總公司無關。</p>`) : '',
    wasteRows.length ? sec('門市耗損（調整明細，記成報廢）', `<div class="table-scroll">${table(['門市', '日期', '這次加上去', '缺口#', '方式'], wasteRows, '')}</div><p class="modal-note">員工摔壞、已過效期等，照先到期先扣（過期的也扣得到）。</p>`) : '',
    xferRows.length || xferUn.size ? sec('門市之間調撥（調整明細：門市的出庫 → 另一間門市的入庫）', `${xferRows.length ? `<div class="table-scroll">${table(['寄出門市', '調出日', '品項', '數量#', '收到的門市（調入日）', '調出單的批號', '缺口#'], xferRows, '')}</div>` : ''}<p class="modal-note">寄出的門市記「調出」（有批號先扣那個批號）；收到的門市記成「調入」，批號、可販售期照寄出那批貨，不對總公司的排單。對不到調入的（例如隔天才入庫）先只扣寄出的門市，之後匯入有調入單的那天會自動對上。${xferUn.size ? `產品清單沒有、沒有匯入：${esc([...xferUn].join('、'))}` : ''}</p>`) : '',
    takeRows.length || takeUn.size ? sec('門市領取（調整明細）', `${takeRows.length ? `<div class="table-scroll">${table(['門市', '日期', '這次加上去', '缺口#', '方式'], takeRows, '')}</div>` : ''}${takeUn.size ? `<p class="modal-note">產品清單沒有、沒有匯入：${esc([...takeUn].join('、'))}</p>` : ''}`) : '',
    shortRecs.length || shortDrop.length ? sec('入庫少收（排單後 2 天內的入庫單都沒收到，從門市入貨扣回）', shortRecs.length ? `<div class="table-scroll">${table(['門市', '排單日', '品項', '少收#'], shortRecs.map(r => `<tr>${td(esc(shopName(r.shop)))}${tdm(r.date)}${td(esc(r.product))}<td class="num">${fmt(r.quantity)}</td></tr>`), '')}</div>` : '<p class="modal-note">之前記的入庫少收這次都收到了，會刪掉。</p>') : '',
    recvRows.length || recvErr ? sec('門市入庫核對（第二關：入庫單 vs 商品總計，以入庫單為準）', recvErr ? `<div class="notice warning">${esc(recvErr)}</div>` : `<div class="table-scroll">${table(['門市', '入庫日', '入庫#', '對到排單', '揀貨總表寄門市沒有的', '排單還沒收到的'], recvRows, '')}</div><p class="modal-note">入庫單照日期先後，先補最早還沒收齊的排單（入庫日前 2 天到當天；還多的再補入庫日前 3～${RECV_LATE} 天還沒收齊的＝晚到，照原本的排單算），一天的排單可以分好幾張入庫單收。<strong>以入庫單為準</strong>：多收的照入庫單補記成門市入貨，品名先到揀貨總表「總公司訂、取貨門市是門市」的單找（含烙印、入貨日＝排單日），找不到的記成「品項待確認」（入庫單沒有烙印，不當成一般品），請門市在入貨確認選實際品項；排單後 2 天內的入庫單都沒收到的（少收）從門市入貨扣回，記成「入庫少收」；排單後 ${RECV_LATE} 天內晚到的，匯入那天的報表時會刪掉少收、照原本的排單算。</p>`) : '',
    batchTxt.length ? sec('批號', `<p class="modal-note">${esc(batchTxt.join('；'))}。</p>`) : '',
    prodRows.length ? sec('生產核對（調整明細 vs 總表）', `<div class="table-scroll">${table(['日期', '品號數#', '核對（系統的生產＝總表的實際生產；半成品模式＝半成品轉現貨＋生產轉現貨＋現貨增加）'], prodRows, '')}</div>`) : '',
    other.size ? `<p class="modal-note">不匯入庫存：${esc([...other].map(([k, q]) => `${k} ${fmt(q)} 個`).join('、'))}${scope ? '' : '（總公司的增減照總表；總公司的出庫、領取會列在交易明細核對表的「調整單」欄，跟總表一起核對）'}。</p>` : ''
  ].join('');
  const adjDates = [...covDays].sort();
  const willSave = ordAccDirty(accCtx) || back.recs.length > 0 || txNone.length > 0 || xferRecs.length > 0 || !!(P && can('ship')) || planned.length > 0 || adjDates.length > 0 || !!(RM && RM.n) || adjInRecs.length > 0 || adjInDrop.length > 0 || shortRecs.length > 0 || shortDrop.length > 0;
  const ok = await modal({ title: S ? '門市報表：匯入預覽' : '匯入系統報表：預覽', ok: willSave ? '匯入' : '關閉', wide: true, html: html || (dupTxt ? '<p>都帶入過了，這次沒有新的資料。</p>' : '<p>沒有可以匯入的資料。</p>'), collect: () => true });
  if (!ok || !willSave) return;
  act(() => {
    const parts = [], who = myName(), at = nowIso();
    if (P && can('ship')) { txSave(P); parts.push(`總公司 ${P.txs.map(md).join('、')} 開單的批號（分到 ${P.byDay.size} 天排單）`); }
    if (RM && RM.n && can('ship')) { txRematchApply(RM); parts.push(`之前對不到排單表的 ${fmt(RM.q)} 個對到了`); }
    for (const g of planned) { if (!canShop(g.shop)) continue; const x = impRecs(g, g.type); if (x.removes.length) FEStore.removeMany('shop', x.removes); FEStore.saveMany('shop', x.recs); }
    if (back.removes.length) FEStore.removeMany('shop', back.removes);
    if (back.recs.length) { FEStore.saveMany('shop', back.recs); parts.push(`先刷蛋糕、之後才刷配件的 ${fmt(back.n)} 個改成組合品`); }
    try { ordAccSave(accCtx, canShop); } catch (e) { console.warn('ordacc', e); }
    const ns = planned.filter(g => g.type === 'sale'), nt = planned.filter(g => g.type === 'take'), nw = planned.filter(g => g.type === 'waste');
    if (ns.length) parts.push(`門市銷售 ${[...new Set(ns.map(g => shopName(g.shop)))].map(n => `${n} ${fmt(sumQ(ns.filter(g => shopName(g.shop) === n).flatMap(g => g.items)))} 個`).join('、')}`);
    if (nt.length) parts.push(`門市領取 ${fmt(sumQ(nt.flatMap(g => g.items)))} 個`);
    if (nw.length) parts.push(`門市耗損（報廢）${fmt(sumQ(nw.flatMap(g => g.items)))} 個`);
    if (fillDays.length) parts.push(`補帶入 ${fillDays.map(md).join('、')} 的門市入貨`);
    if (xferRecs.length) { FEStore.saveMany('shop', xferRecs); const xo = xferRecs.filter(r => r.type === 'xout'), xi = xferRecs.filter(r => r.type === 'in'); parts.push(`門市之間調撥：調出 ${fmt(sumQ(xo))} 個${xi.length ? `、調入 ${fmt(sumQ(xi))} 個` : ''}`); }
    if (adjInDrop.length) FEStore.removeMany('shop', adjInDrop);
    if (adjInRecs.length) { FEStore.saveMany('shop', adjInRecs); const pd = adjInRecs.filter(r => r.pend); parts.push(`入庫單多收的補記成門市入貨 ${fmt(sumQ(adjInRecs))} 個${pd.length ? `（其中 ${fmt(sumQ(pd))} 個品項待確認，請門市在入貨確認選實際品項）` : ''}`); }
    if (shortDrop.length) FEStore.removeMany('shop', shortDrop);
    if (shortRecs.length) { FEStore.saveMany('shop', shortRecs); parts.push(`入庫少收 ${fmt(sumQ(shortRecs))} 個（從門市入貨扣回）`); }
    if (adjDates.length) {
      // 合併到那天的紀錄：門市上傳只改那間門市的入庫和「門市匯過」；總公司匯入才改生產、出庫（和出庫的批號）
      const hasB = adjFiles.some(f => f.adj.hasBatch);
      FEStore.saveMany('settings', adjDates.map(d => {
        const old = sysMark(d), full = !!old && !old.shops;
        const shops = old ? { ...(old.shops || Object.fromEntries(SHOPS.map(s => [s.id, old.at || at]))) } : {};
        for (const s of SHOPS) if (covShop(s.id)) shops[s.id] = at;
        const rv = { ...((old && old.recv) || {}) }, rb = { ...((old && old.recvB) || {}) };
        for (const s of SHOPS) { const k = s.id + '|' + d; if (recv.has(k)) { rv[s.id] = recv.get(k); if (recvB.has(k)) rb[s.id] = recvB.get(k); else if (!knownOf('recv', s.id, d)) delete rb[s.id]; } }
        const o = { ...(old || {}), id: 'sys-' + d, date: d, at, by: who, recv: rv, recvB: rb, shops };
        if (!scope) { o.prod = prod.get(d) || {}; o.hqOut = hqOut.get(d) || {}; if (hqOutB.has(d)) o.hqOutB = hqOutB.get(d); else if (hasB) delete o.hqOutB; o.hq = at; }
        else { o.prod = o.prod || {}; o.hqOut = o.hqOut || {}; if (full) o.hq = old.at || at; }
        return o;
      }));
      const old = FEStore.list('settings').filter(r => /^(sys|imk)-\d{4}-\d{2}-\d{2}$/.test(r.id) && r.date < addDays(TODAY(), -60)).map(r => r.id);
      if (old.length) FEStore.removeMany('settings', old);
      parts.push(`調整明細 ${adjDates.map(md).join('、')}${scope ? '' : '（生產、入庫核對結果在營運總覽的每日檢查）'}`);
    }
    // 記下這次帶入的列（下次再匯入同一列就略過）
    const imk = new Map();
    for (const [k, s] of seen) {
      if (!s.size) continue; const [type, sid, d] = k.split('|');
      if (type !== 'recv' && (!canShop(sid) || (sStart && d < sStart))) continue;
      const o = imk.get(d) || { ...(FEStore.get('settings', 'imk-' + d) || { id: 'imk-' + d, date: d }) }, kn = knownOf(type, sid, d);
      o[type] = { ...(o[type] || {}), [sid]: [...new Set([...(kn ? [...kn] : []), ...s])].slice(-6000) }; o.at = at; imk.set(d, o);
    }
    // 之前當成入庫單帶入過、這次對到調出的列：從入庫的代號拿掉（下次匯入不會再扣一次）
    for (const f of recvFix) { const o = imk.get(f.d) || { ...(FEStore.get('settings', 'imk-' + f.d) || { id: 'imk-' + f.d, date: f.d }) }, a = o.recv && o.recv[f.sid]; if (Array.isArray(a)) { o.recv = { ...o.recv, [f.sid]: a.filter(h => h !== f.h) }; o.at = at; imk.set(f.d, o); } }
    for (const d of txNone) { const o = imk.get(d) || { ...(FEStore.get('settings', 'imk-' + d) || { id: 'imk-' + d, date: d }) }; o.hqNone = at; o.at = at; imk.set(d, o); }
    if (txNone.length) parts.push(`${txNone.map(md).join('、')} 總公司沒有開單`);
    if (imk.size) FEStore.saveMany('settings', [...imk.values()]);
    const gaps = P ? txGaps() : [];
    toast(`已匯入：${parts.join('；') || '沒有新的資料'}${dupTxt ? `（帶入過的略過：${dupTxt}）` : ''}${gaps.length ? `。注意：${txGapNote(gaps)}` : ''}`, !!gaps.length, gaps.length ? 14000 : 9000);
    if (P && can('ship')) go('allocations');
  });
}
function renderProducts(products) {
  const base = $('productLive').checked ? products.filter(x => x.usable > 0 || x.expired > 0) : products;
  const rows = searchable(base, $('productFilter').value, ['name']);
  // 半成品模式分開列現貨（無效期）與半成品；全現貨模式全部都是現貨，不分欄
  const split = !isStockModeDay(TODAY());
  $('productTable').innerHTML = table(['產品名稱', '單位', '期初入庫#', '累計生產#', '累計扣貨#', split ? '可用庫存#' : '可用庫存（現貨）#', ...(split ? ['現貨#', '半成品#'] : []), '已過期量#', '近效期量#', '最近有效日期', '安全庫存狀態'], rows.map(x => { const st = x.lowStock && x.usable < x.lowStock ? badge(`低於 ${fmt(x.lowStock)}`, 'bad') : x.lowStock ? badge('正常', 'ok') : badge('未設定', 'other'); return `<tr>${td(`<strong>${esc(x.name)}</strong>`)}${td(esc(x.unit))}<td class="num">${fmt(x.opened)}</td><td class="num">${fmt(x.produced)}</td><td class="num">${fmt(x.used)}</td><td class="num">${fmt(x.usable)}</td>${split ? `<td class="num">${fmt(x.stock)}</td><td class="num">${fmt(x.semi)}</td>` : ''}<td class="num">${fmt(x.expired)}</td><td class="num">${fmt(x.warning)}</td>${tdm(x.oldest)}${td(st)}</tr>`; }), '尚無產品，請先建立期初庫存或生產紀錄');
}
function renderSettings() {
  for (const [id, v] of [['semiWarn', data.settings.semiWarn], ['defaultShelf', data.settings.defaultShelf], ['stockDays', data.settings.stockDays], ['stockWarn', data.settings.stockWarn]]) { const el = $(id); if (document.activeElement !== el) el.value = v; }
  { const r = sellRule(); $('sellRuleText').textContent = `蛋糕類 ${r.cake.days} 天、第 ${r.cake.warnFrom} 天起提醒；生巧克力（CL 開頭）${r.choc.days} 天、第 ${r.choc.warnFrom} 天起提醒。只用在門市，出庫日算第 1 天；總公司照半成品、現貨的有效日期。`; }
  const rows = searchable(byProductName(data.products), $('settingFilter').value, ['name']);
  $('productSettingsTable').innerHTML = table(['產品', '單位', '保存天數#', '低庫存警戒量#', ...(can('setting') ? ['操作'] : [])], rows.map(p => `<tr>${td(`<strong>${esc(p.name)}</strong>`)}${td(esc(p.unit))}<td class="num">${fmt(p.shelfDays)} 天</td><td class="num">${p.lowStock ? fmt(p.lowStock) : '—'}</td>${can('setting') ? td(`<button type="button" class="btn small" data-action="edit-product" data-id="${esc(p.id)}">修改設定</button>`) : ''}</tr>`), '新增期初庫存或生產資料後，產品會自動顯示在這裡');
}

/* ---------- 同步狀態、權限、提示列 ---------- */
function renderSync() {
  const st = FEStore.status(), el = $('sync');
  const map = { loading: ['busy', '讀取中…'], syncing: ['busy', '同步中…'], pending: ['busy', '等待上傳'], synced: ['ok', '已同步'], offline: ['warn', '離線'], error: ['bad', '連線失敗'] };
  const [cls, txt] = map[st.state] || ['', st.state];
  el.className = 'sync ' + cls; el.querySelector('span').textContent = txt;
  el.title = (st.detail ? st.detail + '。' : '') + (st.lastSync ? '上次同步 ' + new Date(st.lastSync).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' }) + '。' : '') + '按一下立即同步';
}
let lastBanner = '';
function renderBanner() {
  const st = FEStore.status(), b = [];
  if (st.state === 'error') b.push(`<div class="banner bad">${esc(st.detail || '無法連線到雲端')}<button class="btn small" type="button" data-action="sync">重試</button></div>`);
  else if (st.state === 'offline') b.push(`<div class="banner warn">${esc(st.detail || '目前離線')}。修改會先存在這台裝置，恢復網路後自動上傳。</div>`);
  // 上次入口網站同步用的是舊版書籤：一直提醒，直到用新版書籤同步一次
  // 沒有書籤版本紀錄（用更新前的 App 同步的）：有帶入增減就當成新版書籤
  { const m = portalMeta(), bv = Number(m.bv) || (Number(m.jN) > 0 ? PORTAL_BM_V : 0); if (window.FEAuth && FEAuth.user() && canPortal() && m.at && bv < PORTAL_BM_V) b.push(`<div class="banner bad">上次入口網站同步（${new Date(m.at).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}${m.by ? '，' + esc(m.by) : ''}）用的是<strong>舊版書籤</strong>，總表的「實際生產」（全現貨模式的當天生產）<strong>沒有帶入</strong>，當天生產會少算。請到「入口網站同步」頁把「同步生產與出貨」按鈕重新拖到書籤列（取代舊的），再同步一次。<a class="btn small" href="#portal" data-view="portal">前往入口網站同步</a></div>`); }
  { const y = addDays(TODAY(), -1), rs = sysRepStart();
    if (window.FEAuth && FEAuth.user() && can('ship') && st.loaded && rs && y >= rs && data.movements.some(m => m.type === 'shipment' && m.date === y)) {
      const miss = [data.txbs.some(x => x.tx === y) || txNoneOn(y) ? '' : '交易明細表', markHq(sysMark(y)) ? '' : '調整明細表'].filter(Boolean);
      if (miss.length) b.push(`<div class="banner warn">昨天（${md(y)}）的${miss.join('和')}還沒匯入：每天早上匯入前一天的，總公司批號和門市帳才會完整。<button class="btn small" type="button" data-action="sys-import">匯入系統報表</button></div>`);
    } }
  if (window.FEAuth && FEAuth.user() && !isAdmin() && !PERMS.some(p => can(p.id))) b.push('<div class="banner">你目前只能查看與下載資料。需要登錄生產、出貨或修改設定的話，請找管理員開權限。</div>');
  const html = b.join('');
  if (html !== lastBanner) { $('banner').innerHTML = html; lastBanner = html; }
}
function applyPerms() {
  const cl = document.body.classList;
  cl.toggle('is-admin', isAdmin());
  for (const p of PERMS) cl.toggle('can-' + p.id, can(p.id));
  cl.toggle('can-portal', canPortal());
  cl.toggle('can-storeout', SHOPS.some(x => canStoreOut(x.id)));
  const n = myName(); $('meName').textContent = n; $('meName2').textContent = n;
  if (currentView === 'users' && !isAdmin()) go('dashboard');
  renderBanner();
}

/* ---------- 表單 ---------- */
function autoExpiry(prefix) { const m = $(`${prefix}Mfg`).value, day = Number($(`${prefix}Shelf`).value); if (isDate(m) && Number.isFinite(day) && day >= 0) $(`${prefix}Expiry`).value = addDays(m, day); }
function productDefaults(prefix) { const p = getProduct($(`${prefix}Product`).value); if (p && !p.virtual) { $(`${prefix}Unit`).value = p.unit; $(`${prefix}Shelf`).value = p.shelfDays; } else { $(`${prefix}Shelf`).value = data.settings.defaultShelf; } autoExpiry(prefix); }
function inputPositive(id) { const v = Number($(id).value); if (!Number.isFinite(v) || !(v > 0) || Math.abs(Math.round(v * 1000) - v * 1000) > 1e-7) throw Error('數量必須大於 0，最多 3 位小數'); return v; }
function baseRow(prefix, dateKey) {
  const name = clean($(`${prefix}Product`).value), unit = clean($(`${prefix}Unit`).value), batch = '—', manufactureDate = $(`${prefix}Mfg`).value, expiryDate = $(`${prefix}Expiry`).value, entryDate = $(dateKey).value;
  if (!name || !unit) throw Error('請填寫產品及單位');
  if (!isDate(manufactureDate) || !isDate(expiryDate) || !isDate(entryDate)) throw Error('請填寫有效的日期');
  if (manufactureDate > entryDate) throw Error('製作日期不可晚於入庫日期');
  if (expiryDate < manufactureDate) throw Error('有效日期不可早於製作日期');
  return { name, unit, batch, manufactureDate, expiryDate, entryDate, quantity: inputPositive(`${prefix}Qty`), note: clean($(`${prefix}Note`).value), shelfDays: Number($(`${prefix}Shelf`).value) };
}
function ensureProductSaved(name, unit, shelfDays) {
  if (isExcluded(name)) throw Error(`品名有「${EXCLUDE_WORDS.join('、')}」的產品不用管理，不能登錄`);
  const m = getProduct(name);
  if (m && !m.virtual) { if (m.unit !== unit) throw Error(`「${name}」的單位已設定為「${m.unit}」，請統一使用相同單位`); return m; }
  const p = { id: productId(name), name, unit, shelfDays: Number.isInteger(shelfDays) && shelfDays >= 0 ? shelfDays : data.settings.defaultShelf, lowStock: 0 };
  storeProduct(p); return p;
}
const stampNew = () => ({ by: myName(), at: nowIso() });
const stampEdit = () => ({ editBy: myName(), editAt: nowIso() });
function saveOpening(e) { e.preventDefault(); if (!can('produce')) return; act(() => {
  const r = baseRow('o', 'oEntry'); ensureProductSaved(r.name, r.unit, r.shelfDays);
  const fields = { product: r.name, batch: r.batch, manufactureDate: r.manufactureDate, expiryDate: r.expiryDate, entryDate: r.entryDate, quantity: r.quantity, note: r.note };
  if (editOpening) { const old = data.opening.find(x => x.id === editOpening); if (!old) throw Error('這筆資料已被刪除，無法儲存修改'); storeRecord({ ...old, ...fields, ...stampEdit() }); }
  else storeRecord({ id: uid(), type: 'opening', seq: nextSeq(), ...fields, ...stampNew() });
  resetOpening(); toast('期初庫存已儲存，其他工作表已同步更新');
}); }
function resetOpening() { $('openingForm').reset(); $('oMfg').value = TODAY(); $('oEntry').value = TODAY(); $('oUnit').value = '個'; $('oShelf').value = data.settings.defaultShelf; autoExpiry('o'); editOpening = null; $('openingFormTitle').textContent = '新增期初庫存'; $('oSubmit').textContent = '＋ 儲存期初庫存'; $('oCancel').classList.add('hide'); }
const resetForms = () => { resetOpening(); resetAdjust(); SHOPS.forEach(x => resetShopForm(x.id)); };
const smooth = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
function populateEdit(type, id) {
  if (type === 'opening') { const x = data.opening.find(x => x.id === id); if (!x) return; editOpening = id; for (const [f, v] of Object.entries({ oProduct: x.product, oUnit: getUnit(x.product), oQty: x.quantity, oMfg: x.manufactureDate, oEntry: x.entryDate, oExpiry: x.expiryDate, oNote: x.note || '' })) $(f).value = v; $('oShelf').value = getProduct(x.product)?.shelfDays ?? data.settings.defaultShelf; $('openingFormTitle').textContent = '修改期初庫存'; $('oSubmit').textContent = '儲存修改'; $('oCancel').classList.remove('hide'); go('opening'); setTimeout(() => $('openingForm').scrollIntoView({ block: 'center', behavior: smooth() }), 30); return; }
}

/* ---------- 對話框 ---------- */
function modal({ title, html, ok = '確定', danger = false, collect = null, wide = false, noCancel = false }) {
  return new Promise(resolve => {
    const m = $('modal'), form = $('modalForm'), body = $('modalBody'), okBtn = $('modalOk'), cancel = $('modalCancel');
    $('modalTitle').textContent = title; body.innerHTML = html; okBtn.textContent = ok; okBtn.className = 'btn ' + (danger ? 'danger-solid' : 'primary');
    form.classList.toggle('wide', !!wide); cancel.hidden = !!noCancel;
    const prev = document.activeElement; m.hidden = false;
    const close = v => { m.hidden = true; form.onsubmit = null; cancel.onclick = null; m.onclick = null; m.onkeydown = null; try { prev && prev.focus && prev.focus(); } catch (e) {} resolve(v); };
    form.onsubmit = e => { e.preventDefault(); if (!collect) return close(true); try { close(collect(body)); } catch (err) { const er = body.querySelector('.modal-error'); if (er) { er.textContent = err.message; er.hidden = false; } } };
    cancel.onclick = () => close(false);
    m.onclick = e => { if (e.target === m) close(false); };
    m.onkeydown = e => { if (e.key === 'Escape') close(false); };
    setTimeout(() => (body.querySelector('input:not([readonly])') || okBtn).focus(), 0);
  });
}
function describeRec(r) { const u = getUnit(r.product); if (r.type === 'shipment') return `${r.date}｜出貨 ${r.product} ${fmt(r.quantity)} ${u}${r.orderNo ? '｜' + r.orderNo : ''}`; return `${r.type === 'opening' ? r.entryDate : r.date}｜${r.type === 'opening' ? '期初庫存' : '生產'} ${r.product}｜批號 ${r.batch}｜${fmt(r.quantity)} ${u}`; }
async function editProduct(id) {
  const p = data.products.find(x => x.id === id); if (!p || !can('setting')) return;
  const res = await modal({ title: `修改「${p.name}」設定`, ok: '儲存設定',
    html: `<div class="field"><label for="mUnit">單位</label><input id="mUnit" maxlength="12" value="${esc(p.unit)}"></div><div class="field"><label for="mShelf">預設保存天數</label><input id="mShelf" type="number" inputmode="numeric" min="0" max="36500" step="1" value="${esc(p.shelfDays)}"></div><div class="field"><label for="mLow">低庫存警戒量</label><input id="mLow" type="number" inputmode="decimal" min="0" step="0.001" value="${esc(p.lowStock)}"><span class="hint">填 0 代表不提醒</span></div><p class="modal-note" style="margin-top:12px">調整保存天數只影響之後新增的資料，已登錄的有效日期不會更動。</p><p class="modal-error" hidden></p>`,
    collect: b => { const unit = clean(b.querySelector('#mUnit').value), days = Number(b.querySelector('#mShelf').value), low = Number(b.querySelector('#mLow').value); if (!unit) throw Error('請填寫單位'); if (!Number.isInteger(days) || days < 0 || days > 36500) throw Error('保存天數需為 0 到 36500 的整數'); if (!Number.isFinite(low) || low < 0) throw Error('警戒量不可小於 0'); return { unit, shelfDays: days, lowStock: low }; } });
  if (!res) return;
  act(() => { storeProduct({ id: p.id, name: p.name, ...res }); toast('產品設定已更新；已登錄的有效日期不會更動'); });
}
function demoState() {
  const d = TODAY(), earlier = addDays(d, -7); let s = 1; const st = blankState(); const by = myName(), at = nowIso();
  st.products = [{ id: productId('產品A（範例）'), name: '產品A（範例）', unit: '個', shelfDays: 14, lowStock: 80 }, { id: productId('產品B（範例）'), name: '產品B（範例）', unit: '盒', shelfDays: 30, lowStock: 20 }];
  st.opening = [{ id: uid(), type: 'opening', seq: s++, product: '產品A（範例）', batch: 'A001', manufactureDate: addDays(d, -10), entryDate: earlier, expiryDate: addDays(d, 4), quantity: 100, note: '範例：同批第一製作日', by, at }, { id: uid(), type: 'opening', seq: s++, product: '產品A（範例）', batch: 'A001', manufactureDate: addDays(d, -8), entryDate: earlier, expiryDate: addDays(d, 6), quantity: 200, note: '範例：同批第二製作日', by, at }, { id: uid(), type: 'opening', seq: s++, product: '產品B（範例）', batch: 'B001', manufactureDate: addDays(d, -5), entryDate: earlier, expiryDate: addDays(d, 25), quantity: 50, note: '範例', by, at }];
  st.movements = [{ id: uid(), type: 'production', seq: s++, date: addDays(d, -1), product: '產品A（範例）', batch: 'A001', manufactureDate: addDays(d, -1), expiryDate: addDays(d, 13), quantity: 150, note: '範例', by, at }, { id: uid(), type: 'shipment', seq: s++, date: d, product: '產品A（範例）', quantity: 250, orderNo: 'SO-001', note: '範例：自動先扣 100，再扣 150', by, at }];
  return st;
}
async function seedDemo() {
  if (!isAdmin()) return;
  if (data.opening.length || data.movements.length || data.products.length) { if (!await modal({ title: '載入示範資料？', html: '<p>示範資料會取代雲端上所有人共用的資料，目前的紀錄將被刪除。</p><p class="modal-note">建議先下載 JSON 備份。</p>', ok: '取代並載入', danger: true })) return; }
  act(() => { replaceAll(demoState()); resetForms(); go('dashboard'); toast('已載入示範資料：產品A 同批不同製作日期，出貨 250 個'); });
}
async function resetAll() {
  if (!isAdmin()) return;
  const ok = await modal({ title: '清除所有資料？', ok: '清除全部資料', danger: true,
    html: '<p>將刪除雲端上所有人共用的資料，包含期初庫存、生產、出貨與產品設定。雲端每日備份仍會保留 30 天。</p><div class="field"><label for="mConfirm">請輸入「清除全部」確認</label><input id="mConfirm" autocomplete="off"></div><p class="modal-error" hidden></p>',
    collect: b => { if (clean(b.querySelector('#mConfirm').value) !== '清除全部') throw Error('請輸入「清除全部」四個字'); return true; } });
  if (!ok) return;
  act(() => { replaceAll(blankState()); resetForms(); go('dashboard'); toast('資料已全部清除'); });
}

/* ---------- 下載（JSON / CSV / Excel） ---------- */
function downloadFile(filename, content, mime, okMsg) {
  try { const blob = content instanceof Blob ? content : new Blob([content], { type: mime || 'application/octet-stream' }); const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1500); toast(okMsg || '檔案已下載'); }
  catch (e) { toast('無法下載檔案：' + e.message, true); }
}
function csvEscape(v) { const raw = String(v ?? ''); const safe = /^[\s]*[=+@-]/.test(raw) && !/^-?\d+(\.\d+)?$/.test(raw) ? `'${raw}` : raw; return `"${safe.replace(/"/g, '""')}"`; }
function csvData(kind) {
  const led = calculateLedger(), cur = calculateLedger(TODAY()), groups = groupLots(cur), products = productSummary(cur);
  if (kind === 'opening') return ['期初庫存', ['入帳日期', '產品', '單位', '批號', '製作日期', '有效日期', '原始庫存', '備註', '登錄人'], [...data.opening].sort((a, b) => cmp(b.entryDate, a.entryDate) || productOrder(a.product, b.product)).map(x => [x.entryDate, x.product, getUnit(x.product), x.batch, x.manufactureDate, expShow(x.expiryDate), x.quantity, x.note || '', x.by || ''])];
  if (kind === 'production') return ['每日生產', ['生產入庫日期', '產品', '單位', '批號', '製作日期', '有效日期', '生產量', '備註', '登錄人'], data.movements.filter(x => x.type === 'production').sort((a, b) => cmp(b.date, a.date) || productOrder(a.product, b.product)).map(x => [x.date, x.product, getUnit(x.product), x.batch, x.manufactureDate, expShow(x.expiryDate), x.quantity, x.note || '', x.by || ''])];
  if (kind === 'shipment') return ['每日出貨', ['出貨日期', '產品', '單位', '出貨單號', '需求量', '實際出貨', '出貨缺口', '備註', '登錄人'], data.movements.filter(x => x.type === 'shipment').sort((a, b) => cmp(b.date, a.date) || productOrder(a.product, b.product)).map(x => { const s = led.shipments.get(x.id); return [x.date, x.product, getUnit(x.product), x.orderNo || '', x.quantity, s?.shipped || 0, s?.shortage || 0, x.note || '', x.by || '']; })];
  if (kind === 'batches') return ['批次庫存', ['產品', '單位', '類別', '批號', '製作日期', '有效日期', '原半成品製作日期', '期初庫存', '新增生產', '半成品轉入', '半成品增加', '已出貨', '轉成現貨', '半成品減少', '剩餘量', '狀態'], groups.map(x => [x.product, x.unit, poolLabel(x.pool), x.batch, x.manufactureDate, expShow(x.expiryDate), [...(x.fromMfgs || [])].sort().join('、'), x.opening, x.production, x.convert, x.adjust, x.shipped, x.converted, x.adjusted, x.remaining, expiryStatus(x.expiryDate, x.remaining).label])];
  if (kind === 'allocation') return ['出貨扣批明細', ['出貨日期', '出貨單號', '產品', '單位', '批號', '製作日期', '有效日期', '扣貨量', '類別'], allocationRows(led).map(x => [x.date, x.orderNo, x.product, x.unit, x.batch, x.manufactureDate, expShow(x.expiryDate), x.quantity, x.kind === 'shortage' ? '缺口' : '已分配'])];
  if (kind === 'adjust') return ['半成品現貨增減', ['日期', '產品', '單位', '類別', '增加／減少', '數量', '製作日期', '有效日期', '指定扣除的批', '實際扣除／來源', '缺口', '原因／備註', '登錄人'], data.movements.filter(r => r.type === 'adjust').sort((a, b) => cmp(b.date, a.date) || productOrder(a.product, b.product)).map(r => { const o = led.adjusts.get(r.id); return [r.date, r.product, getUnit(r.product), poolName(r.pool), r.dir === 'add' ? '增加' : '減少', r.quantity, r.manufactureDate || '', r.expiryDate || '', r.fromMfg ? `製 ${r.fromMfg}／效期 ${r.fromExp}` : '', o ? adjPartsText(o.parts) : '', o ? o.shortage : '', r.note, r.by]; })];
  if (kind === 'shop') { const outs = new Map(); for (const x of SHOPS) for (const [k, v] of shopLedger(x.id).outs) outs.set(k, v); return ['門市紀錄', ['門市', '日期', '類別', '產品', '單位', '批號', '數量', '可販售到', '扣除的批號', '缺口', '備註', '登錄人'], [...data.shops].sort((a, b) => SHOPS.findIndex(x => x.id === a.shop) - SHOPS.findIndex(x => x.id === b.shop) || cmp(b.date, a.date) || productOrder(a.product, b.product)).map(r => { const o = outs.get(r.id); return [shopName(r.shop), r.date, shopTypeLabel(r), r.product, getUnit(r.product), r.type === 'in' ? shopInText(r) : r.batch, r.quantity, r.type === 'in' ? shopExp(r) : '', o ? shopPartsText(o.parts) : '', o ? o.short : '', r.note, r.by]; })]; }
  return ['產品庫存總表', ['產品', '單位', '期初庫存', '累計生產', '累計扣貨', '可用庫存', '現貨', '半成品', '過期量', '近效期量', '最近有效日期', '低庫存警戒量'], products.map(x => [x.name, x.unit, x.opened, x.produced, x.used, x.usable, x.stock, x.semi, x.expired, x.warning, x.oldest, x.lowStock])];
}
function exportCsv(kind) { const [name, headers, records] = csvData(kind); const content = '﻿' + [headers, ...records].map(r => r.map(csvEscape).join(',')).join('\r\n'); downloadFile(`${name}_${TODAY()}.csv`, content, 'text/csv;charset=utf-8', `${name} CSV 已下載`); }
function exportBackup() { downloadFile(`生產出貨庫存_FEFO備份_${TODAY()}.json`, JSON.stringify({ ...exportState(), exportedAt: nowIso(), exportedBy: myName() }, null, 2), 'application/json;charset=utf-8', '完整 JSON 備份已下載'); }
let xlsxPromise = null;
function loadXLSX() { if (window.XLSX) return Promise.resolve(window.XLSX); if (!xlsxPromise) xlsxPromise = new Promise((res, rej) => { const s = document.createElement('script'); s.src = 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js'; s.onload = () => window.XLSX ? res(window.XLSX) : rej(Error('Excel 元件載入失敗')); s.onerror = () => { xlsxPromise = null; s.remove(); rej(Error('Excel 元件載入失敗（需要網路），請改用各表的「匯出 CSV」')); }; document.head.appendChild(s); }); return xlsxPromise; }
async function exportXlsx() {
  toast('正在產生 Excel 檔…');
  try { const XLSX = await loadXLSX(); const wb = XLSX.utils.book_new(); for (const kind of ['products', 'batches', 'opening', 'production', 'shipment', 'adjust', 'allocation', 'shop']) { const [name, headers, records] = csvData(kind); const ws = XLSX.utils.aoa_to_sheet([headers, ...records]); ws['!cols'] = headers.map(h => ({ wch: Math.max(10, h.length * 2 + 2) })); XLSX.utils.book_append_sheet(wb, ws, name); }
    const buf = XLSX.write(wb, { bookType: 'xlsx', type: 'array' }); downloadFile(`生產出貨庫存_完整明細_${TODAY()}.xlsx`, new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), null, 'Excel 明細已下載（六張工作表）'); }
  catch (err) { toast(err.message || 'Excel 產生失敗', true); }
}

/* ---------- 半成品／現貨增減（總公司） ----------
   手動登錄或入口網站帶入（總表「半成品增減」「半成品轉試吃」「現貨增減」）。
   增加：半成品＝當天一開始加入一批（製作日期、有效日期）；現貨＝轉現貨之後、出貨前加入（批號用當天）。
   減少：手動的＝當天結束時扣（出貨、轉現貨之後）；入口網站的半成品減少＝跟轉現貨同時（出貨前）。可指定哪一批，沒指定就從效期最早的扣（已過期的也能扣）；不夠扣的列為缺口。
   換盒：同一天、同一個品號開頭（CK-01 → CK-01|YB-86）入口網站的半成品減少，會變成現貨增加的來源；跟轉現貨一樣，換盒當天算第一天。 */
const poolName = pool => pool === 'stock' ? '現貨' : '半成品';
// 某個產品在某天結束時還有的批（給「減少」選）
function lotsLeftOf(product, date, pool) {
  const L = calculateLedger(isDate(date) ? date : '9999-12-31'), m = new Map();
  for (const l of L.lots) if (l.product === product && l.pool === pool && l.remaining > 1e-7) { const k = l.manufactureDate + '|' + l.expiryDate, x = m.get(k) || { mfg: l.manufactureDate, exp: l.expiryDate, left: 0, batches: new Set() }; x.left = clampQty(x.left + l.remaining); if (l.batch && l.batch !== '—') x.batches.add(l.batch); m.set(k, x); }
  return [...m.values()].sort((a, b) => cmp(a.exp, b.exp) || cmp(a.mfg, b.mfg));
}
const adjPartsText = parts => parts.map(p => `${p.from ? `由 ${productCodeOf(p.from)} 換盒（原製 ${md(p.fromMfg)}）・` : ''}${p.expiryDate === NO_EXPIRY ? '期初現貨' : `製 ${md(p.manufactureDate)}（效期 ${md(p.expiryDate)}）`}×${fmt(p.quantity)}`).join('、');
function adjFormSync(fillExpiry) {
  const dir = $('adDir').value, pool = $('adPool').value, date = $('adDate').value, p = getProduct($('adProduct').value), box = $('adPreview');
  $('adMfgWrap').hidden = $('adExpWrap').hidden = dir !== 'add'; $('adFromWrap').hidden = dir !== 'sub';
  if (dir === 'add') {
    if (!$('adMfg').value && isDate(date)) $('adMfg').value = date;
    if (fillExpiry && p && isDate($('adMfg').value)) $('adExp').value = $('adPool').value === 'stock' ? stockExpOn($('adMfg').value, p.shelfDays, isDate(date) ? date : $('adMfg').value) : addDays($('adMfg').value, p.shelfDays);
  }
  if (dir === 'sub') {
    const cur = $('adFrom').value, lots = p && isDate(date) ? lotsLeftOf(p.name, date, pool) : [];
    $('adFrom').innerHTML = '<option value="">自動：從效期最早的扣</option>' + lots.map(l => `<option value="${esc(l.mfg + '|' + l.exp)}">${l.exp === NO_EXPIRY ? '期初現貨' : `${l.batches.size ? esc([...l.batches].join('、')) + '・' : ''}製 ${esc(l.mfg)}・效期 ${esc(l.exp)}`}・剩 ${esc(fmt(l.left))}${l.exp < date ? '（已過期）' : ''}</option>`).join('');
    if ([...$('adFrom').options].some(o => o.value === cur)) $('adFrom').value = cur;
  }
  const q = Number($('adQty').value);
  if (!p || !isDate(date) || !(q > 0)) { box.hidden = true; return; }
  if (dir === 'add') { box.hidden = false; box.className = 'notice'; box.textContent = `${date} 增加「${p.name}」${poolName(pool)} ${fmt(q)} ${getUnit(p.name)}：製作 ${$('adMfg').value || '—'}、有效日期 ${$('adExp').value || '—'}${pool === 'stock' ? `、批號 ${makeBatch(p.name, date) || '—'}` : ''}`; return; }
  const [fm, fe] = ($('adFrom').value || '|').split('|');
  const rec = { id: '__preview__', type: 'adjust', dir: 'sub', ...(pool === 'stock' ? { pool: 'stock' } : {}), date, product: p.name, quantity: q, fromMfg: fm, fromExp: fe, seq: Date.now() };
  const o = calculateLedger('9999-12-31', { ...data, movements: [...data.movements, rec] }).adjusts.get('__preview__');
  box.hidden = false; box.className = `notice${o.shortage ? ' warning' : ''}`;
  box.textContent = `預估會扣（當天出貨、轉現貨之後）：${adjPartsText(o.parts) || `沒有可扣的${poolName(pool)}`}${o.shortage ? `；缺 ${fmt(o.shortage)} ${getUnit(p.name)}` : ''}`;
}
function resetAdjust(keep = false) {
  if (!keep) { $('adDate').value = TODAY(); $('adDir').value = 'add'; $('adPool').value = 'semi'; $('adProduct').value = ''; }
  for (const id of ['adQty', 'adMfg', 'adExp', 'adNote']) $(id).value = '';
  adjFormSync(true);
}
function saveAdjust(e) { e.preventDefault(); if (!can('produce')) return; act(() => {
  const date = $('adDate').value, dir = $('adDir').value, pool = $('adPool').value, product = clean($('adProduct').value), quantity = inputPositive('adQty'), note = clean($('adNote').value);
  if (!isDate(date) || !product) throw Error('請輸入日期與產品');
  if (!getProduct(product)) throw Error('此產品尚未建檔，請從清單選擇（可輸入品號或品名搜尋）');
  const rec = { id: uid(), type: 'adjust', dir, ...(pool === 'stock' ? { pool: 'stock' } : {}), seq: nextSeq(), date, product, quantity, note, ...stampNew() };
  if (dir === 'add') {
    const mfg = $('adMfg').value, exp = $('adExp').value;
    if (!isDate(mfg) || !isDate(exp)) throw Error('增加要填製作日期與有效日期');
    if (exp < mfg) throw Error('有效日期不能早於製作日期');
    if (mfg > date) throw Error('製作日期不能晚於增減日期');
    Object.assign(rec, { batch: '—', manufactureDate: mfg, expiryDate: exp });
  } else { const [fm, fe] = ($('adFrom').value || '|').split('|'); rec.fromMfg = isDate(fm) ? fm : ''; rec.fromExp = isDate(fe) ? fe : ''; }
  const o = dir === 'sub' ? calculateLedger('9999-12-31', { ...data, movements: [...data.movements, rec] }).adjusts.get(rec.id) : null;
  storeRecord(rec); resetAdjust(true);
  toast(o && o.shortage ? `已登錄減少：扣 ${fmt(o.done)}，缺 ${fmt(o.shortage)}（${poolName(pool)}不夠）` : `已登錄${poolName(pool)}${dir === 'add' ? '增加' : '減少'} ${fmt(quantity)} ${getUnit(product)}，庫存已重算`, !!(o && o.shortage), o && o.shortage ? 7000 : 4200);
}); }
const adjChip = (r, o) => {
  const u = esc(getUnit(r.product)), short = o && o.shortage > 0, add = r.dir === 'add', pn = poolName(r.pool);
  const tip = `${r.date}｜${pn}${add ? '增加' : '減少'} ${fmt(r.quantity)}${o && o.parts.length ? `｜${add ? '' : '扣 '}${adjPartsText(o.parts)}` : add ? `｜製作 ${r.manufactureDate}｜效期 ${r.expiryDate}` : ''}${short ? '｜缺 ' + fmt(o.shortage) : ''}${r.note ? '｜' + r.note : ''}${r.by ? '｜' + r.by : ''}`;
  return `<span class="pill ${add ? (r.pool === 'stock' ? 'future' : 'ok') : short ? 'bad' : 'expired'} exp-chip" title="${esc(tip)}"><span class="mono">${esc(md(r.date))}</span> ${pn}${add ? '＋' : '－'}${esc(fmt(r.quantity))} ${u}${short ? `（缺 ${esc(fmt(o.shortage))}）` : ''}${r.note ? ` ${esc(r.note.replace(/^入口網站：/, ''))}` : ''}</span>`;
};
function renderAdjust(ledger) {
  const recs = data.movements.filter(r => r.type === 'adjust');
  const groups = groupByProduct(recs, $('adjustFilter').value, ['date', 'note', 'by', 'manufactureDate']);
  const sumOf = (list, pool, d) => sumQ(list.filter(r => (r.pool === 'stock' ? 'stock' : 'semi') === pool && r.dir === d));
  const nz = v => `<td class="num">${v ? fmt(v) : '—'}</td>`;
  $('adjustCount').textContent = `共 ${groups.length} 項產品、${recs.length} 筆增減（含入口網站帶入的）；每個品號一列，日期新的在前（綠＝半成品增加、藍＝現貨增加、紅＝減少），點「明細」看每一筆`;
  $('adjustTable').innerHTML = table(['產品', '增減紀錄（日期新到舊）', '半成品＋#', '半成品－#', '現貨＋#', '現貨－#', '缺口#', '明細'], groups.map(g => {
    const short = sumQ(g.recs, r => (ledger.adjusts.get(r.id) || {}).shortage || 0), more = g.recs.length > CHIP_MAX ? `<button type="button" class="pill other exp-chip linkchip" data-action="adjust-detail" data-id="${esc(g.product)}">還有 ${g.recs.length - CHIP_MAX} 筆…</button>` : '';
    return `<tr>${td(`<strong>${esc(g.product)}</strong>`)}<td class="exp-cell"><div class="exp-chips">${g.recs.slice(0, CHIP_MAX).map(r => adjChip(r, ledger.adjusts.get(r.id))).join('')}${more}</div></td>${nz(sumOf(g.recs, 'semi', 'add'))}${nz(sumOf(g.recs, 'semi', 'sub'))}${nz(sumOf(g.recs, 'stock', 'add'))}${nz(sumOf(g.recs, 'stock', 'sub'))}<td class="num">${short ? badge(fmt(short), 'bad') : '—'}</td>${td(`<button type="button" class="btn small" data-action="adjust-detail" data-id="${esc(g.product)}">明細</button>`)}</tr>`;
  }), '還沒有半成品／現貨增減紀錄');
}
async function openAdjustDetail(product) {
  const L = calculateLedger(), u = esc(getUnit(product)), canEdit = can('produce');
  const rows = data.movements.filter(r => r.type === 'adjust' && r.product === product).sort((a, b) => cmp(b.date, a.date) || b.seq - a.seq);
  const html = table(['日期', '類別', '增減', '數量#', '製作／有效日期或實際扣除', '缺口#', '原因／備註', '登錄人', ...(canEdit ? ['管理'] : [])], rows.map(r => {
    const o = L.adjusts.get(r.id), add = r.dir === 'add';
    const what = o && o.parts.length ? `${!add && r.fromMfg ? `指定 製 ${r.fromMfg}・效期 ${r.fromExp}｜` : ''}${adjPartsText(o.parts)}` : add ? `製作 ${r.manufactureDate}・效期 ${r.expiryDate}` : '—';
    const manage = r.id.startsWith('pt-') ? '<span class="pill other" title="入口網站同步的數字，要修改請在入口網站改後再同步">入口網站</span>' : `<button type="button" class="btn small danger" data-action="adjust-delete" data-id="${esc(r.id)}">刪除</button>`;
    return `<tr>${tdm(r.date)}${td(esc(poolName(r.pool)))}${td(badge(add ? '增加' : '減少', add ? 'ok' : 'expired'))}<td class="num">${fmt(r.quantity)} ${u}</td>${td(esc(what))}<td class="num">${o && o.shortage ? fmt(o.shortage) : '—'}</td>${td(esc(r.note || '—'))}${tdWho(r)}${canEdit ? td(manage) : ''}</tr>`;
  }));
  await modal({ title: `「${product}」的半成品／現貨增減（${rows.length} 筆）`, html: `<div class="table-scroll">${html}</div>`, ok: '關閉', wide: true, noCancel: true });
}
async function deleteAdjust(id) {
  closeModal();
  if (!can('produce') || String(id).startsWith('pt-')) return;
  const r = data.movements.find(x => x.id === id && x.type === 'adjust'); if (!r) return;
  if (!await modal({ title: '刪除這筆增減？', html: `<p>${esc(`${r.date}｜${poolName(r.pool)}${r.dir === 'add' ? '增加' : '減少'} ${r.product} ${fmt(r.quantity)} ${getUnit(r.product)}${r.note ? '｜' + r.note : ''}`)}</p><p class="modal-note">刪除後，庫存、轉現貨與出貨扣批會重新計算。</p>`, ok: '刪除', danger: true })) return;
  act(() => { FEStore.remove('moves', r.id); toast('已刪除，庫存已重算'); });
}

/* ---------- 庫存盤點（總公司） ----------
   盤點單（type 'session'）：日期＋時間點（end＝當天結束、start＝當天開始前）＋狀態（open 盤點中／done 已完成）。
   每列實盤（type 'count'）：一列一筆（好幾個人一起盤時各存各的，不會互相蓋掉），key＝現貨「S|產品|批號|有效日期」、半成品「M|產品|製作日期|有效日期」。
   帳上數量：照批次庫存（盤點日當天結束；當天開始前＝前一天結束）即時算，所以批次校正後帳上會跟著變。
   差異處理：同一個品項、同一類（現貨或半成品）每列都盤了、總數一樣、只是批號／效期分布不同 →「批次校正」產生增減紀錄（舊批減、新批加，phase 'close'＝當天最後）；
   總數不一樣 → 列在「總數差異」請到總表修正（下次同步會以手動數字或隔夜差異帶進來），App 不另外調，避免扣兩次。 */
function sanitizeAudit(r) {
  if (!r || typeof r !== 'object' || !r.id || !isDate(r.date)) return null;
  const base = { id: String(r.id), date: r.date, by: clean(r.by), at: r.at || '', ...(r.editBy ? { editBy: clean(r.editBy), editAt: r.editAt || '' } : {}), ...(SHOPS.some(x => x.id === r.shop) ? { shop: r.shop } : {}) };
  if (r.type === 'session') return { ...base, type: 'session', seq: Number(r.seq) || 0, phase: r.phase === 'start' ? 'start' : 'end', status: r.status === 'done' ? 'done' : 'open', note: clean(r.note), appliedAt: r.appliedAt || '', appliedBy: clean(r.appliedBy), ...(r.reset ? { reset: true } : {}), ...(r.opening ? { opening: true } : {}) };
  if (r.type === 'count') {
    const q = Number(r.qty), product = clean(r.product), key = String(r.key || '');
    if (!r.session || !product || !key || !(q >= 0) || q >= 1e7) return null;
    return { ...base, type: 'count', session: String(r.session), key, product, pool: r.pool === 'stock' ? 'stock' : 'semi', batch: clean(r.batch), mfg: isDate(r.mfg) ? r.mfg : '', exp: isDate(r.exp) ? r.exp : '', qty: clampQty(q), added: !!r.added, ...(isDate(r.sellFrom) ? { sellFrom: r.sellFrom } : {}) };
  }
  return null;
}
const auditKey = (product, pool, batch, mfg, exp) => pool === 'stock' ? `S|${product}|${batch}|${exp}` : `M|${product}|${mfg}|${exp}`;
let auditSel = '', auditMode = 'all', auditDirty = false;
const auditSessions = () => data.audits.filter(r => r.type === 'session' && !r.shop).sort((a, b) => cmp(b.date, a.date) || b.seq - a.seq);
const auditSession = () => auditSessions().find(r => r.id === auditSel) || auditSessions()[0] || null;
// 帳上：盤點時間點的批次庫存（現貨依批號＋有效日期、半成品依製作日期＋有效日期），已過期的也列
function auditBook(sess) {
  const asOf = sess.phase === 'start' ? addDays(sess.date, -1) : sess.date, L = calculateLedger(asOf), m = new Map();
  for (const l of L.lots) {
    if (!(l.remaining > 1e-7)) continue;
    const stock = l.pool === 'stock' || (l.batch && l.batch !== '—'), opening = l.expiryDate === NO_EXPIRY, batch = stock ? (opening ? '期初現貨' : l.batch) : '';
    const key = auditKey(l.product, stock ? 'stock' : 'semi', batch, l.manufactureDate, l.expiryDate);
    const x = m.get(key) || { key, product: l.product, pool: stock ? 'stock' : 'semi', batch, mfg: l.manufactureDate, exp: l.expiryDate, book: 0 };
    x.book = clampQty(x.book + l.remaining); m.set(key, x);
  }
  return m;
}
// 盤點表：帳上的每一列＋實盤新增的列；每個品項分現貨、半成品兩組，各自算狀態
function auditSheet(sess) {
  const book = auditBook(sess), counts = new Map(data.audits.filter(r => r.type === 'count' && r.session === sess.id).map(r => [r.key, r]));
  const lines = new Map([...book.values()].map(x => [x.key, { ...x, count: null, rec: null }]));
  for (const [k, c] of counts) { const x = lines.get(k) || { key: k, product: c.product, pool: c.pool, batch: c.batch, mfg: c.mfg, exp: c.exp, book: 0, added: true }; x.count = c.qty; x.rec = c; lines.set(k, x); }
  const byP = new Map();
  for (const x of lines.values()) { if (!byP.has(x.product)) byP.set(x.product, { product: x.product, stock: [], semi: [] }); byP.get(x.product)[x.pool].push(x); }
  const groupStat = list => {
    if (!list.length) return null;
    const counted = list.filter(x => x.count !== null), book = sumQ(list, x => x.book), cnt = sumQ(counted, x => x.count);
    const st = !counted.length ? 'todo' : counted.length < list.length ? 'partial' : list.every(x => Math.abs(x.count - x.book) < 1e-7) ? 'ok' : Math.abs(cnt - book) < 1e-7 ? 'dist' : 'total';
    return { st, book, cnt, counted: counted.length, n: list.length };
  };
  const prods = [...byP.values()].map(p => {
    const sort = (a, b) => (a.exp === NO_EXPIRY ? 0 : 1) - (b.exp === NO_EXPIRY ? 0 : 1) || cmp(a.exp, b.exp) || cmp(a.batch || a.mfg, b.batch || b.mfg);
    p.stock.sort(sort); p.semi.sort(sort);
    return { ...p, gs: groupStat(p.stock), gm: groupStat(p.semi) };
  }).sort((a, b) => productOrder(a.product, b.product));
  return { prods, counts };
}
const AUDIT_ST = { todo: ['未盤', 'other'], partial: ['盤點中', 'due'], ok: ['一致', 'ok'], dist: ['分布不同（總數一樣）', 'due'], total: ['總數不同', 'bad'] };
function renderAudit() {
  if (!$('auditList')) return;
  const ss = auditSessions(), sess = auditSession(), editP = can('produce');
  $('auditListInfo').textContent = ss.length ? `共 ${ss.length} 張盤點單，點一下打開` : '還沒有盤點單，按右邊「新增盤點單」開始；也可以先下載空白盤點表（Excel）去盤，盤完新增盤點單再「匯入實盤」';
  $('auditList').innerHTML = table(['盤點日期', '時間點', '狀態', '建立人', ''], ss.map(r => `<tr${sess && r.id === sess.id ? ' class="row-on"' : ''}>${tdm(r.date)}${td(r.phase === 'start' ? '當天開始前' : '當天結束')}${td(r.status === 'done' ? badge('已完成', 'ok') : badge('盤點中', 'due'))}${td(esc(r.by || '—'))}${td(`<button type="button" class="btn small" data-action="audit-open" data-id="${esc(r.id)}">${sess && r.id === sess.id ? '目前這張' : '打開'}</button>`)}</tr>`), '還沒有盤點單');
  renderPosFixInfo();
  const panel = $('auditSheetPanel'); panel.hidden = !sess; if (!sess) return;
  // 正在輸入實盤時先不重畫表格，離開輸入框再更新
  if ($('auditTable').contains(document.activeElement) && document.activeElement.matches('[data-aud]')) { auditDirty = true; return; }
  auditDirty = false;
  const { prods } = auditSheet(sess), edit = editP && sess.status !== 'done' && !sess.opening;
  document.querySelectorAll('#auditSeg [data-amode]').forEach(b => b.classList.toggle('on', b.dataset.amode === auditMode));
  const all = prods.flatMap(p => [p.gs, p.gm].filter(Boolean)), cnt = st => all.filter(g => g.st === st).length;
  const dist = prods.flatMap(p => [['stock', p.gs, p.stock], ['semi', p.gm, p.semi]].filter(([, g]) => g && g.st === 'dist').map(([pool, g, list]) => ({ product: p.product, pool, list })));
  const totals = prods.flatMap(p => [['現貨', p.gs], ['半成品', p.gm]].filter(([, g]) => g && g.st === 'total').map(([k, g]) => ({ product: p.product, kind: k, book: g.book, cnt: g.cnt })));
  const corr = data.movements.filter(r => String(r.id).startsWith(`aud-${sess.id}-`));
  $('auditTitle').textContent = `盤點表：${sess.date}（${sess.phase === 'start' ? '當天開始前' : '當天結束'}）`;
  $('auditInfo').textContent = `${sess.status === 'done' ? '已完成' : '盤點中'}｜帳上＝${sess.phase === 'start' ? `${addDays(sess.date, -1)} 結束` : `${sess.date} 結束`}的批次庫存｜一致 ${cnt('ok')} 組、分布不同 ${cnt('dist')} 組、總數不同 ${cnt('total')} 組、盤點中 ${cnt('partial')} 組、未盤 ${cnt('todo')} 組（每個品項的現貨、半成品各算一組）`;
  const openN = data.opening.filter(r => String(r.id).startsWith(`aud-open-${sess.id}-`)).length;
  $('auditActions').innerHTML = sess.opening ? [`<div class="notice"><strong>這張盤點單已經當作期初</strong>：${openN} 列記成總公司的期初庫存（入帳日 ${esc(sess.phase === 'start' ? sess.date : addDays(sess.date, 1))}${sess.appliedBy ? '，' + esc(sess.appliedBy) : ''}），在「期初庫存建檔」看得到。${editP ? ' <button type="button" class="btn small danger" data-action="audit-open-undo">取消當作期初</button>' : ''}</div>`, editP ? `<div class="form-actions"><button type="button" class="btn small danger" data-action="audit-delete">刪除盤點單</button></div>` : ''].join('') : [
    editP && prods.some(p => (p.gs && p.gs.counted) || (p.gm && p.gm.counted)) ? `<div class="notice"><strong>當作期初（重新開始）</strong>：不跟帳上比，實盤的每一列直接記成總公司的期初庫存（入帳日＝${esc(sess.phase === 'start' ? sess.date : addDays(sess.date, 1))}），起算日也改成那天。適合清空舊資料、重新開始時用。 <button type="button" class="btn small danger" data-action="audit-opening">當作期初</button></div>` : '',
    dist.length ? `<div class="notice warning"><strong>分布不同（總數一樣）${dist.length} 組</strong>：${esc(dist.map(d => `${productCodeOf(d.product)} ${d.pool === 'stock' ? '現貨' : '半成品'}`).join('、'))}。按「批次校正」會讓帳上的批號／效期照實盤調整（舊的減、對的加，總數不變，跟總表一致）。${edit ? ' <button type="button" class="btn small primary" data-action="audit-apply">批次校正</button>' : ''}</div>` : '',
    totals.length ? `<div class="notice danger"><strong>總數不同 ${totals.length} 組，請到總表（入口網站）修正</strong>，下次同步會以手動數字或隔夜差異帶進來；App 不另外調整，避免扣兩次：${esc(totals.map(t => `${t.product} ${t.kind} 帳上 ${fmt(t.book)}／實盤 ${fmt(t.cnt)}（${t.cnt > t.book ? '多' : '少'} ${fmt(Math.abs(clampQty(t.cnt - t.book)))}）`).join('；'))}</div>` : '',
    corr.length ? `<div class="notice">這張盤點單做過批次校正 ${corr.length} 筆增減（${esc(sess.appliedAt ? new Date(sess.appliedAt).toLocaleString('zh-TW') : '')}${sess.appliedBy ? '，' + esc(sess.appliedBy) : ''}），在「半成品／現貨增減」頁看得到。${editP ? ' <button type="button" class="btn small danger" data-action="audit-unapply">取消這張的批次校正</button>' : ''}</div>` : '',
    editP ? `<div class="form-actions">${edit ? '<button type="button" class="btn small" data-action="audit-api">從入口網站匯入實盤</button><button type="button" class="btn small" data-action="audit-import">匯入實盤（Excel）</button><button type="button" class="btn small" data-action="audit-add">＋ 新增一列（帳上沒有的批號）</button><button type="button" class="btn small primary" data-action="audit-done">完成盤點</button>' : '<button type="button" class="btn small" data-action="audit-reopen">重新開啟</button>'}<button type="button" class="btn small danger" data-action="audit-delete">刪除盤點單</button></div>` : ''].join('');
  const q = clean($('auditFilter').value).toLowerCase();
  const show = p => { const gs = [p.gs, p.gm].filter(Boolean); if (auditMode === 'diff' && !gs.some(g => g.st === 'dist' || g.st === 'total' || [...p.stock, ...p.semi].some(x => x.count !== null && Math.abs(x.count - x.book) > 1e-7))) return false; if (auditMode === 'todo' && !gs.some(g => g.st === 'todo' || g.st === 'partial')) return false; return !q || p.product.toLowerCase().includes(q) || [...p.stock, ...p.semi].some(x => (x.batch || x.mfg || '').toLowerCase().includes(q)); };
  const rows = [];
  for (const p of prods.filter(show)) {
    const u = esc(getUnit(p.product)), gb = g => g ? `${badge(AUDIT_ST[g.st][0], AUDIT_ST[g.st][1])} <span class="who">帳上 ${fmt(g.book)}／實盤 ${g.counted ? fmt(g.cnt) : '—'}</span>` : '';
    rows.push(`<tr class="aud-prod"><td colspan="6"><strong>${esc(p.product)}</strong>　${p.gs ? '現貨 ' + gb(p.gs) : ''}${p.gs && p.gm ? '　' : ''}${p.gm ? '半成品 ' + gb(p.gm) : ''}</td></tr>`);
    for (const x of [...p.stock, ...p.semi]) {
      const d = x.count === null ? null : clampQty(x.count - x.book), gone = x.exp !== NO_EXPIRY && x.exp < sess.date;
      rows.push(`<tr>${td(x.pool === 'stock' ? badge('現貨', 'future') : badge('半成品', 'other'))}${td(`<span class="mono">${esc(x.pool === 'stock' ? x.batch : '製 ' + x.mfg)}</span>${x.pool === 'stock' && x.mfg && x.batch !== '期初現貨' ? ` <span class="who">製 ${esc(md(x.mfg))}</span>` : ''}${x.added ? ' ' + badge('實盤新增', 'due') : ''}`)}${td(`<span class="mono">${esc(expShow(x.exp))}</span>${gone ? ' ' + badge('已過期', 'expired') : ''}`)}<td class="num">${fmt(x.book)} ${u}</td><td class="num">${edit ? `<input class="aud-in" type="number" inputmode="numeric" min="0" step="1" value="${x.count === null ? '' : esc(x.count)}" placeholder="未盤" data-aud="${esc(x.key)}" aria-label="${esc(p.product)} ${esc(x.batch || x.mfg)} 實盤">` : (x.count === null ? '—' : fmt(x.count))}</td><td class="num">${d === null ? '—' : Math.abs(d) < 1e-7 ? badge('0', 'ok') : badge((d > 0 ? '＋' : '－') + fmt(Math.abs(d)), 'bad')}</td></tr>`);
    }
  }
  $('auditTable').innerHTML = table(['類別', '批號／製作日期', '有效日期', '帳上#', '實盤#', '差異#'], rows, auditMode === 'all' ? '這個盤點時間點沒有庫存' : '沒有符合的品項');
}
// 存一列實盤（空白＝刪掉，回到未盤）
function auditSave(el) {
  const sess = auditSession(); if (!sess || sess.status === 'done' || sess.opening || !can('produce')) return;
  const key = el.dataset.aud, line = auditSheet(sess).prods.flatMap(p => [...p.stock, ...p.semi]).find(x => x.key === key); if (!line) return;
  const v = el.value.trim(), id = `cnt-${sess.id}-${key}`;
  if (v === '') { if (line.rec) act(() => FEStore.remove('audit', line.rec.id)); return; }
  const n = Number(v); if (!Number.isFinite(n) || n < 0) { toast('實盤數量要是 0 以上的數字', true); return; }
  act(() => FEStore.save('audit', { id, type: 'count', session: sess.id, date: sess.date, key, product: line.product, pool: line.pool, batch: line.batch, mfg: line.mfg, exp: line.exp, qty: n, added: !!line.added, ...(line.rec ? { by: line.rec.by, at: line.rec.at, ...stampEdit() } : stampNew()) }));
}
async function auditNew() {
  if (!can('produce')) return;
  const res = await modal({ title: '新增盤點單', ok: '建立', html: `<div class="field"><label for="an-date">盤點日期</label><input id="an-date" type="date" value="${TODAY()}"></div><div class="field"><label for="an-phase">時間點</label><select id="an-phase"><option value="end">當天結束（已扣當天出貨，下班後盤）</option><option value="start">當天開始前（早上開工前盤）</option></select></div><p class="modal-note">帳上數量照「批次庫存與有效日期」在這個時間點的數字；盤點時有新的同步，帳上會跟著更新。</p><p class="modal-error" hidden></p>`, collect: b => { const date = b.querySelector('#an-date').value, phase = b.querySelector('#an-phase').value; if (!isDate(date)) throw Error('請選盤點日期'); return { date, phase }; } });
  if (!res) return;
  const id = 'aud' + uid().replace(/[^A-Za-z0-9]/g, '').slice(-10);
  act(() => { FEStore.save('audit', { id, type: 'session', seq: nextSeq(), date: res.date, phase: res.phase, status: 'open', note: '', ...stampNew() }); auditSel = id; toast(`已建立 ${res.date} 的盤點單，開始填實盤數量`); });
}
// 新增一列：填產品、製作日期、數量就好——批號空白＝自動（全現貨模式：切換日以前做的用切換日〔轉現貨日〕，之後做的用製作日），
// 有效日期空白＝自動（現貨：製作日＋29 天；半成品：製作日＋保存天數）
const auditAutoBatch = (product, mfg) => { const sw = stockFromDate(); return makeBatch(product, sw && mfg < sw ? sw : mfg) || ''; };
const auditAutoExp = (product, pool, mfg) => { const pr = getProduct(product), sh = pr ? pr.shelfDays : 30; return pool === 'stock' ? stockModeExp(mfg, sh) : addDays(mfg, Number(sh) || 30); };
async function auditAddLine() {
  const sess = auditSession(); if (!sess || sess.status === 'done' || sess.opening || !can('produce')) return;
  const pr = modal({ title: '新增一列（帳上沒有的批號）', ok: '加入', html: `<div class="field"><label for="al-product">產品</label><input id="al-product" list="productNames" placeholder="輸入品號或品名" autocomplete="off"></div><div class="field"><label for="al-pool">類別</label><select id="al-pool"><option value="stock">現貨</option><option value="semi">半成品</option></select></div><div class="field"><label for="al-mfg">製作日期（蛋糕實際做的那天）</label><input id="al-mfg" type="date"></div><div class="field"><label for="al-batch">批號（標籤上的；空白＝自動）</label><input id="al-batch" placeholder="空白自動帶" maxlength="30" style="text-transform:uppercase"></div><div class="field"><label for="al-exp">有效日期（空白＝自動）</label><input id="al-exp" type="date"></div><div class="field"><label for="al-qty">實盤數量</label><input id="al-qty" type="number" min="0" step="1" inputmode="numeric"></div><p id="al-prev" class="notice" hidden></p><p class="modal-note">現貨的有效日期＝製作日＋29 天（保存 30 天、製作日算第 1 天）；批號在全現貨模式切換日以前做的用切換日（轉現貨日），之後做的用製作日。同一個批號可以有好幾列不同的製作日期。</p><p class="modal-error" hidden></p>`,
    collect: b => {
      const p = getProduct(b.querySelector('#al-product').value), pool = b.querySelector('#al-pool').value, mfg = b.querySelector('#al-mfg').value, qty = Number(b.querySelector('#al-qty').value);
      if (!p) throw Error('請從清單選產品'); if (!isDate(mfg)) throw Error('請填製作日期'); if (!(qty >= 0) || !Number.isFinite(qty) || b.querySelector('#al-qty').value === '') throw Error('請填實盤數量');
      const exp = b.querySelector('#al-exp').value || auditAutoExp(p.name, pool, mfg), batch = pool === 'stock' ? (cleanBatch(b.querySelector('#al-batch').value) || auditAutoBatch(p.name, mfg)) : '';
      if (!isDate(exp)) throw Error('有效日期格式不對');
      return { product: p.name, pool, batch, mfg, exp, qty };
    } });
  { const body = $('modalBody'), pv = body && body.querySelector('#al-prev'), upd = () => {
      const p = getProduct(body.querySelector('#al-product').value), pool = body.querySelector('#al-pool').value, mfg = body.querySelector('#al-mfg').value;
      if (!p || !isDate(mfg)) { pv.hidden = true; return; }
      const exp = body.querySelector('#al-exp').value || auditAutoExp(p.name, pool, mfg), batch = pool === 'stock' ? (cleanBatch(body.querySelector('#al-batch').value) || auditAutoBatch(p.name, mfg)) : '';
      pv.hidden = false; pv.textContent = `${pool === 'stock' ? `批號 ${batch}、` : '半成品、'}製作日期 ${mfg}、有效日期 ${exp}`;
    };
    if (pv) for (const id of ['al-product', 'al-pool', 'al-mfg', 'al-batch', 'al-exp']) { body.querySelector('#' + id).addEventListener('input', upd); body.querySelector('#' + id).addEventListener('change', upd); } }
  const res = await pr; if (!res) return;
  const key = auditKey(res.product, res.pool, res.batch, res.mfg, res.exp);
  act(() => { FEStore.save('audit', { id: `cnt-${sess.id}-${key}`, type: 'count', session: sess.id, date: sess.date, key, product: res.product, pool: res.pool, batch: res.batch, mfg: res.mfg, exp: res.exp, qty: res.qty, added: true, ...stampNew() }); toast('已加入'); });
}
/* ---------- 盤點 Excel：下載盤點表（印出來或在 Excel 填），盤完匯入實盤 ---------- */
async function auditXlsxDownload(blank) {
  const sess = blank ? null : auditSession();
  let XLSX; try { XLSX = await loadXLSX(); } catch (e) { toast(e.message, true); return; }
  // 只列同步的品號開頭、不含烙印組合品（CK-01|YB-08 這種，總公司的庫存是原味蛋糕）；帳上有的組合品還是會列
  const pf = portalPrefixes(), prods = data.products.filter(p => { const c = productCodeOf(p.name); return !p.virtual && !c.includes('|') && pf.includes(codePrefix(c)) && !isExcluded(p.name); }).sort((a, b) => productOrder(a.name, b.name));
  const sheet = sess ? auditSheet(sess).prods : [], byP = new Map(sheet.map(p => [p.product, p]));
  const names = [...prods.map(p => p.name), ...sheet.map(p => p.product).filter(n => !prods.some(p => p.name === n))];
  // 每個產品一列，不同的製作日期在同一列往右填「製作日期1、數量1、製作日期2、數量2…」（至少 3 組；帳上的製作日期比較多就多幾組）
  const allOf = name => { const L = byP.get(name); return L ? [...L.stock, ...L.semi] : []; };
  const listOf = name => allOf(name).filter(x => x.batch !== '期初現貨' && isDate(x.mfg)).sort((a, b) => cmp(a.mfg, b.mfg) || cmp(a.exp, b.exp));
  const slots = Math.max(3, ...names.map(n => listOf(n).length));
  const head = ['品號', '品名', '單位']; for (let k = 1; k <= slots; k++) head.push(`製作日期${k}`, `數量${k}`); head.push('帳上（製作日：數量）', '備註');
  const rows = names.map(name => {
    const code = productCodeOf(name), all = allOf(name), list = listOf(name), r = [code, clean(name.slice(code.length)), getUnit(name)];
    for (let k = 0; k < slots; k++) { const x = list[k]; r.push(x ? x.mfg : '', x && x.count !== null ? x.count : ''); }
    r.push(all.filter(x => x.book > 1e-7).map(x => `${x.batch === '期初現貨' ? '期初現貨' : md(x.mfg)}${x.pool === 'semi' ? '（半成品）' : ''}：${fmt(x.book)}`).join('、'));
    const notes = [];
    if (sess && all.some(x => x.book > 1e-7 && x.exp !== NO_EXPIRY && x.exp < sess.date)) notes.push('有已過期');
    if (all.some(x => x.batch === '期初現貨')) notes.push('期初現貨請在 App 填');
    r.push(notes.join('、'));
    return r;
  });
  const ws = XLSX.utils.aoa_to_sheet([head, ...rows]);
  ws['!cols'] = [10, 16, 5, ...Array.from({ length: slots }, () => [12, 7]).flat(), 28, 16].map(w => ({ wch: w }));
  ws['!autofilter'] = { ref: `A1:${XLSX.utils.encode_col(head.length - 1)}${rows.length + 1}` };
  const swd = stockFromDate();
  const help = [
    ['總公司盤點表：怎麼填'],
    [''],
    ['1. 每個產品一列。不同的製作日期都填在同一列：第一個製作日期和數到的數量填「製作日期1」「數量1」，第二個填「製作日期2」「數量2」，依此類推；用不到的留空白。日期寫 11/12、1112 或 2026/11/12 都可以。'],
    [`2. 超過 ${slots} 個製作日期：在下面插入一列，品號、品名空白也可以，會當成上一列的產品，繼續往右填。`],
    ['3. 批號、有效日期自動帶：現貨有效日期＝製作日＋29 天（保存 30 天、製作日算第 1 天）；批號＝製作日' + (swd ? `，${swd} 以前做的用 ${swd}（轉現貨那天）` : '') + '。帳上已經有同一個製作日期的批次，就用帳上的批號、有效日期。'],
    ['4. 「帳上」欄是 App 那時候的批次庫存（製作日：數量），只供參考；帳上有、實際沒有的製作日期，數量填 0。'],
    ['5. 沒有庫存的產品留空白就好（不會匯入）。烙印組合品（例如 CK-01|YB-08）沒有列出，真的有庫存就插入一列填品號。'],
    ['6. 不要改第一列的標題。填好存檔後，到 App「庫存盤點」打開那張盤點單，按「匯入實盤（Excel）」選這個檔案，先看預覽再匯入。'],
    ['7. 同一張盤點單可以重新匯入修正後的檔案（預覽時勾「先清空已經填的實盤」）。'],
    [''],
    [sess ? `盤點單：${sess.date}（${sess.phase === 'start' ? '當天開始前' : '當天結束'}）；帳上＝${sess.phase === 'start' ? addDays(sess.date, -1) : sess.date} 結束的批次庫存。` : '這是空白盤點表（沒有帳上數量）。'],
    [`產生時間：${new Date().toLocaleString('zh-TW')}`]
  ];
  const wh = XLSX.utils.aoa_to_sheet(help); wh['!cols'] = [{ wch: 110 }];
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, '盤點表'); XLSX.utils.book_append_sheet(wb, wh, '說明');
  const buf = XLSX.write(wb, { bookType: 'xlsx', type: 'array', compression: true });
  downloadFile(sess ? `總公司盤點表_${sess.date}_${sess.phase === 'start' ? '開始前' : '結束'}.xlsx` : `總公司盤點表_空白_${TODAY()}.xlsx`, new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), null, '盤點表 Excel 已下載');
}
// 盤點表的日期：parseCellDate 看得懂的，加上 11/12、1112（年份照盤點日，比盤點日晚 2 個月以上當去年）、民國 115/11/12
function audXlDate(v, ref) {
  const t = clean(v); if (!t) return '';
  const d0 = parseCellDate(t); if (d0) return d0;
  const pad = x => String(x).padStart(2, '0');
  let m = t.match(/^(\d{3})\s*[\/\-.年]\s*(\d{1,2})\s*[\/\-.月]\s*(\d{1,2})日?$/);
  if (m) { const d = `${Number(m[1]) + 1911}-${pad(m[2])}-${pad(m[3])}`; return isDate(d) ? d : ''; }
  m = t.match(/^(\d{1,2})\s*[\/\-.月]\s*(\d{1,2})日?$/) || t.match(/^(\d{2})(\d{2})$/);
  if (m) { const y = Number(String(ref).slice(0, 4)) || new Date().getFullYear(); let d = `${y}-${pad(m[1])}-${pad(m[2])}`; if (!isDate(d)) return ''; if (d > addDays(ref, 60)) d = `${y - 1}-${pad(m[1])}-${pad(m[2])}`; return isDate(d) ? d : ''; }
  return '';
}
async function auditXlsxRows(file) {
  const nm = (file.name || '').toLowerCase();
  if (/\.(xlsx|xlsm|xls|ods)$/.test(nm)) {
    const XLSX = await loadXLSX(), wb = XLSX.read(await file.arrayBuffer(), { type: 'array' });
    const ws = wb.Sheets['盤點表'] || wb.SheetNames.map(n => wb.Sheets[n]).find(w => w && w['!ref']) || wb.Sheets[wb.SheetNames[0]];
    return XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: '', blankrows: true }).map(r => r.map(c => clean(String(c ?? '').replace(/[\t\r\n]+/g, ' '))));
  }
  return splitTable(await readTableFile(file)).map(r => r.map(c => clean(c)));
}
async function auditXlsxImport(picked) {
  const sess = auditSession(); if (!sess || sess.status === 'done' || sess.opening || !can('produce')) return;
  const file = picked || await new Promise(res => { const i = document.createElement('input'); i.type = 'file'; i.accept = '.xlsx,.xls,.xlsm,.ods,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel,text/csv'; i.addEventListener('change', () => res(i.files[0] || null)); i.click(); });
  if (!file) return;
  let rows; try { rows = await auditXlsxRows(file); } catch (e) { toast('讀不到這個檔案：' + e.message, true, 8000); return; }
  const hi = rows.findIndex(r => r.some(c => /^品號/.test(c)) && r.some(c => /^(實盤|數量)/.test(c)));
  if (hi < 0) { toast('找不到標題列：第一列要有「品號」和「實盤數量」（請用 App 下載的盤點表）', true, 8000); return; }
  const H = rows[hi], col = re => H.findIndex(c => re.test(c));
  const cCode = col(/^品號/), cName = col(/^品名/), cBatch = col(/^批號/), cExp = col(/^有效日/), cPool = col(/^類別/);
  // 「製作日期／數量」一組一組：每個「製作日期」欄配右邊最近的「數量／實盤」欄；同一列好幾組＝每個產品一列的盤點表
  const pairs = [];
  H.forEach((c, i) => { if (!/製作日/.test(c)) return; for (let j = i + 1; j < H.length; j++) { if (/製作日/.test(H[j])) break; if (/^(實盤|數量)/.test(H[j])) { pairs.push([i, j]); break; } } });
  if (!pairs.length) pairs.push([-1, col(/^實盤/) >= 0 ? col(/^實盤/) : col(/^數量/)]);
  const wide = pairs.length > 1;
  const ctx = audImportCtx(sess), errs = ctx.errs; let last = null;
  for (let i = hi + 1; i < rows.length; i++) {
    const r = rows[i], g = c => (c >= 0 ? r[c] || '' : ''), code = g(cCode), name = g(cName), row = i + 1;
    let p = last;
    if (code || name) { p = (code && matchProductCell(code)) || (name && matchProductCell(name)) || (code && name ? matchProductCell(code + ' ' + name) : null); last = p; }
    pairs.forEach(([cm, cq], k) => {
      const qs = g(cq).replace(/[,，\s]/g, ''), ms = g(cm); if (qs === '') return; // 數量空白＝沒盤（帳上帶出來的製作日期也一樣）
      const at = wide ? `第 ${row} 列第 ${k + 1} 組` : `第 ${row} 列`, where = wide ? `${row} 列第 ${k + 1} 組` : `${row}`;
      if (!p) { errs.push(`${at}：找不到產品「${code || name || '（品號空白）'}」`); return; }
      const pc = productCodeOf(p.name), q = Number(qs); if (!Number.isFinite(q) || q < 0) { errs.push(`${at}：${pc} 數量「${qs}」不是 0 以上的數字`); return; }
      const poolS = wide ? '' : g(cPool), es = wide ? '' : g(cExp), mfg = audXlDate(ms, sess.date), exp = audXlDate(es, sess.date);
      if (ms && !mfg) { errs.push(`${at}：${pc} 製作日期「${ms}」看不懂`); return; }
      if (es && !exp) { errs.push(`${at}：${pc} 有效日期「${es}」看不懂`); return; }
      audImportAdd(ctx, { p, pool: /半成品/.test(poolS) ? 'semi' : 'stock', poolGiven: !!poolS, bt: !wide ? cleanBatch(g(cBatch)) : '', mfg, exp, expGiven: !!es, q, at, where });
    });
  }
  await auditImportCommit(sess, ctx, file.name);
}
// 匯入實盤的共用部分：帳上同一個產品、同一個製作日期只有一批 → 用帳上的批號、有效日期（例如切換前轉的現貨）；
// 沒有就自動帶（現貨：批號＝製作日〔切換日以前做的用切換日〕、有效日期＝製作日＋29）。同一個批號、有效日期的加在一起
function audImportCtx(sess, noBook = false) {
  const bookBy = new Map();
  if (!noBook) for (const x of auditSheet(sess).prods.flatMap(p => [...p.stock, ...p.semi])) { if (!isDate(x.mfg) || x.batch === '期初現貨') continue; const k = x.product + '|' + x.mfg; if (!bookBy.has(k)) bookBy.set(k, []); bookBy.get(k).push(x); }
  return { sess, bookBy, ok: new Map(), errs: [] };
}
function audImportAdd(ctx, { p, pool = 'stock', poolGiven = false, bt = '', mfg = '', exp = '', expGiven = false, q, at, where }) {
  const { sess, bookBy, ok, errs } = ctx, pc = productCodeOf(p.name);
  if (pool !== 'stock') bt = '';
  if (bt === '期初現貨') { mfg = ''; exp = NO_EXPIRY; }
  else {
    if (!mfg) { errs.push(`${at}：${pc} 沒有填製作日期`); return; }
    if (mfg > sess.date) { errs.push(`${at}：${pc} 製作日期 ${mfg} 比盤點日 ${sess.date} 晚`); return; }
    const bk = !bt && !expGiven ? (bookBy.get(p.name + '|' + mfg) || []).filter(x => !poolGiven || x.pool === pool) : [];
    if (bk.length === 1) { pool = bk[0].pool; bt = pool === 'stock' ? bk[0].batch : ''; exp = bk[0].exp; }
    else { if (pool === 'stock' && !bt) bt = auditAutoBatch(p.name, mfg); if (!exp) exp = auditAutoExp(p.name, pool, mfg); }
  }
  const key = auditKey(p.name, pool, bt, mfg, exp), o = ok.get(key);
  if (o) { o.qty = clampQty(o.qty + q); o.rows.push(where); } else ok.set(key, { key, product: p.name, pool, batch: bt, mfg, exp, qty: q, rows: [where] });
}
async function auditImportCommit(sess, ctx, srcName, note = '', made = []) {
  const { ok, errs } = ctx;
  if (!ok.size && !errs.length) { toast('沒有任何實盤數量', true); return; }
  const list = [...ok.values()].sort((a, b) => productOrder(a.product, b.product) || cmp(a.mfg, b.mfg) || cmp(a.exp, b.exp));
  const lines = new Map(auditSheet(sess).prods.flatMap(p => [...p.stock, ...p.semi]).map(x => [x.key, x]));
  const existing = data.audits.filter(r => r.type === 'count' && r.session === sess.id);
  const nP = new Set(list.map(x => x.product)).size, total = sumQ(list, x => x.qty);
  const tbl = list.length ? `<div class="table-scroll" style="max-height:320px"><table><thead><tr><th>品號</th><th>製作日期</th><th>批號</th><th>有效日期</th><th class="num">實盤</th><th>來源位置</th></tr></thead><tbody>${list.map(x => `<tr><td>${esc(productCodeOf(x.product))}</td><td class="mono">${esc(x.mfg || '—')}</td><td class="mono">${esc(x.pool === 'stock' ? x.batch : '半成品')}</td><td class="mono">${esc(expShow(x.exp))}</td><td class="num">${fmt(x.qty)}</td><td>${esc(x.rows.join('、'))}${lines.has(x.key) ? '' : ' ' + badge('帳上沒有', 'due')}</td></tr>`).join('')}</tbody></table></div>` : '';
  const res = await modal({ title: '匯入實盤：預覽', ok: list.length ? '匯入' : '關閉', wide: true, html: `${note ? `<p class="modal-note">${esc(note)}</p>` : ''}${made.length ? `<p class="modal-note">App 還沒有的品號會新增成產品：${esc(made.map(x => x.name).join('、'))}</p>` : ''}<p>${esc(srcName)}：<strong>${list.length} 筆、${nP} 個品項、共 ${fmt(total)} 個</strong>匯入到 ${esc(sess.date)}（${sess.phase === 'start' ? '當天開始前' : '當天結束'}）的盤點單。同一個批號、有效日期的會加在一起。</p>${errs.length ? `<div class="notice danger"><strong>${errs.length} 筆有問題，不會匯入</strong>（改好再匯一次）：<br>${errs.slice(0, 40).map(esc).join('<br>')}${errs.length > 40 ? `<br>…還有 ${errs.length - 40} 列` : ''}</div>` : ''}${tbl}${existing.length && list.length ? `<label style="display:flex;gap:8px;align-items:flex-start;margin-top:12px"><input type="checkbox" id="ax-clear" checked> 先清空這張盤點單已經填的 ${existing.length} 筆實盤（重新匯入修正版時用；不勾＝只更新 Excel 裡有的）</label>` : ''}`,
    collect: b => ({ clear: !!(b.querySelector('#ax-clear') && b.querySelector('#ax-clear').checked) }) });
  if (!res || !list.length) return;
  act(() => {
    if (made.length) FEStore.saveMany('products', made.filter(m => list.some(x => x.product === m.name)));
    if (res.clear) { const rm = existing.filter(r => !ok.has(r.key)).map(r => r.id); if (rm.length) FEStore.removeMany('audit', rm); }
    FEStore.saveMany('audit', list.map(x => { const line = lines.get(x.key), old = existing.find(r => r.key === x.key); return { id: `cnt-${sess.id}-${x.key}`, type: 'count', session: sess.id, date: sess.date, key: x.key, product: x.product, pool: x.pool, batch: x.batch, mfg: x.mfg || (line && line.mfg) || '', exp: x.exp, qty: x.qty, added: !line || !!line.added, ...(old ? { by: old.by, at: old.at, ...stampEdit() } : stampNew()) }; }));
    toast(`已匯入實盤 ${list.length} 筆、共 ${fmt(total)} 個${errs.length ? `；${errs.length} 筆有問題沒匯入` : ''}`, !!errs.length, 8000);
  });
}
/* ---------- 入口網站資料 API（2026-12-01 起；雲端後端轉呼叫，金鑰只在後端） ---------- */
async function exportApi(kind, params) { const j = await FEAuth.api('export', { kind, ...params }); return j.data || {}; }
const exportErr = e => e && e.code === 'unknown_action' ? '雲端後端還沒更新，要部署新版才能用入口網站 API' : ((e && e.message) || String(e));
const whNo = c => String(c == null ? '' : c).replace(/^0+(?=\d)/, '');
// API 的品號對到產品；App 沒有、但是同步的品號開頭（例如新的烙印組合品）就新增產品（跟入口網站同步一樣：單位「個」、預設保存天數）
function apiProduct(code, name, made) {
  const c = clean(code).toUpperCase(), nm0 = clean(name); let p = matchProductCell(c) || (nm0 ? matchProductCell(nm0) : null);
  if (p) return p;
  if (!CODE_RE.test(c) || !portalPrefixes().includes(codePrefix(c)) || isExcluded(`${c} ${nm0}`)) return null;
  p = made.find(x => productCodeOf(x.name) === c);
  if (!p) { const nm = `${c} ${nm0}`.trim(); p = { id: productId(nm), name: nm, unit: '個', shelfDays: data.settings.defaultShelf, lowStock: 0 }; made.push(p); }
  return p;
}
// 盤點 API 的日期：收班後的庫存。當天結束的盤點＝那天；當天開始前＝前一天收班
const audApiDate = sess => sess.phase === 'start' ? addDays(sess.date, -1) : sess.date;
async function exportStocktake(date, wh) {
  const d = await exportApi('stocktake', { date, warehouse: wh, prefix: portalPrefixes().join(',') });
  const w = (d.warehouses || []).find(x => whNo(x.warehouseCode) === wh);
  const rows = (d.rows || []).filter(r => whNo(r.warehouseCode) === wh);
  return { w, rows, snap: d.snapshotTakenAt || '' };
}
const stocktakeNotReady = (w, date, name) => !w || w.status === 'missing' ? `入口網站沒有${name} ${date} 的盤點資料` : w.status === 'counting' ? `${name} ${date} 的盤點資料還沒好${name === '總公司' ? '（總表還沒鎖帳）' : '（門市盤點每天凌晨 2:00 拍快照）'}，晚一點再匯` : '';
// 總公司盤點：從入口網站匯入實盤（倉庫 1；出產日是總表照先進先出算的，物管校正過的以校正為準）
async function auditApiImport() {
  const sess = auditSession(); if (!sess || sess.status === 'done' || sess.opening || !can('produce')) return;
  const date = audApiDate(sess); toast(`正在從入口網站讀總公司 ${date} 收班後的庫存…`);
  let st; try { st = await exportStocktake(date, '1'); } catch (e) { toast('讀不到盤點資料：' + exportErr(e), true, 9000); return; }
  const nr = stocktakeNotReady(st.w, date, '總公司'); if (nr) { toast(nr, true, 9000); return; }
  const ctx = audImportCtx(sess, true), made = []; let skipX = 0;
  for (const r of st.rows) {
    if (isExcluded(`${r.productCode} ${r.productName}`)) { skipX++; continue; }
    const code = clean(r.productCode), p = apiProduct(code, r.productName, made), q = Number(r.countQty), mfg = isDate(r.mfgDate) ? r.mfgDate : '';
    const at = `${code} ${mfg || '（沒有製作日期）'}`;
    if (!p) { ctx.errs.push(`${at}：App 沒有這個品號`); continue; }
    if (!Number.isFinite(q) || q < 0) { ctx.errs.push(`${at}：數量不對`); continue; }
    if (!q && !mfg) continue;
    audImportAdd(ctx, { p, bt: mfg ? '' : '期初現貨', mfg, q, at, where: mfg ? `${productCodeOf(p.name)} 製 ${md(mfg)}` : `${productCodeOf(p.name)} 沒有製作日期` });
  }
  await auditImportCommit(sess, ctx, `入口網站 ${date} 總公司收班庫存`, [st.w && st.w.note ? `入口網站註記：${st.w.note}` : '', skipX ? `擺盤 ${skipX} 筆略過（App 不算擺盤）` : '', '批號、有效日期照規則自動帶（不參考帳上舊資料）；沒有出產日的記成「期初現貨」（沒有效期、先出）'].filter(Boolean).join('；'), made);
}
// 門市盤點：從入口網站匯入實盤（門市營運日誌或門市盤點試算表的快照）。批號照製作日自動帶（切換日以前做的用切換日）；
// 可販售期：門市有填下架日期的照下架日期（＝可販售到），沒填照批號的日期（轉現貨日）當入貨日，保守
async function shopAudApiImport(sid) {
  const sess = shopAudSession(sid); if (!sess || sess.status === 'done' || !can(shopPerm(sid))) return;
  const shop = SHOPS.find(x => x.id === sid), date = audApiDate(sess), name = shopName(sid);
  toast(`正在從入口網站讀${name} ${date} 收班後的庫存…`);
  let st; try { st = await exportStocktake(date, whNo(shop.pos)); } catch (e) { toast('讀不到盤點資料：' + exportErr(e), true, 9000); return; }
  const nr = stocktakeNotReady(st.w, date, name + '門市'); if (nr) { toast(nr, true, 9000); return; }
  const errs = [], made = [], items = shopApiItems(sess, st.rows, made, errs);
  const book = shopAudBook(sess), lines = new Map(); shopAudMerge(items, lines);
  const list = [...lines.values()].sort((a, b) => productOrder(a.product, b.product) || cmp(a.batch, b.batch) || cmp(a.sf, b.sf));
  if (!list.length && !errs.length) { toast(`入口網站${name} ${date} 沒有任何庫存`, true); return; }
  const existing = data.audits.filter(r => r.type === 'count' && r.session === sess.id), total = sumQ(list, x => x.q);
  const tbl = list.length ? `<div class="table-scroll" style="max-height:320px"><table><thead><tr><th>品號</th><th>製作日期</th><th>批號</th><th>可販售到</th><th class="num">實盤</th><th></th></tr></thead><tbody>${list.map(x => `<tr><td>${esc(productCodeOf(x.product))}</td><td class="mono">${esc(x.mfgs.map(md).join('、') || '—')}</td><td class="mono">${esc(x.batch || '批號不明')}</td><td class="mono">${esc(x.sf ? md(shopExpiryFor(x.product, x.sf)) : '照盤點日')}${x.fixed ? (x.rmLabel ? `（門市填的 ${md(x.rm)} 當入貨日）` : '（門市填的下架日）') : ''}</td><td class="num">${fmt(x.q)}${x.pre ? `（含預購 ${fmt(x.pre)}）` : ''}</td><td>${book.has(x.key) ? '' : badge('帳上沒有', 'due')}</td></tr>`).join('')}</tbody></table></div>` : '';
  const res = await modal({ title: `${name}門市：從入口網站匯入實盤`, ok: list.length ? '匯入' : '關閉', wide: true, html: `<p>入口網站 ${esc(date)} 收班後的庫存：<strong>${list.length} 列、共 ${fmt(total)} 個</strong>（實盤＝現貨＋預購），匯入到 ${esc(sess.date)}（${sess.phase === 'start' ? '當天開始前' : '當天結束'}）的盤點單。</p>${made.length ? `<p class="modal-note">App 還沒有的品號會新增成產品：${esc(made.map(x => x.name).join('、'))}</p>` : ''}<p class="modal-note">批號照製作日自動帶（${esc(stockFromDate() || '切換日')} 以前做的用切換日）；可販售到：門市填的日期比盤點日晚的當下架日，比盤點日早的當入貨日（標籤上的日期），沒填的照批號的日期當入貨日（保守）。</p>${errs.length ? `<div class="notice danger"><strong>${errs.length} 筆沒匯入</strong>：<br>${errs.slice(0, 30).map(esc).join('<br>')}</div>` : ''}${tbl}${existing.length && list.length ? `<label style="display:flex;gap:8px;align-items:flex-start;margin-top:12px"><input type="checkbox" id="sax-clear" checked> 先清空這張盤點單已經填的 ${existing.length} 筆實盤</label>` : ''}`,
    collect: b => ({ clear: !!(b.querySelector('#sax-clear') && b.querySelector('#sax-clear').checked) }) });
  if (!res || !list.length) return;
  act(() => {
    if (made.length) FEStore.saveMany('products', made.filter(m => list.some(x => x.product === m.name)));
    if (res.clear) { const rm = existing.filter(r => !lines.has(r.key)).map(r => r.id); if (rm.length) FEStore.removeMany('audit', rm); }
    FEStore.saveMany('audit', list.map(x => { const old = existing.find(r => r.key === x.key); return { id: `scnt-${sess.id}-${x.key}`, type: 'count', shop: sid, session: sess.id, date: sess.date, key: x.key, product: x.product, pool: 'stock', batch: x.batch, qty: x.q, added: !book.has(x.key), ...(x.sf ? { sellFrom: x.sf } : {}), ...(x.fixed ? { sfFixed: true } : {}), ...(x.mfgs.length ? { mfg: x.mfgs.join(',') } : {}), src: 'api', ...(old ? { by: old.by, at: old.at, ...stampEdit() } : stampNew()) }; }));
    toast(`已匯入${name}實盤 ${list.length} 列、共 ${fmt(total)} 個`, false, 8000);
  });
}
// 入口網站的門市盤點列 → 盤點項目：批號照製作日自動帶（切換日以前做的用切換日）；可販售期：有下架日期的照下架日期，沒有照批號的日期
function shopApiItems(sess, rows, made, errs) {
  const items = [];
  for (const r of rows) {
    if (isExcluded(`${r.productCode} ${r.productName}`)) continue;
    const code = clean(r.productCode), p = apiProduct(code, r.productName, made), q = Number(r.countQty);
    const mfg = isDate(r.mfgDate) ? r.mfgDate : '', rm = isDate(r.removeDate) ? r.removeDate : '';
    if (!p) { errs.push(`${code}：App 沒有這個品號`); continue; }
    if (!Number.isFinite(q) || q < 0) { errs.push(`${code}：數量不對`); continue; }
    const batch = mfg ? auditAutoBatch(p.name, mfg) : '';
    // 門市填的日期：比盤點日晚＝下架日（可販售到）；比盤點日早＝其實是標籤（批號）上的日期，當入貨日（2026-11-30 盤點門市填的都是這種）
    const rmLabel = !!rm && rm < sess.date;
    let sf = rm ? (rmLabel ? rm : addDays(rm, -(sellOf(p.name).days - 1))) : (batchDate(batch) || '');
    if (sf && sf > sess.date) sf = sess.date;
    items.push({ product: p.name, batch, mfg, rm, rmLabel, sf, fixed: !!rm, q, pre: Number(r.preorderQty) || 0, src: 'api' });
  }
  return items;
}
// 同一個產品＋批號：可販售期一樣的加在一起；不一樣的分開（第二個起 key 後面加入貨日）
function shopAudMerge(items, lines) {
  for (const it of items) {
    const base = shopAudKey(it.product, it.batch);
    let key = base, x = lines.get(base);
    if (x && (x.sf || '') !== (it.sf || '')) { key = base + '|' + (it.sf || 'x'); x = lines.get(key); }
    if (x) { x.q = clampQty(x.q + it.q); x.pre = (x.pre || 0) + (it.pre || 0); if (it.mfg && !x.mfgs.includes(it.mfg)) x.mfgs.push(it.mfg); }
    else lines.set(key, { ...it, key, mfgs: it.mfg ? [it.mfg] : [] });
  }
}
// 門市盤點：匯入 POS 的批號庫存表（Excel：品號、批號、倉庫、數量；同品號同批號加總，負數不算）。
// 表上沒有的品號（例如小小公爵、4 吋，POS 沒有批號）用入口網站的門市實盤補。可販售期在「歸零重來」時照批號推（帳上有那批的用入貨日，沒有用批號的日期）
async function shopAudPosImport(sid, picked) {
  const sess = shopAudSession(sid); if (!sess || sess.status === 'done' || !can(shopPerm(sid))) return;
  const shop = SHOPS.find(x => x.id === sid), name = shopName(sid);
  let rows, fname;
  if (picked && Array.isArray(picked.rows)) { rows = picked.rows.map(r => (r || []).map(c => clean(String(c ?? '')))); fname = picked.name || 'POS 批號庫存'; }
  else {
    const file = picked || await new Promise(res => { const i = document.createElement('input'); i.type = 'file'; i.accept = '.xlsx,.xls,.xlsm,.ods,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel,text/csv'; i.addEventListener('change', () => res(i.files[0] || null)); i.click(); });
    if (!file) return; fname = file.name;
    try { rows = await auditXlsxRows(file); } catch (e) { toast('讀不到這個檔案：' + e.message, true, 8000); return; }
  }
  const hi = rows.findIndex(r => r.some(c => /^品號/.test(c)) && r.some(c => /^批號/.test(c)) && r.some(c => /^數量/.test(c)));
  if (hi < 0) { toast('找不到標題列：要有「品號」「批號」「數量」（POS 的批號庫存表）', true, 8000); return; }
  const H = rows[hi], col = re => H.findIndex(c => re.test(c)), cCode = col(/^品號/), cName = col(/^品名/), cBatch = col(/^批號/), cWh = col(/^(倉庫|倉別)/), cQty = col(/^數量/);
  const pf = portalPrefixes(), errs = [], made = [], whs = new Set(), lines = new Map(); let other = 0, neg = 0;
  for (let i = hi + 1; i < rows.length; i++) {
    const r = rows[i], code = clean(r[cCode] || '').toUpperCase(); if (!code) continue;
    if (cWh >= 0 && r[cWh]) whs.add(r[cWh]);
    if (!pf.includes(codePrefix(code)) || isExcluded(`${code} ${cName >= 0 ? r[cName] : ''}`)) { other++; continue; }
    const q = Number(String(r[cQty] || '').replace(/[,，\s]/g, '')); if (!Number.isFinite(q)) { errs.push(`第 ${i + 1} 列 ${code}：數量看不懂`); continue; }
    if (q <= 0) { if (q < 0) neg++; continue; }
    const p = apiProduct(code, cName >= 0 ? r[cName] : '', made); if (!p) { errs.push(`第 ${i + 1} 列：App 沒有 ${code}`); continue; }
    shopAudMerge([{ product: p.name, batch: cleanBatch(r[cBatch] || ''), mfg: '', sf: '', fixed: false, q, pre: 0, src: 'pos' }], lines);
  }
  const wrongWh = whs.size && ![...whs].some(w => w.includes(name));
  // 表上沒有的品號（照品號第一段）用入口網站的門市實盤補
  const posBases = new Set([...lines.values()].map(x => baseCode(x.product))), date = audApiDate(sess);
  let sup = [], supErr = '';
  try { const st = await exportStocktake(date, whNo(shop.pos)); supErr = stocktakeNotReady(st.w, date, name + '門市'); if (!supErr) sup = shopApiItems(sess, st.rows, made, errs).filter(it => it.q > 0 && !posBases.has(baseCode(it.product))); }
  catch (e) { supErr = exportErr(e); }
  const supLines = new Map(); shopAudMerge(sup, supLines);
  const book = shopAudBook(sess), existing = data.audits.filter(r => r.type === 'count' && r.session === sess.id);
  const posList = [...lines.values()], supList = [...supLines.values()].filter(x => !lines.has(x.key));
  const sorter = (a, b) => productOrder(a.product, b.product) || cmp(a.batch, b.batch);
  posList.sort(sorter); supList.sort(sorter);
  if (!posList.length && !supList.length) { toast('表上沒有任何庫存', true); return; }
  const row = x => `<tr><td>${esc(productCodeOf(x.product))}</td><td class="mono">${esc(x.batch || '批號不明')}</td><td class="mono">${esc(x.src === 'pos' ? (batchDate(x.batch) ? '照批號 ' + md(batchDate(x.batch)) + ' 起算' : '照盤點日') : x.sf ? md(shopExpiryFor(x.product, x.sf)) + (x.fixed ? (x.rmLabel ? `（門市填的 ${md(x.rm)} 當入貨日）` : '（下架日）') : '') : '照盤點日')}</td><td class="num">${fmt(x.q)}</td><td>${x.src === 'pos' ? 'POS' : '門市實盤'}${book.has(x.key) ? '' : ' ' + badge('帳上沒有', 'due')}</td></tr>`;
  const res = await modal({ title: `${name}門市：匯入 POS 批號庫存`, ok: '匯入', wide: true, html: `${wrongWh ? `<div class="notice danger"><strong>倉庫名稱對不上</strong>：表上是「${esc([...whs].join('、'))}」，這是${esc(name)}的盤點單，請確認沒有選錯檔案。</div>` : ''}${made.length ? `<p class="modal-note">App 還沒有的品號會新增成產品：${esc(made.map(x => x.name).join('、'))}</p>` : ''}<p>${esc(fname)}：<strong>${posList.length} 列、共 ${fmt(sumQ(posList, x => x.q))} 個</strong>（同品號同批號加總${neg ? `；負數 ${neg} 列不算` : ''}${other ? `；${other} 列不是同步的品號，略過` : ''}）。</p>${supList.length ? `<p>表上沒有的品號用入口網站 ${esc(date)} 的門市實盤補：<strong>${supList.length} 列、共 ${fmt(sumQ(supList, x => x.q))} 個</strong>（${esc([...new Set(supList.map(x => baseCode(x.product)))].join('、'))}）。</p>` : supErr ? `<p class="modal-note">沒有用入口網站補：${esc(supErr)}</p>` : ''}${errs.length ? `<div class="notice danger">${errs.slice(0, 20).map(esc).join('<br>')}</div>` : ''}<div class="table-scroll" style="max-height:320px"><table><thead><tr><th>品號</th><th>批號</th><th>可販售期</th><th class="num">實盤</th><th>來源</th></tr></thead><tbody>${[...posList, ...supList].map(row).join('')}</tbody></table></div>${supList.length ? `<label style="display:flex;gap:8px;align-items:flex-start;margin-top:12px"><input type="checkbox" id="spx-sup" checked> 表上沒有的品號用入口網站的門市實盤補</label>` : ''}${existing.length ? `<label style="display:flex;gap:8px;align-items:flex-start;margin-top:8px"><input type="checkbox" id="spx-clear" checked> 先清空這張盤點單已經填的 ${existing.length} 筆實盤</label>` : ''}`,
    collect: b => ({ sup: !!(b.querySelector('#spx-sup') && b.querySelector('#spx-sup').checked), clear: !!(b.querySelector('#spx-clear') && b.querySelector('#spx-clear').checked) }) });
  if (!res) return;
  const list = [...posList, ...(res.sup ? supList : [])], keys = new Set(list.map(x => x.key));
  act(() => {
    if (made.length) FEStore.saveMany('products', made.filter(m => list.some(x => x.product === m.name)));
    if (res.clear) { const rm = existing.filter(r => !keys.has(r.key)).map(r => r.id); if (rm.length) FEStore.removeMany('audit', rm); }
    FEStore.saveMany('audit', list.map(x => { const old = existing.find(r => r.key === x.key); return { id: `scnt-${sess.id}-${x.key}`, type: 'count', shop: sid, session: sess.id, date: sess.date, key: x.key, product: x.product, pool: 'stock', batch: x.batch, qty: x.q, added: !book.has(x.key), ...(x.sf ? { sellFrom: x.sf } : {}), ...(x.fixed ? { sfFixed: true } : {}), ...(x.mfgs && x.mfgs.length ? { mfg: x.mfgs.join(',') } : {}), src: x.src, ...(old ? { by: old.by, at: old.at, ...stampEdit() } : stampNew()) }; }));
    toast(`已匯入${name}實盤 ${list.length} 列、共 ${fmt(sumQ(list, x => x.q))} 個`, false, 8000);
  });
}
// 入口網站同步改用 API（不用書籤）：讀總表最近 14 天，轉成跟書籤第 6 版一樣的資料，照同一套規則存
// quiet＝自動同步：不跳頁、數字沒變不提示，讀不到只提示一次（同一個分頁）
let portalAutoErrShown = false;
async function portalApiSync({ quiet = false } = {}) {
  if (!canPortal()) return;
  const to = TODAY(), from = addDays(to, -PORTAL_DAYS);
  if (!quiet) toast(`正在從入口網站 API 讀總表 ${md(from)}～${md(to)}…`);
  let d; try { d = await exportApi('daily-summary', { from, to, prefix: portalPrefixes().join(',') }); }
  catch (e) { if (!quiet || !portalAutoErrShown) toast(`${quiet ? '入口網站自動同步失敗' : '讀不到總表'}：${exportErr(e)}${quiet ? '（可以到「入口網站同步」按「立即同步」再試）' : ''}`, true, 9000); if (quiet) portalAutoErrShown = true; return; }
  const N = v => Number(v) || 0, D = {}, ng = [], dm = {}; let dmHas = false, dmStatus = '';
  for (const day of d.days || []) {
    if (!isDate(day.date)) continue;
    const L = [], rows = day.rows || [];
    for (const r of rows) {
      const code = clean(r.productCode); if (!code) continue;
      // 當天生產＝總表的「實際生產」（actualProduction，2026-12-02 起 API 直接給）；舊版 API 沒有時：現貨入庫－包裝現貨增減（增減另外記）
      // 出貨＝實際揀貨＋需調貨（2026-12-04 起）：總表換盒時（例如 CK-30 → CK-30|綠盒|腰帶），組合品用「手動現貨」加進來、送出去的記在「需調貨」，
      // 總表的期末＝期初＋現貨入庫－實際揀貨－需調貨＋手動現貨，所以需調貨也要當成出貨扣
      const adj = N(r.stockAdj), prod = r.actualProduction != null ? N(r.actualProduction) : Math.max(0, clampQty(N(r.stockIn) - adj)), ship = clampQty(N(r.picked) + Math.max(0, N(r.shortage))), row = [code, String(r.productName || '').slice(0, 30), 0, ship, N(r.openStock), N(r.prodToStock), N(r.semiToStock), 0, adj, 0, 0, N(r.manualStock), 0, N(r.gapStock), prod];
      if (row.slice(3).some(v => v)) L.push(row);
      // 今天的需求分開（今日揀貨單用）：[出庫（寄門市）, 宅配今, 專屬宅配, 預1＋預2＋預3, 品名]
      if (day.date === to && r.demandOutbound !== undefined) { dmHas = true; const v = [N(r.demandOutbound), N(r.demandHomeToday), N(r.demandSpecial), N(r.demandHomeLater)]; if (v.some(Boolean)) dm[code.toUpperCase()] = [...v, String(r.productName || '').slice(0, 30)]; }
    }
    if (day.date === to) dmStatus = day.status || '';
    if (rows.some(r => r.gapStock == null)) ng.push(day.date);
    D[day.date] = L;
  }
  // 存今天的需求分開（settings 'demand'；數字有變才存）
  if (dmHas) { const o = FEStore.get('settings', 'demand') || {}; if (o.date !== to || o.status !== dmStatus || JSON.stringify(o.rows || {}) !== JSON.stringify(dm)) FEStore.save('settings', { id: 'demand', date: to, status: dmStatus, at: Date.now(), by: myName(), rows: dm }); }
  if (!Object.keys(D).length) { if (!quiet) toast('入口網站沒有回傳任何日期的總表', true); return; }
  const s = btoa(unescape(encodeURIComponent(JSON.stringify({ v: 6, t: to, d: D, ng, w: '' })))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  try { sessionStorage.setItem(PORTAL_PENDING, s); } catch (e) { if (!quiet) toast('瀏覽器不能暫存資料，請改用書籤', true); return; }
  applyPortalPending({ quiet });
  return true;
}
// 自動同步（2026-12-02 起不用到入口網站按書籤）：打開 App 後、之後每分鐘檢查一次，
// 距離上次同步（任何人、任何裝置，看 settings 'portal'.at）超過 PORTAL_AUTO_MIN 分鐘才用 API 讀總表最近 14 天
const PORTAL_AUTO_MIN = 30;
let portalAutoBusy = false;
async function portalAutoSync() {
  if (portalAutoBusy || portalApplying || !window.FEAuth || !FEAuth.user() || loading() || !canPortal()) return;
  const m = portalMeta(); if (m.at && Date.now() - m.at < PORTAL_AUTO_MIN * 60000) return;
  portalAutoBusy = true;
  try { await portalApiSync({ quiet: true }); } finally { portalAutoBusy = false; }
}
// 當作期初（重新開始，2026-11-26 起）：實盤的每一列記成總公司的期初庫存（入帳日＝盤點隔天；當天開始前的盤點＝當天），
// 起算日改成那天（書籤不會再帶入更早的日子），總表那天的期初現貨也不再帶入（避免重複）。要先清空那天以前的舊紀錄
async function auditOpening() {
  const sess = auditSession(); if (!sess || !can('produce')) return;
  if (sess.opening) return;
  const S = sess.phase === 'start' ? sess.date : addDays(sess.date, 1);
  const old = data.opening.filter(r => !String(r.id).startsWith('aud-open-') && r.entryDate <= S).length + data.movements.filter(r => r.date < S).length;
  const lines = auditSheet(sess).prods.flatMap(p => [...p.stock, ...p.semi]).filter(x => x.count !== null && x.count > 1e-7);
  if (!lines.length) { toast('還沒有填任何實盤數量', true); return; }
  const who = myName(), at = nowIso(); let n = 0;
  const recs = lines.map(x => ({ id: `aud-open-${sess.id}-${++n}`, type: 'opening', product: x.product, batch: x.pool === 'stock' ? (x.batch && x.batch !== '期初現貨' ? x.batch : auditAutoBatch(x.product, x.mfg || S)) : '—', manufactureDate: isDate(x.mfg) ? x.mfg : S, expiryDate: isDate(x.exp) ? x.exp : auditAutoExp(x.product, x.pool, isDate(x.mfg) ? x.mfg : S), entryDate: S, quantity: x.count, ...(x.pool === 'stock' ? { pool: 'stock' } : {}), note: `期初（${sess.date} 總公司盤點）`, seq: nextSeq(), by: who, at }));
  const q = sumQ(recs, r => r.quantity);
  if (!await modal({ title: '當作期初（重新開始）', ok: '當作期初', danger: true, html: `<p>這張盤點單的實盤記成總公司的<strong>期初庫存</strong>：${recs.length} 列、共 ${fmt(q)} 個，入帳日 <strong>${esc(S)}</strong>。</p><p>同時把入口網站同步的<strong>起算日改成 ${esc(S)}</strong>（書籤不會再帶入更早的日子），總表那天的「期初現貨」也不再帶入，避免重複。</p>${old ? `<p>${esc(S)} 以前的紀錄和那天的其他期初共 ${old} 筆<strong>不再算進庫存</strong>（資料留著不刪）。</p>` : ''}<p class="modal-note">之後可以按「取消當作期初」還原（起算日要另外改回）。</p>` })) return;
  act(() => { FEStore.saveMany('opening', recs); FEStore.save('settings', { ...portalMeta(), id: 'portal', syncFrom: S }); FEStore.save('audit', { ...sess, opening: true, appliedAt: Date.now(), appliedBy: who, ...stampEdit() }); toast(`已當作期初：${recs.length} 列、${fmt(q)} 個，起算日 ${S}`, false, 8000); });
}
async function auditOpeningUndo() {
  const sess = auditSession(); if (!sess || !can('produce') || !sess.opening) return;
  const ids = data.opening.filter(r => String(r.id).startsWith(`aud-open-${sess.id}-`)).map(r => r.id);
  if (!await modal({ title: '取消當作期初？', ok: '取消當作期初', danger: true, html: `<p>會刪掉這張盤點單記的 ${ids.length} 筆期初庫存。起算日不會自動改回，需要的話到「入口網站同步」的同步設定改。</p>` })) return;
  act(() => { if (ids.length) FEStore.removeMany('opening', ids); const { opening: _o, ...rest } = sess; FEStore.save('audit', { ...rest, appliedAt: '', appliedBy: '', ...stampEdit() }); toast('已取消當作期初'); });
}
// 批次校正：「分布不同（總數一樣）」的組，舊的減、對的加（當天最後；當天開始前的盤點記在前一天最後）
async function auditApply() {
  const sess = auditSession(); if (!sess || !can('produce')) return;
  const { prods } = auditSheet(sess), date = sess.phase === 'start' ? addDays(sess.date, -1) : sess.date, recs = [], who = myName(), at = nowIso();
  let n = data.movements.filter(r => String(r.id).startsWith(`aud-${sess.id}-`)).length;
  for (const p of prods) for (const [pool, g, list] of [['stock', p.gs, p.stock], ['semi', p.gm, p.semi]]) {
    if (!g || g.st !== 'dist') continue;
    for (const x of list) {
      const d = clampQty(x.count - x.book); if (Math.abs(d) < 1e-7) continue;
      const base = { id: `aud-${sess.id}-${++n}`, type: 'adjust', seq: nextSeq(), date, product: p.product, quantity: Math.abs(d), note: `盤點批次校正（${sess.date}）`, phase: 'close', ...(pool === 'stock' ? { pool: 'stock' } : {}), by: who, at };
      recs.push(d < 0 ? { ...base, dir: 'sub', fromMfg: pool === 'stock' ? '' : x.mfg, fromExp: x.exp, ...(pool === 'stock' && x.batch !== '期初現貨' ? { fromBatch: x.batch } : {}) }
        : { ...base, dir: 'add', manufactureDate: x.mfg || date, expiryDate: x.exp === NO_EXPIRY ? stockExpOn(date, (getProduct(p.product) || {}).shelfDays, date) : x.exp, ...(pool === 'stock' && x.batch !== '期初現貨' ? { batch: x.batch } : {}) });
    }
  }
  if (!recs.length) return;
  if (!await modal({ title: '批次校正', ok: '校正', html: `<p>會新增 ${recs.length} 筆增減紀錄（記在 ${esc(date)} 最後），讓帳上的批號／效期照實盤：</p><ul>${recs.map(r => `<li>${esc(productCodeOf(r.product))} ${r.pool === 'stock' ? '現貨' : '半成品'} ${r.dir === 'add' ? '＋' : '－'}${fmt(r.quantity)}　${esc(r.dir === 'add' ? (r.batch || '製 ' + r.manufactureDate) + '・效期 ' + r.expiryDate : (r.fromBatch || (r.fromMfg ? '製 ' + r.fromMfg : '')) + '・效期 ' + r.fromExp)}</li>`).join('')}</ul><p class="modal-note">每組總數不變，跟總表一致；之後可以按「取消這張的批次校正」還原。</p>` })) return;
  act(() => { FEStore.saveMany('moves', recs.map(recordBody)); FEStore.save('audit', { ...sess, appliedAt: Date.now(), appliedBy: who, ...stampEdit() }); toast(`已批次校正 ${recs.length} 筆，帳上已跟實盤一致`); });
}
async function auditUnapply() {
  const sess = auditSession(); if (!sess || !can('produce')) return;
  const ids = data.movements.filter(r => String(r.id).startsWith(`aud-${sess.id}-`)).map(r => r.id); if (!ids.length) return;
  if (!await modal({ title: '取消批次校正？', ok: '取消校正', danger: true, html: `<p>會刪掉這張盤點單做的 ${ids.length} 筆增減紀錄，帳上回到校正前。</p>` })) return;
  act(() => { FEStore.removeMany('moves', ids); FEStore.save('audit', { ...sess, appliedAt: '', appliedBy: '', ...stampEdit() }); toast('已取消批次校正'); });
}
function auditStatus(status) { const sess = auditSession(); if (!sess || !can('produce')) return; act(() => { FEStore.save('audit', { ...sess, status, ...stampEdit() }); toast(status === 'done' ? '盤點單已完成（不能再改實盤；要改請按「重新開啟」）' : '已重新開啟盤點單'); }); }
async function auditDelete() {
  const sess = auditSession(); if (!sess || !can('produce')) return;
  if (sess.opening) { toast('這張盤點單已經當作期初，請先按「取消當作期初」再刪除', true, 6000); return; }
  const cnts = data.audits.filter(r => r.type === 'count' && r.session === sess.id).map(r => r.id), corr = data.movements.filter(r => String(r.id).startsWith(`aud-${sess.id}-`)).length;
  if (!await modal({ title: '刪除這張盤點單？', ok: '刪除', danger: true, html: `<p>${esc(sess.date)}（${sess.phase === 'start' ? '當天開始前' : '當天結束'}）的盤點單與 ${cnts.length} 筆實盤數量會刪除，不能復原。</p>${corr ? `<p class="modal-note">這張做過的 ${corr} 筆批次校正不會刪掉；要還原請先按「取消這張的批次校正」。</p>` : ''}` })) return;
  act(() => { FEStore.removeMany('audit', [sess.id, ...cnts]); auditSel = ''; toast('已刪除盤點單'); });
}
function auditCsv() {
  const sess = auditSession(); if (!sess) return;
  const { prods } = auditSheet(sess), rows = [];
  for (const p of prods) for (const x of [...p.stock, ...p.semi]) { const g = x.pool === 'stock' ? p.gs : p.gm; rows.push([p.product, getUnit(p.product), x.pool === 'stock' ? '現貨' : '半成品', x.pool === 'stock' ? x.batch : '', x.batch === '期初現貨' ? '' : (x.mfg || ''), expShow(x.exp), x.book, x.count === null ? '' : x.count, x.count === null ? '' : clampQty(x.count - x.book), g ? AUDIT_ST[g.st][0] : '', x.added ? '實盤新增' : '', x.rec ? (x.rec.editBy || x.rec.by) : '']); }
  const content = '\ufeff' + [['產品', '單位', '類別', '批號', '製作日期', '有效日期', '帳上', '實盤', '差異', '這組狀態', '備註', '盤點人'], ...rows].map(r => r.map(csvEscape).join(',')).join('\r\n');
  downloadFile(`庫存盤點_${sess.date}_${sess.phase === 'start' ? '開始前' : '結束'}.csv`, content, 'text/csv;charset=utf-8', '盤點表 CSV 已下載');
}

/* ---------- 門市庫存（A11、京站、東橋，各一頁） ----------
   門市規則：門市的有效日期從「配送到門市（入貨）」那天開始算，入貨日＋門市保存天數（預設 15 天），跟工廠製作日期算出來的效期無關。
   門市人員登錄：入貨（批號選填；沒填就照總公司當天的出貨扣批「推定」）、銷售、報廢。資料存在 shop_YYYYMM，每筆入貨記下當時算好的有效日期（之後改規則不影響已入貨的）。
   銷售、報廢可指定批號；沒指定就從最早到期的扣（先到期先出）。已過期的不能銷售，只能報廢；不夠扣的列為缺口，不會變負庫存。 */
// take＝領取（系統調整明細表的「領取」：試吃、員工領用等，從門市庫存扣掉；跟報廢一樣，已過期的也能扣）
// loss＝盤虧（門市盤點的調整，照批號扣；批號不明的列 unk＝只扣批號不明的）；盤點多出來的記成入貨（aud＝哪張盤點單），畫面上叫「盤盈」
// short＝入庫少收（以入庫單為準：揀貨總表寄了、排單後 2 天內入庫單都沒收到，從門市入貨扣回；排在當天入貨之後、銷售之前）
// xout＝調出（門市之間調撥，2026-12-05 起：調整明細表門市倉庫的「出庫」，從寄出的門市扣；xto＝收到的門市）；
//   收到的門市記成入貨（xfrom＝哪間門市寄的、xout＝那筆調出的 id），畫面上叫「調入」，批號、可販售期照寄出那批貨
const SHOP_TYPES = { in: '入貨', sale: '銷售', waste: '報廢', take: '領取', loss: '盤虧', short: '入庫少收', xout: '調出' };
const shopTypeLabel = r => r.type === 'in' && r.xfrom ? `調入（${shopName(r.xfrom)}）` : r.type === 'xout' ? `調出${r.xto ? `（到${shopName(r.xto)}）` : ''}` : r.type === 'in' && r.first ? '期初（盤點）' : r.type === 'in' && r.aud ? '盤盈' : r.type === 'in' && r.pend ? '入貨（品項待確認）' : SHOP_TYPES[r.type];
const shopMode = Object.fromEntries(SHOPS.map(s => [s.id, 'all']));
// 晚班看隔天即期（2026-12-21 起，v111）：按了這間門市的天數才照明天算；重新整理就回到照今天算
const shopNextDay = Object.fromEntries(SHOPS.map(s => [s.id, false]));
const shopName = id => (SHOPS.find(s => s.id === id) || {}).name || id;
// 門市的可販售天數與提醒日存在 settings 'sell'（見 sellRule）；舊的 settings 'shop' 已不用
// 門市：出庫日（＝排單日＝入貨紀錄的日期）算第 1 天，最後可販售日＝出庫日＋可販售天數－1（依產品類別；規則改了，已入貨的也跟著重算）
const shopExpiryFor = (product, date) => sellEnd(product, date);
// sellFrom＝可販售期的第 1 天（盤盈的入貨：照原本那批貨的入貨日，或保守用批號的製造日期）；沒有就是入貨日
const shopExp = r => shopExpiryFor(r.product, r.sellFrom || r.date);
const cleanBatch = v => clean(v).toUpperCase().replace(/\s+/g, '').slice(0, 30);
// 訂單單號（OO20261116006、WB00160088833；揀貨總表的「-20261111」日期尾巴去掉）
const ORDER_RE = /^[A-Z]{1,4}\d{5,20}$/;
const orderNo = v => { const t = clean(v).toUpperCase().split('-')[0]; return ORDER_RE.test(t) ? t : ''; };
function sanitizeShop(r) {
  if (!r || typeof r !== 'object' || !r.id || !SHOPS.some(s => s.id === r.shop) || !SHOP_TYPES[r.type] || !isDate(r.date)) return null;
  const q = Number(r.quantity), product = clean(r.product);
  if (!product || !(q > 0) || !Number.isFinite(q)) return null;
  const x = { id: String(r.id), seq: Number(r.seq) || 0, shop: r.shop, type: r.type, date: r.date, product, quantity: q, batch: cleanBatch(r.batch), note: clean(r.note), by: clean(r.by), at: r.at || '', ...(r.editBy ? { editBy: clean(r.editBy), editAt: r.editAt || '' } : {}) };
  if (r.aud) x.aud = clean(r.aud).slice(0, 40);
  if (r.phase === 'open' || r.phase === 'close') x.phase = r.phase;
  if (r.type === 'in' && isDate(r.sellFrom) && r.sellFrom <= r.date) x.sellFrom = r.sellFrom;
  if (r.type === 'in' && r.pend) x.pend = true;
  if (r.type === 'in' && isDate(r.rday)) x.rday = r.rday; // 補記（adj-in-）是哪天的入庫單（2026-12-08 起）
  if (r.type === 'in' && r.first) x.first = true; // 期初（門市盤點歸零重來） // 品項待確認（入庫單多收、揀貨總表找不到品名）
  if (r.type === 'loss' && r.unk) x.unk = true;
  if (r.type === 'in' && SHOPS.some(y => y.id === r.xfrom) && r.xfrom !== r.shop) { x.xfrom = r.xfrom; if (r.xout) x.xout = String(r.xout).slice(0, 120); }
  if (r.type === 'xout') { if (SHOPS.some(y => y.id === r.xto)) x.xto = r.xto; if (isDate(r.xtoDate)) x.xtoDate = r.xtoDate; if (r.xdoc) x.xdoc = clean(r.xdoc).slice(0, 40); if (r.xinDoc) x.xinDoc = clean(r.xinDoc).slice(0, 40); }
  if (r.type === 'in') {
    x.expiryDate = isDate(r.expiryDate) ? r.expiryDate : ''; if (isDate(r.fromDate)) x.fromDate = r.fromDate;
    // scan：門市確認的批號數量 { 批號: 數量 }（按「確認」或點選正確的批號）
    if (r.scan && typeof r.scan === 'object') { const sc = {}; for (const [b, v] of Object.entries(r.scan).slice(0, 30)) { const k = cleanBatch(b), n = Number(v); if (k && n > 0 && n < 1e7) sc[k] = clampQty((sc[k] || 0) + n); } if (Object.keys(sc).length) x.scan = sc; }
    // orders：組合品是哪幾張訂單寄來的 { 訂單單號: 數量 }（揀貨總表帶入；空物件＝新版帶入、但沒有訂單）
    if (r.orders && typeof r.orders === 'object') { const od = {}; for (const [k, v] of Object.entries(r.orders).slice(0, 500)) { const n = Number(v); if (ORDER_RE.test(k) && n > 0 && n < 1e7) od[k] = clampQty((od[k] || 0) + n); } x.orders = od; }
  } else if (r.pref && typeof r.pref === 'object') {
    // pref：匯入的 POS 銷售明細上的批號 { 批號: 數量 }（門市帳先扣這些批號，不夠才先到期先扣）
    const pf = {}; for (const [b, v] of Object.entries(r.pref).slice(0, 30)) { const k = cleanBatch(b), n = Number(v); if (k && n > 0 && n < 1e7) pf[k] = clampQty((pf[k] || 0) + n); } if (Object.keys(pf).length) x.pref = pf;
  }
  return x;
}
// 重放一間門市的紀錄：同一天先入貨再扣；回傳 lots（每筆入貨的剩餘量）與 outs（每筆銷售／報廢扣了哪些批號、缺多少）
// 門市帳起算日＝三家門市第一筆入貨的日子（目前 2026-11-17）；這天以前的銷售／報廢／領取不扣
// 門市盤點「歸零重來」（2026-11-24 起）：那間門市最近一次套用歸零的盤點單；cut＝當天結束的盤點＝盤點日、當天開始前＝前一天。
// cut（含）以前的門市紀錄全部不算（期初＝那張盤點單的實盤），之後照常記；盤點後才入庫的貨照入庫日記成入貨（見系統報表匯入）
let shopResetMemo = { data: null, m: new Map() };
function shopReset(sid) {
  if (shopResetMemo.data !== data) {
    const m = new Map(); for (const x of data.audits) if (x.type === 'session' && x.shop && x.reset) { const o = m.get(x.shop); if (!o || x.date > o.date || (x.date === o.date && x.seq > o.seq)) m.set(x.shop, x); }
    shopResetMemo = { data, m: new Map([...m].map(([k, x]) => [k, { id: x.id, date: x.date, phase: x.phase, cut: x.phase === 'start' ? addDays(x.date, -1) : x.date }])) };
  }
  return shopResetMemo.m.get(sid) || null;
}
let shopStartMemo = { data: null, v: '' };
const shopStartDate = () => { if (shopStartMemo.data !== data) shopStartMemo = { data, v: data.shops.filter(r => r.type === 'in' && !r.aud).map(r => r.date).sort()[0] || '' }; return shopStartMemo.v; };
// 同一天的順序：當天開始前的盤點調整 → 入貨 → 銷售／報廢／領取 → 當天最後的盤點調整。planIn：批號推定（預設照 list 算）
const shopRank = r => r.phase === 'open' ? -1 : r.phase === 'close' ? 2 : r.type === 'in' ? 0 : r.type === 'short' ? 0.5 : 1;
function shopLedger(shop, list = data.shops, planIn = null) {
  const recs = list.filter(r => r.shop === shop).sort((a, b) => cmp(a.date, b.date) || shopRank(a) - shopRank(b) || a.seq - b.seq);
  const lots = [], outs = new Map(), plan = planIn || shopBatchPlan(list), start = shopStartDate(), pfx = portalPrefixes(), rs = shopReset(shop);
  for (const r of recs) {
    // 盤點歸零重來：cut（含）以前的紀錄都不算（期初＝那張盤點單的實盤）
    if (rs && r.date <= rs.cut && r.aud !== rs.id) { if (r.type !== 'in') outs.set(r.id, { done: 0, short: 0, parts: [], before: true, reset: true }); continue; }
    if (r.type === 'in') {
      // 門市確認過的（填批號、按確認、點選）＋沒確認的照總公司出貨扣批推定（可能拆成好幾個批號）
      const parts = plan.get(r.id) || [{ batch: '', qty: r.quantity, unknown: true }];
      parts.forEach((p, k) => lots.push({ id: `${r.id}#${k}`, recId: r.id, product: r.product, batch: p.batch || '', guess: !p.confirmed, opening: !!p.opening, inf: !!p.inferred, fix: p.posfix || '', expiry: p.expiry || shopExp(r), date: r.date, qty: p.qty, left: p.qty }));
      continue;
    }
    // 門市帳起算日（第一筆入貨那天）以前的銷售／報廢／領取不扣：那時門市帳還沒開始，架上的貨沒有建檔（2026-11-23 起）
    if (start && r.date < start) { outs.set(r.id, { done: 0, short: 0, parts: [], before: true }); continue; }
    // 不在同步範圍的商品（蛋捲、費雪、蠟燭…，之前匯進來的）不扣：門市入貨本來就不帶這些
    if (!pfx.includes(codePrefix(productCodeOf(r.product)))) { outs.set(r.id, { done: 0, short: 0, parts: [], untracked: true }); continue; }
    let need = r.quantity; const parts = [];
    // 先扣同一個商品，不夠再扣同一個品號第一段的其他商品（2026-11-23 起）：6原 和 6原|烙印、方原 和 方原|貓掌烙 是同一個蛋糕，
    // POS 常刷一般品賣組合品，門市也會拿一般品現場加烙印
    const ok = l => l.left > 0 && l.date <= r.date && (!r.batch || l.batch === r.batch) && (!r.unk || !l.batch) && (r.type !== 'sale' || l.expiry >= r.date);
    const fefo = (a, b) => cmp(a.expiry, b.expiry) || cmp(a.date, b.date), base = baseCode(r.product);
    const cand = [...lots.filter(l => l.product === r.product && ok(l)).sort(fefo), ...lots.filter(l => l.product !== r.product && baseCode(l.product) === base && ok(l)).sort(fefo)];
    const take = (l, want) => { const q = clampQty(Math.min(l.left, want)); if (q <= 0) return 0; l.left = clampQty(l.left - q); need = clampQty(need - q); const x = parts.find(y => y.batch === l.batch && y.expiry === l.expiry && y.date === l.date); if (x) x.q = clampQty(x.q + q); else parts.push({ batch: l.batch, expiry: l.expiry, q, date: l.date }); return q; };
    // 匯入的 POS 銷售明細有批號（r.pref { 批號: 數量 }）：先扣那個批號，不夠或門市沒有那個批號才照先到期先扣（不會因為批號對不上就變缺口）
    // 2026-12-07（v99）改成先分商品再看批號：之前先找批號，一般品會扣到同批號的組合品（京站 12/06 小原賣 15 個，扣到小原|Hello Kitty 5 個）。
    // 但同一個商品扣不到那個批號時，會在同商品先到期先扣，POS 批號在別的商品（一般品／烙印／組合品）就扣錯批號，舊批號一直留著
    // （12/07 閉店東橋 9 個、A11 9 個批號對不上 POS，A11 還留著 2 個過期的 CK-01）。
    // 2026-12-08（v102）起：① 同一個商品的 POS 批號 ② 同一個品號第一段其他商品的 POS 批號：扣那個批號（POS 賣出的就是那個蛋糕），
    // 同一個商品剩的（先到期）改掛到那個商品（moved），兩個商品的數量都不變（組合品不會被一般品扣少）③ 都沒有才先到期先扣（同商品 → 其他商品）
    const pl = r.pref && !r.batch ? Object.entries(r.pref).map(([b, pq]) => [b, clampQty(Number(pq) || 0)]) : [];
    const same = cand.filter(l => l.product === r.product), other = cand.filter(l => l.product !== r.product);
    for (const p of pl) for (const l of same) { if (p[1] <= 0 || need <= 0) break; if (l.batch === p[0]) p[1] = clampQty(p[1] - take(l, Math.min(p[1], need))); }
    for (const p of pl) for (const l2 of other) {
      if (p[1] <= 0 || need <= 0) break; if (l2.batch !== p[0] || !(l2.left > 0)) continue;
      let q = take(l2, Math.min(p[1], need)); p[1] = clampQty(p[1] - q);
      for (const l1 of same) { if (q <= 1e-7) break; const t = clampQty(Math.min(q, l1.left)); if (t <= 0) continue; l1.left = clampQty(l1.left - t); q = clampQty(q - t); lots.push({ ...l1, id: `${l1.id}>${lots.length}`, product: l2.product, qty: t, left: t, moved: l1.product }); }
    }
    for (const arr of [same, other]) for (const l of arr) { if (need <= 0) break; take(l, need); }
    outs.set(r.id, { done: clampQty(r.quantity - need), short: need, parts });
  }
  return { lots, outs };
}
const shopPartsText = parts => parts.map(p => `${p.batch || '批號不明'}（可販售到 ${md(p.expiry)}）×${fmt(p.q)}`).join('、');
/* ---------- 門市入貨的推定批號 ----------
   入貨沒填批號時：從總公司「轉出日」（預設＝入貨日）這個品號的實際揀貨扣到的批號裡，照效期最早的先分給門市
   （出貨扣批本來就是先到期先出，所以門市拿到的就是那天出去的批）。同一天好幾間門市照 A11 → 京站 → 東橋 的順序分。
   有匯入那天的交易明細時，先扣掉總公司出給客人的批號（明細上的），只從剩下的分給門市（2026-11-20 起）。
   批號：現貨用那批的批號；直接從半成品出的貨用出貨當天的批號；期初現貨沒有批號資料（標「期初現貨」）。
   有填批號（門市人員更正過）的入貨先佔掉那個批號的量，剩下的才分給推定的；分不夠的標「批號不明」。
   門市到期日一律＝入貨日＋門市保存天數，跟批號無關，所以就算批號推錯，剩幾天還是對的。 */
const shopFrom = r => isDate(r.fromDate) ? r.fromDate : r.date;
// 總公司某天可以分給門市的批號（依品號第一段，例如 CK-01 6原 和 CK-01|YB-86 6原|天蠍烙 同一組，批號本來就一樣）：
// 那天出貨扣到的批號，扣掉照交易明細（總公司出給客人）扣的部分（a.tx），剩下的就是寄門市（和試吃等）的；
// 交易明細只有品號第一段、分不出一般品和組合品，所以剩下的也照第一段一起分。沒有匯入那天交易明細時＝那天出貨扣到的全部批號
function hqShipBatches(ledger) {
  const m = new Map();
  for (const r of data.movements) {
    if (r.type !== 'shipment') continue;
    const s = ledger.shipments.get(r.id); if (!s) continue;
    const k = r.date + '|' + baseCode(r.product), list = m.get(k) || [];
    for (const a of s.allocations) {
      if (a.tx) continue;
      const opening = a.expiryDate === NO_EXPIRY, batch = opening ? '' : (a.batch && a.batch !== '—' ? a.batch : makeBatch(r.product, r.date) || '');
      const x = list.find(p => p.batch === batch && p.opening === opening);
      if (x) { x.qty = clampQty(x.qty + a.quantity); if (a.expiryDate < x.exp) x.exp = a.expiryDate; } else list.push({ batch, exp: a.expiryDate, qty: a.quantity, used: 0, opening });
    }
    m.set(k, list);
  }
  // 調整明細表（新格式有批號欄）總公司那天「出庫」的批號＝實際寄門市的批號：放在最前面先分（pri 0），出貨扣批推定的（含期初現貨）只補不夠的部分
  for (const mk of FEStore.list('settings')) {
    if (!/^sys-\d{4}-\d{2}-\d{2}$/.test(mk.id) || !mk.hqOutB) continue;
    for (const [c, bs] of Object.entries(mk.hqOutB)) {
      const k = mk.date + '|' + c, p = matchProductCell(c), shelf = p ? p.shelfDays : data.settings.defaultShelf;
      const top = Object.entries(bs).filter(([, q]) => q > 0).map(([batch, q]) => { const d = batchDate(batch); return { batch, exp: d ? stockExpOn(d, shelf, d) : '', qty: clampQty(q), used: 0, opening: false, pri: 0, out: true }; });
      m.set(k, [...top, ...(m.get(k) || []).map(x => ({ ...x, pri: 1 }))]);
    }
  }
  for (const list of m.values()) list.sort((a, b) => (a.pri || 0) - (b.pri || 0) || (a.opening ? 0 : 1) - (b.opening ? 0 : 1) || cmp(a.exp, b.exp) || cmp(a.batch, b.batch));
  return m;
}
// 門市入庫單上的批號（2026-12-04 起調整明細表有批號欄）：照 recvMatch 的順序（入庫日前 2 天到當天、先補最早還沒收齊的排單；還多的再補晚到的），
// 算出每天排單（每個品號第一段）實際收到哪些批號 → Map('排單日|品號' → { 批號: 數量 })。盤點歸零日（含）以前的、期初、補記的不算
let recvBatchMemo = { data: null, m: new Map() };
function shopRecvBatches(sid) {
  if (recvBatchMemo.data !== data) recvBatchMemo = { data, m: new Map() };
  if (recvBatchMemo.m.has(sid)) return recvBatchMemo.m.get(sid);
  const rs = shopReset(sid), cut = rs ? rs.cut : '', need = {}, out = new Map();
  for (const r of data.shops) { if (r.shop !== sid || r.type !== 'in' || r.aud || r.first || r.xfrom || String(r.id).startsWith('adj-in-') || (cut && r.date <= cut)) continue; const c = baseCode(r.product), m = need[r.date] = need[r.date] || {}; m[c] = clampQty((m[c] || 0) + r.quantity); }
  const marks = FEStore.list('settings').filter(mk => /^sys-\d{4}-\d{2}-\d{2}$/.test(mk.id) && mk.recv && mk.recv[sid] && !(cut && mk.date <= cut)).sort((a, b) => cmp(a.date, b.date));
  for (const mk of marks) {
    const d = mk.date, rb = (mk.recvB && mk.recvB[sid]) || {};
    for (const [c, q0] of Object.entries(mk.recv[sid])) {
      // 有批號的照批號日期先舊後新，沒有批號的部分放最後（只佔排單、不記批號）
      const bs = Object.entries(rb[c] || {}).sort((a, b) => cmp(batchDate(a[0]) || a[0], batchDate(b[0]) || b[0])), known = sumQ(bs, x => x[1]);
      const parts = [...bs.map(([b, q]) => ({ b, q: Number(q) || 0 })), ...(q0 - known > 1e-7 ? [{ b: '', q: clampQty(q0 - known) }] : [])];
      for (const ps of [[addDays(d, -2), addDays(d, -1), d], recvLateDays(d)]) for (const pt of parts) for (const p of ps) {
        if (pt.q <= 1e-7) break; const n = (need[p] && need[p][c]) || 0; if (n <= 1e-7) continue;
        const t = clampQty(Math.min(n, pt.q)); need[p][c] = clampQty(n - t); pt.q = clampQty(pt.q - t);
        if (pt.b) { const k = p + '|' + c, o = out.get(k) || {}; o[pt.b] = clampQty((o[pt.b] || 0) + t); out.set(k, o); }
      }
    }
  }
  recvBatchMemo.m.set(sid, out); return out;
}
// 門市已確認的批號數量：r.batch（整筆都是這個批號）或 r.scan（按確認、點選確認的 { 批號: 數量 }），最多到入貨數量
function shopConfirmed(r) {
  if (r.type !== 'in') return {};
  if (r.batch) return { [r.batch]: r.quantity };
  const o = {}; let left = r.quantity;
  for (const [b, q] of Object.entries(r.scan || {})) { const v = clampQty(Math.min(Number(q) || 0, left)); if (v > 0) { o[b] = clampQty((o[b] || 0) + v); left = clampQty(left - v); } }
  return o;
}
const shopConfirmedQ = r => sumQ(Object.values(shopConfirmed(r)), v => v);
let shopPlanMemo = null;
let posFixMode = null; // 門市批號校正：null＝照存的；'off'＝不套用（重算用）；{ 門市: { date, recs } }＝預覽
function shopBatchPlan(list = data.shops) {
  if (list === data.shops && posFixMode === null && shopPlanMemo && shopPlanMemo.data === data) return shopPlanMemo.plan;
  const pools = hqShipBatches(calculateLedger()), plan = new Map(), order = r => SHOPS.findIndex(s => s.id === r.shop);
  for (const r of list) if (r.type === 'in' && (r.aud || String(r.id).startsWith('adj-in-'))) { const parts = Object.entries(shopConfirmed(r)).map(([batch, qty]) => ({ batch, qty, confirmed: true, aud: true })), left = clampQty(r.quantity - sumQ(parts, x => x.qty)); if (left > 1e-7) parts.push({ batch: '', qty: left, unknown: true, aud: true }); plan.set(r.id, parts); }
  const ins = list.filter(r => r.type === 'in' && !r.aud && !r.xfrom && !String(r.id).startsWith('adj-in-')).sort((a, b) => cmp(shopFrom(a), shopFrom(b)) || order(a) - order(b) || a.seq - b.seq);
  const poolOf = r => pools.get(shopFrom(r) + '|' + baseCode(r.product)) || [];
  const take = (p, need) => { const q = clampQty(Math.min(need, p.qty - p.used)); if (q > 1e-7) p.used = clampQty(p.used + q); return q > 1e-7 ? q : 0; };
  // 入庫單上的批號（門市實際收到的）：分給那天那個品號第一段的入貨（先扣掉門市自己確認的），當成確認過的批號
  const recvConf = new Map(), byGrp = new Map();
  for (const r of ins) { const k = r.shop + '|' + r.date + '|' + baseCode(r.product); byGrp.set(k, [...(byGrp.get(k) || []), r]); }
  for (const [k, rs] of byGrp) {
    const [sid, d, c] = k.split('|'), got = shopRecvBatches(sid).get(d + '|' + c); if (!got) continue;
    const avail = { ...got }; for (const r of rs) for (const [b, q] of Object.entries(shopConfirmed(r))) if (avail[b]) avail[b] = clampQty(Math.max(0, avail[b] - q));
    const order = Object.keys(avail).sort((a, b) => cmp(batchDate(a) || a, batchDate(b) || b));
    for (const r of [...rs].sort((a, b) => a.seq - b.seq)) {
      let room = clampQty(r.quantity - shopConfirmedQ(r)); const o = {};
      for (const b of order) { if (room <= 1e-7) break; const t = clampQty(Math.min(room, avail[b] || 0)); if (t <= 1e-7) continue; o[b] = t; avail[b] = clampQty(avail[b] - t); room = clampQty(room - t); }
      if (Object.keys(o).length) recvConf.set(r.id, o);
    }
  }
  // 先扣掉門市確認過的批號（其他門市推定時就不會再分到）
  const conf = new Map(ins.map(r => { const o = { ...shopConfirmed(r) }; for (const [b, q] of Object.entries(recvConf.get(r.id) || {})) o[b] = clampQty((o[b] || 0) + q); return [r.id, o]; }));
  for (const r of ins) for (const [b, q] of Object.entries(conf.get(r.id))) { let need = q; for (const p of poolOf(r)) { if (need <= 1e-7) break; if (p.batch === b) need = clampQty(need - take(p, need)); } }
  for (const r of ins) {
    const c = conf.get(r.id), rc = recvConf.get(r.id) || {}, parts = Object.entries(c).map(([batch, qty]) => ({ batch, qty, confirmed: true, ...(rc[batch] ? { recv: true } : {}) }));
    let need = clampQty(r.quantity - sumQ(parts, p => p.qty));
    for (const p of poolOf(r)) {
      if (need <= 1e-7) break;
      const q = take(p, need); if (!q) continue; need = clampQty(need - q);
      const x = parts.find(y => !y.confirmed && y.batch === p.batch && !!y.opening === p.opening); if (x) x.qty = clampQty(x.qty + q); else parts.push({ batch: p.batch, qty: q, factoryExp: p.exp, opening: p.opening });
    }
    if (need > 1e-7) parts.push({ batch: '', qty: need, unknown: true });
    // 總公司那天寄門市的（扣掉交易明細客人的之後）這個品號只有一個批號：門市拿到的一定是這個，自動確認（門市不用再按）；出了好幾個批號才要門市確認
    const pool = poolOf(r), top = pool.filter(p => p.pri === 0), shipped = [...new Set((top.length ? top : pool).map(p => p.opening ? '期初現貨' : p.batch))];
    if (shipped.length === 1 && shipped[0] && shipped[0] !== '期初現貨') for (const p of parts) if (!p.confirmed && !p.unknown && p.batch === shipped[0]) { p.confirmed = true; p.auto = true; }
    plan.set(r.id, parts);
  }
  applyPosFix(list, plan);
  inferOpeningBatches(list, plan);
  shopXferPlan(list, plan);
  if (list === data.shops && posFixMode === null) shopPlanMemo = { data, plan };
  return plan;
}
/* 門市之間調撥的調入（2026-12-05 起）：批號照寄出門市那筆調出實際扣到的批號（調出單上有批號＝確認，沒有＝推定），
   可販售期照寄出門市那批貨的（不從調入日重算）。調入單上有批號的照調入單（確認）。照日期先後算（寄出門市更早的調入先算好） */
function shopXferPlan(list, plan) {
  const xs = list.filter(r => r.type === 'in' && r.xfrom).sort((a, b) => cmp(a.date, b.date) || a.seq - b.seq); if (!xs.length) return;
  const byId = new Map(list.map(r => [r.id, r])), pools = new Map();
  for (const r of xs) {
    const o = byId.get(r.xout), pf = (o && o.pref) || {}, parts = [];
    if (o && !pools.has(o.id)) { const x = shopLedger(o.shop, list, plan).outs.get(o.id); pools.set(o.id, ((x && x.parts) || []).map(p => ({ ...p }))); }
    const pool = o ? pools.get(o.id) : [];
    // match：只拿這個批號；label：記成這個批號（調入單上的批號跟寄出門市帳上扣的不一樣時，批號照調入單、可販售期照寄出那批）
    const takeP = (want, match, label) => { let q = want; for (const p of pool) { if (q <= 1e-7) break; if (p.q <= 1e-7 || (match && p.batch !== match)) continue; const t = clampQty(Math.min(q, p.q)), b = label || p.batch; p.q = clampQty(p.q - t); q = clampQty(q - t); parts.push({ batch: b, qty: t, expiry: p.expiry, xfer: true, ...(label || (b && pf[b]) ? { confirmed: true } : !b ? { unknown: true } : {}) }); } return clampQty(want - q); };
    let need = r.quantity;
    for (const [b, q] of Object.entries(shopConfirmed(r))) { const w = clampQty(Math.min(q, need)); let t = takeP(w, b, b); if (w - t > 1e-7) t = clampQty(t + takeP(clampQty(w - t), '', b)); if (w - t > 1e-7) parts.push({ batch: b, qty: clampQty(w - t), confirmed: true }); need = clampQty(need - w); }
    if (need > 1e-7) need = clampQty(need - takeP(need, '', ''));
    if (need > 1e-7) parts.push({ batch: '', qty: need, unknown: true });
    plan.set(r.id, parts);
  }
}
/* ---------- 門市批號校正：POS 批號庫存表（2026-12-06 起） ----------
   門市入貨沒有批號的（12/01、12/02 的調整明細表還沒有批號欄，App 照總公司出貨推定），用 POS 匯出的「批號庫存表」
   （那天閉店、三家門市都上傳完報表之後匯出）校正。每間門市每個品號：
   POS 剩的批號＋POS 賣出／領取／耗損／調出記的批號－盤點歸零的期初－確認過的入貨（入庫單的批號、總公司那天只出一個批號、門市確認的、調入）
   ＝推定的入貨實際是哪些批號。分回推定的入貨時：批號日期不能晚於出庫日（對得起出庫日），原本推定對的先留著，其他照舊批號先給早出庫的；
   數量、入貨日、可販售期都不變。還沒在 POS 入庫的（排單對入庫單沒收齊）不算；配不進去的維持推定。
   存在 settings posfix-門市（每筆入貨：[數量, 確認的量, [[批號, 數量, 種類]]]，種類 1＝照批號庫存表、0＝推定、2＝期初推定、3＝期初現貨）。
   重新上傳會整份重算（不疊在舊的校正上）；之後入庫單有批號、確認的量變了的那筆就照入庫單，不套用 */
const posFixStored = () => { const o = {}; for (const s of SHOPS) { const r = FEStore.get('settings', 'posfix-' + s.id); if (r && r.recs) o[s.id] = r; } return Object.keys(o).length ? o : null; };
function applyPosFix(list, plan) {
  if (posFixMode === 'off') return;
  const all = posFixMode || posFixStored(); if (!all) return;
  const byId = new Map(list.map(r => [r.id, r]));
  for (const fx of Object.values(all)) for (const [id, v] of Object.entries(fx.recs || {})) {
    const r = byId.get(id), cur = plan.get(id); if (!r || !cur || !Array.isArray(v) || !Array.isArray(v[2])) continue;
    const [q, cq, es] = v, conf = cur.filter(p => p.confirmed);
    if (Math.abs(r.quantity - q) > 1e-7 || Math.abs(sumQ(conf, p => p.qty) - cq) > 1e-7) continue;
    plan.set(id, [...conf, ...es.map(([batch, qty, k]) => k === 1 ? { batch, qty, confirmed: true, posfix: fx.date } : k === 3 ? { batch: '', qty, opening: true } : { batch, qty, ...(k === 2 ? { inferred: true } : {}), ...(!batch ? { unknown: true } : {}) })]);
  }
}
function posFixParse(text) {
  const rows = splitTable(text); let hi = -1, col = {};
  for (let i = 0; i < Math.min(rows.length, 8) && hi < 0; i++) {
    const f = re => rows[i].findIndex(c => re.test(c)), code = f(/^品號/), batch = f(/^批號/), wh = f(/倉庫/), qty = f(/^數量/);
    if (code >= 0 && batch >= 0 && wh >= 0 && qty >= 0) hi = i, col = { code, batch, wh, qty, date: f(/^日期/) };
  }
  if (hi < 0) throw Error('找不到批號庫存表的標題列（要有品號、批號、倉庫、數量）');
  const pf = portalPrefixes(), out = [], whs = new Map(); let maxD = '';
  for (const cells of rows.slice(hi + 1)) {
    const w = clean(cells[col.wh]), sh = SHOPS.find(y => w === y.pos || w.includes(y.name)); if (!sh) continue;
    const code = baseCode(clean(cells[col.code]).toUpperCase()); if (!code || !pf.includes(codePrefix(code))) continue;
    const q = numCell(cells[col.qty]); if (!Number.isFinite(q) || Math.abs(q) < 1e-9) continue;
    const d = col.date >= 0 ? parseCellDate(cells[col.date]) : ''; if (d > maxD) maxD = d;
    whs.set(sh.id, w); out.push({ sid: sh.id, code, batch: clean(cells[col.batch]).toUpperCase(), q, d });
  }
  if (!out.length) throw Error(`這份表裡沒有${SHOPS.map(y => y.name).join('、')}的乳酪蛋糕類（${pf.join('、')}）`);
  return { rows: out, whs, maxD };
}
function posFixCompute(P, D) {
  const keep = posFixMode; let plan; posFixMode = 'off'; try { plan = shopBatchPlan(data.shops); } finally { posFixMode = keep; }
  const pf = portalPrefixes(), start = shopStartDate(), shops = [];
  const add = (o, c, b, q) => { const m = o[c] = o[c] || {}; m[b] = clampQty((m[b] || 0) + q); };
  for (const S of SHOPS) {
    const sid = S.id, end = {}; for (const x of P.rows) if (x.sid === sid) add(end, x.code, x.batch, x.q);
    if (!Object.keys(end).length) continue;
    const rs = shopReset(sid), recs = data.shops.filter(r => r.shop === sid && r.date <= D && !(rs && r.date <= rs.cut && r.aud !== rs.id));
    // 還沒在 POS 入庫的：排單對入庫單（入庫單只算到這天）沒收齊的量，從那天那個品號的入貨扣掉（先扣推定的）
    const picks = {}, grp = new Map(), recvs = {};
    for (const r of recs) { if (r.type !== 'in' || r.aud || r.first || r.xfrom || String(r.id).startsWith('adj-in-')) continue; const c = baseCode(r.product), m = picks[r.date] = picks[r.date] || {}; m[c] = clampQty((m[c] || 0) + r.quantity); const k = r.date + '|' + c; grp.set(k, [...(grp.get(k) || []), r]); }
    for (const mk of FEStore.list('settings')) if (/^sys-\d{4}-\d{2}-\d{2}$/.test(mk.id) && mk.date <= D && mk.recv && mk.recv[sid] && !(rs && mk.date <= rs.cut)) recvs[mk.date] = mk.recv[sid];
    const need0 = recvMatch(picks, recvs).need, exq = new Map(); let unrecv = 0;
    for (const [k, rsG] of grp) {
      const [d, c] = k.split('|'); let u = (need0[d] && need0[d][c]) || 0; if (u <= 1e-7) continue; unrecv = clampQty(unrecv + u);
      for (const sure of [false, true]) for (const r of [...rsG].sort((a, b) => b.seq - a.seq)) for (const p of plan.get(r.id) || []) { if (u <= 1e-7) break; if (!!p.confirmed !== sure) continue; const t = clampQty(Math.min(u, p.qty - (exq.get(p) || 0))); if (t > 1e-7) { exq.set(p, clampQty((exq.get(p) || 0) + t)); u = clampQty(u - t); } }
    }
    const st = {}, fin = {}, outB = {}, unk = {}, slots = {};
    for (const r of recs) {
      const c = baseCode(r.product); if (!pf.includes(codePrefix(c))) continue;
      if (r.type === 'in') {
        const parts = plan.get(r.id) || [{ batch: '', qty: r.quantity }];
        if (r.aud || r.first) { for (const p of parts) add(st, c, p.batch || '?', p.qty); continue; }
        const mine = !r.xfrom && !String(r.id).startsWith('adj-in-') && !parts.some(p => exq.get(p) > 1e-7) && parts.some(p => !p.confirmed);
        for (const p of parts) { const q = clampQty(p.qty - (exq.get(p) || 0)); if (q <= 1e-7) continue; if (mine && !p.confirmed) (slots[c] = slots[c] || []).push({ r, d: shopFrom(r), b: p.batch || '', q, k: p.inferred ? 2 : !p.batch && p.opening ? 3 : 0 }); else add(fin, c, p.batch || '?', q); }
        continue;
      }
      if (r.type === 'short' || (start && r.date < start)) continue; // 入庫少收＝App 自己扣的（POS 沒有入庫），上面已經當成沒入庫
      const bs = r.batch ? { [r.batch]: r.quantity } : (r.pref || {}); let left = r.quantity;
      for (const [b, q0] of Object.entries(bs)) { const q = clampQty(Math.min(Number(q0) || 0, left)); if (q > 1e-7) { add(outB, c, b, q); left = clampQty(left - q); } }
      if (left > 1e-7) unk[c] = clampQty((unk[c] || 0) + left);
    }
    const res = { sid, name: S.name, wh: P.whs.get(sid) || S.name, scope: 0, same: 0, chg: 0, unpl: 0, sameDay: 0, unrecv, recs: {}, changes: [], unplaced: [], leftover: [], neg: [], unk: [] }, recE = new Map();
    for (const c of Object.keys(slots).sort()) {
      const ss = slots[c], need = {}, g = (o, b) => (o[c] && o[c][b]) || 0;
      for (const b of new Set([...Object.keys(end[c] || {}), ...Object.keys(outB[c] || {}), ...Object.keys(st[c] || {}), ...Object.keys(fin[c] || {})])) {
        if (!b || b === '?') continue; const n = clampQty(g(end, b) + g(outB, b) - g(st, b) - g(fin, b));
        if (n > 1e-7) need[b] = n; else if (n < -1e-7) res.neg.push({ c, b, q: -n });
      }
      if (unk[c]) res.unk.push({ c, q: unk[c] });
      const run = keepFirst => {
        const nd = { ...need }, xs = ss.map(s => ({ s, got: [], left: s.q })), ok = (b, s) => { const bd = batchDate(b); return !!bd && bd <= s.d; };
        const take = (x, b) => { const t = clampQty(Math.min(x.left, nd[b] || 0)); if (t <= 1e-7) return; nd[b] = clampQty(nd[b] - t); x.left = clampQty(x.left - t); const y = x.got.find(z => z[0] === b); if (y) y[1] = clampQty(y[1] + t); else x.got.push([b, t]); };
        if (keepFirst) for (const x of xs) if (x.s.b && ok(x.s.b, x.s)) take(x, x.s.b);
        const order = Object.keys(nd).filter(b => batchDate(b)).sort((a, b) => cmp(batchDate(a), batchDate(b)) || cmp(a, b));
        for (const x of [...xs].sort((a, b) => cmp(a.s.d, b.s.d) || a.s.r.seq - b.s.r.seq)) for (const b of order) { if (x.left <= 1e-7) break; if (ok(b, x.s)) take(x, b); }
        return { xs, nd, unpl: sumQ(xs, x => x.left), chg: sumQ(xs, x => sumQ(x.got.filter(z => z[0] !== x.s.b), z => z[1])) };
      };
      const A = run(true), B = run(false), best = B.unpl < A.unpl - 1e-7 || (Math.abs(B.unpl - A.unpl) < 1e-7 && B.chg < A.chg - 1e-7) ? B : A;
      for (const x of best.xs) {
        const e = recE.get(x.s.r.id) || []; recE.set(x.s.r.id, e); res.scope = clampQty(res.scope + x.s.q);
        for (const [b, t] of x.got) {
          e.push([b, t, 1]);
          if (b === x.s.b) { res.same = clampQty(res.same + t); continue; }
          const sd = batchDate(b) === x.s.d; res.chg = clampQty(res.chg + t); if (sd) res.sameDay = clampQty(res.sameDay + t);
          res.changes.push({ d: x.s.d, product: x.s.r.product, from: x.s.b, to: b, q: t, sameDay: sd });
        }
        if (x.left > 1e-7) { e.push([x.s.b, x.left, x.s.k]); res.unpl = clampQty(res.unpl + x.left); res.unplaced.push({ d: x.s.d, product: x.s.r.product, b: x.s.b, q: x.left }); }
      }
      for (const [b, n] of Object.entries(best.nd)) if (n > 1e-7) res.leftover.push({ c, b, q: n, why: !batchDate(b) ? '批號看不出日期' : ss.some(s => batchDate(b) <= s.d) ? '可以放這個批號的入貨都已經放滿（POS 這個品號的數量兜不攏）' : '入貨的出庫日都比這個批號早' });
    }
    const byId = new Map(recs.map(r => [r.id, r]));
    for (const [id, es] of recE) {
      const r = byId.get(id), cq = sumQ((plan.get(id) || []).filter(p => p.confirmed), p => p.qty), m = new Map();
      for (const [b, q, k] of es) { const key = b + '|' + k, o = m.get(key); if (o) o[1] = clampQty(o[1] + q); else m.set(key, [b, q, k]); }
      res.recs[id] = [r.quantity, cq, [...m.values()]];
    }
    shops.push(res);
  }
  return shops;
}
// 門市帳（到 D 為止）跟批號庫存表比：同一個品號、同一個批號對得上的數量（mode 同 posFixMode）
function posFixMatch(P, D, mode) {
  const keep = posFixMode; let plan; posFixMode = mode; try { plan = shopBatchPlan(data.shops); } finally { posFixMode = keep; }
  const pf = portalPrefixes(), list = data.shops.filter(r => r.date <= D), o = {};
  for (const S of SHOPS) {
    const end = {}; for (const x of P.rows) if (x.sid === S.id) end[x.code + '|' + x.batch] = clampQty((end[x.code + '|' + x.batch] || 0) + x.q);
    if (!Object.keys(end).length) continue;
    const app = {}; for (const l of shopLedger(S.id, list, plan).lots) { const c = baseCode(l.product); if (l.left > 1e-7 && pf.includes(codePrefix(c))) app[c + '|' + l.batch] = clampQty((app[c + '|' + l.batch] || 0) + l.left); }
    let m = 0, pq = 0; for (const [k, q] of Object.entries(end)) { pq += q; m += Math.max(0, Math.min(q, app[k] || 0)); }
    o[S.id] = { m: clampQty(m), pq: clampQty(pq), aq: clampQty(sumQ(Object.values(app), v => v)) };
  }
  return o;
}
async function openPosFix(picked) {
  if (!can('ship')) return;
  // 先開一個有「選擇檔案」欄的視窗（選好檔案就自動往下），不直接跳出選檔視窗
  let file = picked;
  if (!file) {
    const pr0 = modal({ title: '門市批號校正：選檔案', ok: '下一步：預覽', html: `<p class="modal-note">選 POS 匯出的「批號庫存表」（那天三家門市的報表都上傳完之後匯出）。選好檔案會直接打開預覽，按「確認校正」才會存。</p><div class="field"><label for="pf-file">批號庫存表</label><input id="pf-file" type="file" accept="${esc(SYS_ACCEPT)}"></div><p class="modal-error" hidden></p>`,
      collect: b => { const f = b.querySelector('#pf-file').files[0]; if (!f) throw Error('請選批號庫存表'); return f; } });
    $('modalBody').querySelector('#pf-file').addEventListener('change', e => { if (e.target.files[0]) $('modalForm').requestSubmit(); });
    file = await pr0;
  }
  if (!file) return;
  let P; try { P = posFixParse(await readTableFile(file)); } catch (e) { toast('讀不到這個檔案：' + (e.message || e), true, 8000); return; }
  let D = P.maxD || addDays(TODAY(), -1), X = null;
  const build = () => { const R = posFixCompute(P, D), cand = {}; for (const s of R) cand[s.sid] = { date: D, recs: s.recs }; X = { R, before: posFixMatch(P, D, null), after: posFixMatch(P, D, cand) }; };
  const tn = v => `<td class="num">${fmt(v)}</td>`, pct = (m, q) => (q ? Math.round(m / q * 100) + '%' : '—');
  const view = () => {
    const { R, before, after } = X, warn = [];
    for (const s of R) {
      if (!markCovers(sysMark(D), s.sid)) warn.push(`${s.name} ${md(D)} 的調整明細表還沒匯入：入庫、領取、耗損不完整，算出來的批號可能不準`);
      if (!data.shops.some(r => r.shop === s.sid && r.type === 'sale' && r.date === D)) warn.push(`${s.name} ${md(D)} 還沒有銷售紀錄（交易明細表還沒匯入？）`);
    }
    const later = data.shops.filter(r => r.date > D && R.some(s => s.sid === r.shop)).length;
    const sum = table(['門市', 'POS 數量#', 'App 數量#', '推定的入貨#', '批號本來就對#', '要改#', '配不進去#', '當天做當天出#', '批號跟 POS 一樣（校正前 → 後）'], R.map(s => { const b = before[s.sid] || {}, a = after[s.sid] || {}; return `<tr>${td(esc(s.name))}${tn(b.pq)}${tn(b.aq)}${tn(s.scope)}${tn(s.same)}${tn(s.chg)}${tn(s.unpl)}${tn(s.sameDay)}${td(`${fmt(b.m)}（${pct(b.m, b.pq)}）→ <strong>${fmt(a.m)}（${pct(a.m, a.pq)}）</strong>`)}</tr>`; }));
    const ch = R.flatMap(s => s.changes.map(x => ({ ...x, name: s.name }))).sort((a, b) => cmp(a.name, b.name) || cmp(a.d, b.d) || cmp(a.product, b.product));
    const chT = table(['門市', '出庫日', '品項', '原本推定', '改成', '數量#', ''], ch.map(x => `<tr>${td(esc(x.name))}${tdm(md(x.d))}${td(esc(x.product))}${tdm(x.from ? `${x.from}（${batchMd(x.from) || '?'}）` : '批號不明')}${tdm(`${x.to}（${batchMd(x.to)}）`)}${tn(x.q)}${td(x.sameDay ? badge('當天做當天出', 'due') : '')}</tr>`), '沒有要改的批號');
    const un = R.flatMap(s => s.unplaced.map(x => `${s.name} ${md(x.d)} ${x.product} ${x.b || '批號不明'} ×${fmt(x.q)}`));
    const lo = R.flatMap(s => s.leftover.map(x => `${s.name} ${x.c} ${x.b}（${batchMd(x.b) || '?'}）×${fmt(x.q)}：${x.why}`));
    const ng = R.flatMap(s => [...s.neg.map(x => `${s.name} ${x.c} ${x.b} 多出 ${fmt(x.q)}`), ...s.unk.map(x => `${s.name} ${x.c} 出庫沒記批號 ${fmt(x.q)}`)]);
    const ur = R.filter(s => s.unrecv > 1e-7).map(s => `${s.name} ${fmt(s.unrecv)} 個`);
    return `<p class="modal-note">「${esc(file.name)}」：${esc(R.map(s => `${s.wh}＝${s.name}`).join('、'))}。<label>閉店日期 <input id="pf-date" type="date" value="${esc(D)}" max="${esc(TODAY())}"></label>（預設照表上最後的異動日；只拿這天以前的紀錄來算${later ? `，之後的 ${fmt(later)} 筆不算` : ''}）</p>
      ${warn.map(w => `<div class="notice warning">${esc(w)}</div>`).join('')}
      <p class="modal-note">只改 App <strong>推定</strong>的門市入貨批號（入庫單、門市確認過的不動）：批號日期<strong>不會晚於出庫日</strong>，原本推定對的留著，其他照舊批號先給早出庫的入貨。<strong>數量、入貨日、可販售期都不變</strong>（可販售期照出庫日算）。${ur.length ? `還沒在 POS 入庫的（${esc(ur.join('、'))}）不算。` : ''}</p>
      <div class="table-scroll">${sum}</div>
      <p class="modal-note"><strong>要改的批號（${fmt(sumQ(ch, x => x.q))} 個）</strong></p><div class="table-scroll">${chT}</div>
      ${ch.some(x => x.sameDay) ? '<p class="modal-note">「當天做當天出」＝批號日期跟出庫日同一天（半成品直接出貨會用當天的批號）。如果那天不可能當天出，代表 POS 的批號可能有誤，可以先不要確認。</p>' : ''}
      ${un.length ? `<p class="modal-note"><strong>配不進去、維持推定</strong>（POS 的批號兜不攏）：${esc(un.join('、'))}</p>` : ''}
      ${lo.length ? `<p class="modal-note"><strong>POS 有、但找不到入貨可以放的批號</strong>：${esc(lo.join('、'))}</p>` : ''}
      ${ng.length ? `<p class="modal-note"><strong>POS 自己兜不攏的</strong>（不影響校正，供參考）：${esc(ng.join('、'))}</p>` : ''}`;
  };
  build();
  const pr = modal({ title: '門市批號校正：預覽', ok: '確認校正', wide: true, html: `<div id="pf-body">${view()}</div><p class="modal-error" hidden></p>`,
    collect: () => { if (!X.R.some(s => Object.keys(s.recs).length)) throw Error('沒有可以校正的入貨'); return X; } });
  const body = $('modalBody'); body.addEventListener('change', e => { if (e.target.id !== 'pf-date' || !isDate(e.target.value) || e.target.value === D) return; D = e.target.value; build(); body.querySelector('#pf-body').innerHTML = view(); });
  const res = await pr; if (!res) return;
  const at = Date.now(), who = myName(), chg = sumQ(res.R, s => s.chg);
  act(() => { FEStore.saveMany('settings', res.R.map(s => ({ id: 'posfix-' + s.sid, date: D, at, by: who, file: file.name, n: Object.keys(s.recs).length, scope: s.scope, chg: s.chg, sameDay: s.sameDay, unpl: s.unpl, recs: s.recs }))); toast(`門市批號已照 ${md(D)} 閉店的 POS 批號庫存表校正：改了 ${fmt(chg)} 個批號（${res.R.map(s => `${s.name} ${fmt(s.chg)}`).join('、')}）`, false, 8000); });
}
async function undoPosFix() {
  const st = posFixStored(); if (!st || !can('ship')) return;
  const ok = await modal({ title: '取消門市批號校正', html: '<p>取消後，門市入貨的批號回到 App 推定的（照總公司出貨推定、期初現貨照門市賣出的批號推定）。批號庫存表可以再上傳一次重新校正。</p>', ok: '取消校正', danger: true });
  if (!ok) return;
  act(() => { FEStore.removeMany('settings', Object.keys(st).map(sid => 'posfix-' + sid)); toast('已取消門市批號校正'); });
}
function renderPosFixInfo() {
  const el = $('posFixInfo'); if (!el) return;
  const st = posFixStored(), u = $('posFixUndo'); if (u) u.hidden = !st;
  if (!st) { el.textContent = '門市入貨沒有批號的（App 推定的），可以上傳 POS 匯出的「批號庫存表」照實際批號校正：數量和可販售期不變，批號日期不會晚於出庫日。請在那天三家門市都上傳完報表之後匯出。'; return; }
  const xs = Object.entries(st), ds = [...new Set(xs.map(([, x]) => x.date))].sort();
  el.textContent = `已照 ${ds.map(md).join('、')} 閉店的 POS 批號庫存表校正：${xs.map(([sid, x]) => `${shopName(sid)} 改 ${fmt(x.chg)} 個`).join('、')}（${xs[0][1].by || '—'}）。之後入庫單有批號的照入庫單；重新上傳會整份重算。`;
}
/* 期初現貨的推定批號（2026-12-05 起）：總公司 11/30 盤點有一批沒有出產日（入口網站只追到 11/27、11/30），記成「期初現貨」先寄門市，
   門市 12/01 起的入貨就推成期初現貨、看不到批號。門市 POS 賣出（交易明細表的批號）、調整明細表報廢／領取的批號裡，
   期初入帳日以前做的批號，先扣掉門市自己盤點和其他入貨本來就有的，剩下的一定是從期初現貨來的 → 照賣出日期分給那天（含）以前入的期初現貨（早入的先）；
   分剩的（還在架上）記成門市賣過、最新的那個舊批號（這間門市沒有就看其他門市、再看總公司帳上的）。都是推定，門市可以在入貨確認更正 */
function inferOpeningBatches(list, plan) {
  const openD = data.opening.reduce((m, r) => r.expiryDate === NO_EXPIRY && isDate(r.entryDate) && r.entryDate > m ? r.entryDate : m, '');
  if (!openD) return;
  const old = b => { const d = b && batchDate(b); return d && d < openD ? d : ''; }, push = (m, k, v) => { const a = m.get(k); if (a) a.push(v); else m.set(k, [v]); };
  const live = r => { const rs = shopReset(r.shop); return !(rs && r.date <= rs.cut && r.aud !== rs.id); };
  const recOf = new Map(list.map(r => [r.id, r])), slots = new Map(), have = new Map();
  for (const [id, parts] of plan) {
    const r = recOf.get(id); if (!r || !live(r)) continue;
    const k = r.shop + '|' + baseCode(r.product);
    for (const p of parts) {
      if (p.opening && !p.batch) push(slots, k, { r, p, left: p.qty, got: {} });
      else if (old(p.batch)) push(have, k, { b: p.batch, date: r.date, cap: p.qty });
    }
  }
  if (!slots.size) return;
  const start = shopStartDate(), obs = new Map();
  for (const r of list) {
    if (r.type === 'in' || r.type === 'short' || !live(r) || (start && r.date < start)) continue;
    const bs = r.batch ? { [r.batch]: r.quantity } : r.pref; if (!bs) continue;
    for (const [b, q] of Object.entries(bs)) if (old(b) && Number(q) > 0) push(obs, r.shop + '|' + baseCode(r.product), { date: r.date, seq: r.seq || 0, b, q: Number(q) });
  }
  // 賣出的舊批號：先由門市本來就有的（盤點、其他入貨）解釋，解釋不了的才算期初現貨的
  for (const [k, ss] of slots) {
    ss.sort((a, b) => cmp(a.r.date, b.r.date) || a.r.seq - b.r.seq);
    const hv = (have.get(k) || []).map(x => ({ ...x })).sort((a, b) => cmp(a.date, b.date));
    for (const o of (obs.get(k) || []).sort((a, b) => cmp(a.date, b.date) || a.seq - b.seq)) {
      let q = o.q;
      for (const h of hv) { if (q <= 1e-7) break; if (h.b !== o.b || h.date > o.date || h.cap <= 1e-7) continue; const t = clampQty(Math.min(q, h.cap)); h.cap = clampQty(h.cap - t); q = clampQty(q - t); }
      for (const s of ss) { if (q <= 1e-7) break; if (s.r.date > o.date || s.left <= 1e-7) continue; const t = clampQty(Math.min(q, s.left)); s.left = clampQty(s.left - t); s.got[o.b] = clampQty((s.got[o.b] || 0) + t); q = clampQty(q - t); }
    }
  }
  // 分剩的批號：這間門市分到的最新舊批號 → 其他門市分到的 → 門市賣過的 → 總公司帳上的
  const newest = bs => bs.filter(Boolean).sort((a, b) => cmp(old(b), old(a)) || cmp(b, a))[0] || '';
  const gotBy = new Map(), seenBy = new Map(), hqBy = new Map();
  for (const [k, ss] of slots) for (const s of ss) for (const b of Object.keys(s.got)) { push(gotBy, k, b); push(gotBy, k.split('|')[1], b); }
  for (const [k, os] of obs) for (const o of os) push(seenBy, k.split('|')[1], o.b);
  for (const l of calculateLedger().lots) if (l.expiryDate !== NO_EXPIRY && old(l.batch)) push(hqBy, baseCode(l.product), l.batch);
  for (const [k, ss] of slots) {
    const c = k.split('|')[1], fb = newest(gotBy.get(k) || []) || newest(gotBy.get(c) || []) || newest(seenBy.get(c) || []) || newest(hqBy.get(c) || []);
    for (const s of ss) {
      const parts = plan.get(s.r.id), i = parts.indexOf(s.p); if (i < 0) continue;
      const add = Object.entries(s.got).map(([batch, qty]) => ({ batch, qty, inferred: true }));
      if (s.left > 1e-7) { const x = fb && add.find(a => a.batch === fb); if (x) x.qty = clampQty(x.qty + s.left); else add.push(fb ? { batch: fb, qty: s.left, inferred: true } : { ...s.p, qty: s.left }); }
      parts.splice(i, 1, ...add);
    }
  }
}
const guessLabel = p => p.batch || (p.opening ? '期初現貨' : '批號不明');
const guessWhy = p => p.inf || p.inferred ? '（推定：期初現貨，照門市 POS 賣出的批號推算）' : '（推定：照總公司出貨扣批）';
const shopInText = (r, plan) => { if (r.batch) return r.batch; const parts = (plan || shopBatchPlan()).get(r.id) || [{ batch: '', qty: r.quantity, unknown: true }], c = parts.filter(p => p.confirmed), g = parts.filter(p => !p.confirmed); return [...c.map(p => `${p.batch}×${fmt(p.qty)}`), ...(g.length ? ['推定 ' + g.map(p => `${guessLabel(p)}×${fmt(p.qty)}`).join('、')] : [])].join('、'); };
const shopUnknownQ = (r, plan) => r.type !== 'in' || r.batch ? 0 : sumQ(((plan || shopBatchPlan()).get(r.id) || []).filter(p => p.unknown), p => p.qty);
// 工廠現貨的批號（入貨時給門市選）：這個產品還有庫存、或最近 14 天出過貨的現貨批號，新的在前
function factoryBatches(product) {
  const m = new Map(), since = addDays(TODAY(), -14);
  for (const l of calculateLedger().lots) {
    if (l.product !== product || !l.batch || l.batch === '—' || l.expiryDate === NO_EXPIRY || !(l.pool === 'stock' || l.batch !== '—')) continue;
    const x = m.get(l.batch) || { batch: l.batch, left: 0, shipped: 0, date: '' };
    x.left = clampQty(x.left + l.remaining); x.shipped = clampQty(x.shipped + (l.shipped || 0)); if (l.entryDate > x.date) x.date = l.entryDate; m.set(l.batch, x);
  }
  return [...m.values()].filter(x => x.left > 0 || (x.shipped > 0 && x.date >= since)).sort((a, b) => cmp(b.date, a.date) || cmp(b.batch, a.batch));
}
function shopSectionHtml(s) {
  const id = s.id, n = esc(s.name);
  return `<section id="shop-${id}" class="section">
    <div class="stabs" id="stabs-${id}" role="tablist" aria-label="${n}門市分頁" hidden><button type="button" role="tab" data-stab="recv">門市入貨確認</button><button type="button" role="tab" data-stab="entry">入貨／銷售／報廢匯入</button><button type="button" role="tab" data-stab="stock">門市庫存</button><button type="button" role="tab" data-stab="audit">門市盤點</button></div>
    <div class="shop-pane" data-pane="recv">
    <div class="panel"><div class="panel-head"><div><h2>${n}門市入貨確認</h2><p id="rcvInfo-${id}"></p></div><div class="toolbar"><button type="button" class="btn small primary need-shop_${id}" data-action="ocr-slip" data-shop="${id}" title="用手機拍門市出庫單，自動讀品號、數量、製造日期，換成批號">拍出庫單辨識</button><input type="file" id="ocrFile-${id}" accept="image/*" capture="environment" hidden><button type="button" class="btn small need-storeout" data-action="store-out" title="讀揀貨總表的排單表，把各門市的出庫量帶入成入貨（批號自動推定）">從揀貨總表帶入入貨</button><input id="rcvDate-${id}" class="search" type="date" aria-label="入貨日期"></div></div><div id="rcvList-${id}" class="table-scroll"></div></div>
    </div>
    <div class="shop-pane" data-pane="entry">
    <div class="panel form-area need-shop_${id}"><div class="panel-head"><div><h2>登錄${n}門市入貨／銷售／報廢</h2><p>銷售、報廢可以按右邊「匯入」選 Excel／CSV 檔案，或從 POS 報表一次貼上；入貨會從揀貨總表帶入，批號可以不填（照總公司當天的出貨扣批自動推定）。</p></div><div class="toolbar"><button type="button" class="btn small primary" data-action="shop-import" data-shop="${id}">匯入銷售／報廢（檔案或貼上）</button></div></div><div class="panel-body"><form id="shopForm-${id}" class="form-grid" novalidate>
      <div class="field"><label for="shDate-${id}">日期 *</label><input id="shDate-${id}" type="date" required></div>
      <div class="field"><label for="shType-${id}">類別 *</label><select id="shType-${id}"><option value="in">入貨（配送到門市）</option><option value="sale">銷售</option><option value="waste">報廢</option><option value="take">領取</option></select></div>
      <div class="field span2"><label for="shProduct-${id}">產品 *</label><input id="shProduct-${id}" list="productNames" required placeholder="輸入品號或品名，從清單選擇" maxlength="80" autocomplete="off"></div>
      <div class="field"><label for="shBatch-${id}" id="shBatchLab-${id}">批號 *</label><input id="shBatch-${id}" list="shBatchList-${id}" placeholder="例如 CKAS1B08" maxlength="30" autocomplete="off" style="text-transform:uppercase"><datalist id="shBatchList-${id}"></datalist></div>
      <div class="field"><label for="shQty-${id}">數量 *</label><input id="shQty-${id}" type="number" inputmode="decimal" required step="0.001" min="0.001" placeholder="0"></div>
      <div class="field span2"><label for="shNote-${id}">備註</label><input id="shNote-${id}" maxlength="180" placeholder="選填"></div>
      <div class="field span4"><div id="shPreview-${id}" class="notice" hidden></div><div class="form-actions"><button type="submit" class="btn primary">＋ 儲存</button></div></div>
    </form></div></div>
    <div class="panel"><div class="panel-head"><div><h2>${n}門市入貨／銷售／報廢紀錄</h2><p id="shopRecCount-${id}"></p></div><div class="toolbar"><input id="shopRecFilter-${id}" class="search" type="search" placeholder="搜尋日期／產品／批號／備註" aria-label="搜尋${n}門市紀錄"><button type="button" class="btn small" data-action="csv-shop" title="三間門市的紀錄一起匯出">匯出 CSV</button></div></div><div id="shopRecs-${id}" class="table-scroll"></div></div>
    </div>
    <div class="shop-pane" data-pane="stock">
    <div class="notice">每天<strong>關店後</strong>上傳今天的交易明細表、調整明細表（不用選倉庫，三家門市的都會帶入）；比較晚下班的門市再上傳、總公司隔天早上再匯入一次，<strong>帶入過的不會重複</strong>，沒帶入的會補上。<button type="button" class="btn small primary need-shop_${id}" data-action="sys-import" data-shop="${id}">上傳今天的報表</button> <a class="btn small" href="guide-shop.html" target="_blank" rel="noopener" title="這一頁每個顯示代表什麼、每天怎麼用（有截圖）">操作指南</a></div>
    <div class="notice" id="shopRecvInfo-${id}" hidden></div>
    <div class="notice"><span id="shopRule-${id}"></span> <button type="button" class="btn small need-setting" data-action="shop-rule">修改可販售期</button></div>
    <div id="shopKpi-${id}" class="grid-kpi"></div>
    <div class="panel"><div class="panel-head"><div><h2>${n}快到期（依第幾天）</h2><p id="shopDaysInfo-${id}"></p></div><div class="toolbar"><button type="button" class="btn small" id="shopNext-${id}" data-action="shop-nextday" data-shop="${id}" aria-pressed="false" title="下班前看明天的第幾天、快到期、已過期（整個門市頁都照明天算）">晚班看隔天即期</button></div></div><div id="shopDays-${id}" class="panel-body"></div></div>
    <div class="panel"><div class="panel-head"><div><h2>${n}門市庫存（依批號）</h2><p id="shopCount-${id}"></p></div><div class="toolbar"><div class="seg" id="shopSeg-${id}" role="group" aria-label="到期篩選"><button type="button" data-smode="all" class="on">全部</button><button type="button" data-smode="soon"><span class="seg-lab">快到期</span><span class="seg-n" hidden></span></button><button type="button" data-smode="expired">已過期<span class="seg-n" hidden></span></button><button type="button" data-smode="wait">待入庫<span class="seg-n" hidden></span></button></div><input id="shopFilter-${id}" class="search" type="search" placeholder="搜尋產品／批號" aria-label="搜尋${n}門市庫存"></div></div><div id="shopStock-${id}" class="table-scroll"></div></div>
    </div>
    <div class="shop-pane" data-pane="audit">
    <div class="panel"><div class="panel-head"><div><h2>${n}門市盤點</h2><p id="saudListInfo-${id}"></p></div><div class="toolbar"><button type="button" class="btn small primary need-shop_${id}" data-action="shop-aud-new" data-shop="${id}">＋ 新增盤點單</button></div></div><div class="panel-body"><p class="helper">照門市庫存盤點：每個產品＋批號一列（看盒子標籤上的批號），填實際數到的數量，App 算差異。跟帳上不一樣的按「套用盤點結果」：少的記成盤虧、多的記成盤盈，帳上就跟實盤一樣（門市沒有總表，App 直接調整）。<strong>第一次盤點當作期初</strong>：架上 11/17 以前進的舊貨也要盤，帳上沒有的批號按「新增一列」加。</p></div><div id="saudList-${id}" class="table-scroll"></div></div>
    <div class="panel" id="saudSheet-${id}" hidden><div class="panel-head"><div><h2 id="saudTitle-${id}">盤點表</h2><p id="saudInfo-${id}"></p></div><div class="toolbar"><div class="seg" id="saudSeg-${id}" role="group" aria-label="盤點篩選"><button type="button" data-samode="all" class="on">全部</button><button type="button" data-samode="diff">有差異</button><button type="button" data-samode="todo">未盤完</button></div><input id="saudFilter-${id}" class="search" type="search" placeholder="搜尋品號／品名／批號" aria-label="搜尋${n}門市盤點表"><button type="button" class="btn small" data-action="shop-aud-csv" data-shop="${id}">匯出 CSV</button></div></div><div class="panel-body" id="saudActions-${id}"></div><div id="saudTable-${id}" class="table-scroll"></div></div>
    </div>
  </section>`;
}
// 門市頁的分頁：recv 門市入貨確認｜entry 入貨／銷售／報廢匯入｜stock 門市庫存｜audit 門市盤點
// 2026-12-01 起只留「門市庫存」：交易明細表、調整明細表由總公司在「匯入系統報表」統一上傳，其他三個分頁先收起來（畫面還在、只是不顯示，分頁列也藏起來）
const SHOP_TABS = ['stock'];
const shopTab = Object.fromEntries(SHOPS.map(x => [x.id, 'stock']));
function applyShopTab(sid) {
  const sec = $('shop-' + sid); if (!sec) return;
  sec.querySelectorAll('[data-stab]').forEach(b => { const on = b.dataset.stab === shopTab[sid]; b.classList.toggle('on', on); b.setAttribute('aria-selected', on ? 'true' : 'false'); });
  sec.querySelectorAll('.shop-pane').forEach(p => { p.hidden = p.dataset.pane !== shopTab[sid]; });
}
function setShopTab(sid, t) { if (!SHOP_TABS.includes(t)) return; shopTab[sid] = t; try { localStorage.setItem('fe_shoptab_' + sid, t); } catch (e) {} applyShopTab(sid); }
function buildShops() {
  document.querySelector('.nav-btn[data-view="manage"]').insertAdjacentHTML('beforebegin', '<div class="nav-title">門市庫存</div>' + SHOPS.map(s => `<a class="nav-btn" href="#shop-${s.id}" data-view="shop-${s.id}"><span class="nav-ico" aria-hidden="true">⌂</span>${esc(s.name)}門市</a>`).join(''));
  $('users').insertAdjacentHTML('beforebegin', SHOPS.map(shopSectionHtml).join(''));
  SHOPS.forEach(x => applyShopTab(x.id));
}
const shopChip = (r, out, plan) => {
  const u = esc(getUnit(r.product)), short = out && out.short > 0, isIn = r.type === 'in', unk = shopUnknownQ(r, plan);
  // 調入：可販售期照寄出那批貨（最早的那個）
  const exp = isIn && r.xfrom ? (((plan || shopBatchPlan()).get(r.id) || []).map(p => p.expiry).filter(Boolean).sort()[0] || shopExp(r)) : isIn ? shopExp(r) : '';
  const cls = isIn ? (unk ? 'due' : 'ok') : out && (out.before || out.untracked) ? 'other' : short ? 'bad' : r.type === 'waste' || r.type === 'loss' ? 'expired' : r.type === 'take' || r.type === 'short' || r.type === 'xout' ? 'due' : 'other';
  const extra = isIn ? `（可販售到 ${esc(md(exp))}）` : out && out.reset ? '（盤點歸零前，不扣）' : out && out.before ? '（門市帳起算日前，不扣）' : out && out.untracked ? '（不在追蹤範圍，不扣）' : short ? `（缺 ${esc(fmt(out.short))}）` : '';
  const btxt = isIn ? shopInText(r, plan) : r.batch;
  const tip = `${r.date}｜${shopTypeLabel(r)} ${fmt(r.quantity)}${btxt ? '｜批號 ' + btxt : ''}${isIn ? '｜可販售到 ' + exp : out ? '｜扣 ' + (shopPartsText(out.parts) || '—') + (short ? '｜缺 ' + fmt(out.short) : '') : ''}${r.note ? '｜' + r.note : ''}${r.by ? '｜' + r.by : ''}`;
  return `<span class="pill ${cls} exp-chip" title="${esc(tip)}"><span class="mono">${esc(md(r.date))}</span> ${shopTypeLabel(r)}${btxt ? ` <span class="mono">${esc(btxt)}</span>` : ''} ${esc(fmt(r.quantity))} ${u}${extra}</span>`;
};
function renderShops(today) {
  const sr = sellRule();
  for (const s of SHOPS) {
    const id = s.id, L = shopLedger(id), mode = shopMode[id], plan = shopBatchPlan();
    // 天數平常照今天算；按了「晚班看隔天即期」才照明天算（v111）
    const nx = !!shopNextDay[id], view = nx ? addDays(today, 1) : today, sst = (product, expiry) => shopSellStat(product, expiry, today, nx);
    const inRange = (e, m, product) => { if (m === 'wait') return !!(e.recv && e.recv.wait); const st = sst(product, e.expiry); return m === 'soon' ? st.d >= 0 && st.warn : st.d < 0; };
    { const nb = $('shopNext-' + id); if (nb) { nb.classList.toggle('primary', nx); nb.setAttribute('aria-pressed', nx ? 'true' : 'false'); nb.textContent = nx ? `看隔天中（${md(view)}）・回到今天` : '晚班看隔天即期'; } }
    renderReceive(id, plan);
    try { renderShopAudit(id); } catch (e) { console.error('門市盤點', e); }
    $('shopRule-' + id).innerHTML = `<strong>可販售期：</strong>出庫日算第 1 天；<strong>蛋糕類 ${sr.cake.days} 天</strong>、第 ${sr.cake.warnFrom} 天起提醒；<strong>生巧克力 ${sr.choc.days} 天</strong>、第 ${sr.choc.warnFrom} 天起提醒（跟工廠的製作日期無關）。${nx ? `<strong>現在看隔天（${md(view)}）</strong>：畫面上的第幾天、快到期、已過期都照明天算（第 10 天下班時看到的是第 11 天；今天是最後一天的算已過期，下班時下架），按「回到今天」恢復。` : `<strong>天數照今天算</strong>：畫面上的第幾天、快到期、已過期都照今天（${md(today)}）算；晚班下班前可以按「晚班看隔天即期」看明天的。`}出庫日＝排單日，批號照總公司當天出貨扣掉交易明細（客人）後剩下的批號推定。銷售從最早到期的扣（POS 上有批號就先扣那個批號）；過了可販售期的不能銷售，只能報廢。`;
    // 庫存：每個品號一列，每個「批號＋到期日」一個標籤（只算今天以前入貨的）
    const byP = new Map(), RS = shopRecvStatus(id);
    for (const l of L.lots) {
      if (!(l.left > 0) || l.date > today) continue;
      if (!byP.has(l.product)) byP.set(l.product, { product: l.product, total: 0, exps: new Map() });
      const p = byP.get(l.product), k = l.batch + '|' + l.expiry + '|' + (l.guess ? 1 : 0) + (l.opening ? 'o' : ''), e = p.exps.get(k) || { batch: l.batch, expiry: l.expiry, guess: l.guess, opening: l.opening, inf: false, fix: '', total: 0, dates: new Set(), recv: {} };
      e.total = clampQty(e.total + l.left); e.dates.add(l.date); if (l.inf) e.inf = true; if (l.fix) e.fix = l.fix; p.exps.set(k, e); p.total = clampQty(p.total + l.left);
      const rst = RS.get(l.recId); if (rst) e.recv[rst.st] = clampQty((e.recv[rst.st] || 0) + l.left); // 這批貨的入庫狀態（剩下的數量）
    }
    // 入庫狀態摘要（最近 5 天的排單）：每天 待入庫／已入庫／少收／多收補記 幾個（整筆入貨的數量）
    { const byDay = new Map(); for (const r of data.shops) { const x = r.shop === id && r.type === 'in' && RS.get(r.id); if (!x || x.day < addDays(today, -4)) continue; const m = byDay.get(x.day) || {}; m[x.st] = clampQty((m[x.st] || 0) + r.quantity); byDay.set(x.day, m); }
      const el = $('shopRecvInfo-' + id), days = [...byDay.keys()].sort().reverse();
      el.hidden = !days.length;
      el.innerHTML = days.length ? `<strong>入庫狀態</strong>（入口網站帶進來的入貨 vs 調整明細表的入庫單）：${days.map(d => `${esc(md(d))} 排單 ${Object.keys(RECV_ST).filter(s => byDay.get(d)[s]).map(s => `${badge(`${RECV_ST[s][0]} ${fmt(byDay.get(d)[s])}`, RECV_ST[s][1])}`).join(' ')}`).join('；')}。待入庫的批號是推定、待確認，數量先算進門市庫存（門市才賣得出去），等匯入那幾天的調整明細表再照入庫單對。` : ''; }
    const list = [...byP.values()].map(p => ({ ...p, exps: [...p.exps.values()].sort((a, b) => cmp(a.expiry, b.expiry) || cmp(a.batch, b.batch)) }));
    const cnt = m => list.filter(p => p.exps.some(e => inRange(e, m, p.product))).length, nSoon = cnt('soon'), nExp = cnt('expired'), nWait = cnt('wait');
    const waitOf = p => clampQty(sumQ(p.exps, e => (e.recv && e.recv.wait) || 0)), waitTot = clampQty(sumQ(list, waitOf));
    shopAlertN[id] = { soon: nSoon, exp: nExp };
    const MODE_NAME = { soon: '快到期', expired: '已過期', wait: '待入庫' };
    $('shopSeg-' + id).querySelectorAll('[data-smode]').forEach(b => {
      const m = b.dataset.smode, n = m === 'soon' ? nSoon : m === 'expired' ? nExp : m === 'wait' ? nWait : 0, el = b.querySelector('.seg-n'), lab = b.querySelector('.seg-lab');
      b.classList.toggle('on', m === mode);
      if (lab) lab.textContent = '快到期';
      if (el) { el.hidden = !n; el.textContent = n; b.title = n ? `${n} 項產品${MODE_NAME[m] || ''}` : ''; }
    });
    const modeName = MODE_NAME[mode] || '';
    const shown = list.map(p => ({ ...p, show: mode === 'all' ? p.exps : p.exps.filter(e => inRange(e, mode, p.product)), text: p.exps.map(e => `${e.batch} ${e.expiry}`).join(' ') })).filter(p => p.show.length);
    const rows = searchable(shown, $('shopFilter-' + id).value, ['product', 'text']).sort((a, b) => productOrder(a.product, b.product));
    const recvTxt = e => Object.keys(RECV_ST).filter(s => e.recv && e.recv[s]).map(s => `${RECV_ST[s][0]} ${fmt(e.recv[s])}`).join('、');
    const chip = (e, u, product) => { const st = sst(product, e.expiry), b = guessLabel(e), w = e.recv && e.recv.wait, sh = e.recv && e.recv.short; return `<span class="pill ${st.cls} exp-chip" title="${esc(`批號 ${b}${e.guess ? guessWhy(e) : ''}${e.fix ? `（照 ${md(e.fix)} 閉店的 POS 批號庫存表校正）` : ''}｜入貨 ${[...e.dates].sort().join('、')}｜可販售到 ${e.expiry}｜${st.label}${recvTxt(e) ? `｜入庫：${recvTxt(e)}` : ''}`)}"><span class="mono">${esc(b)}</span>${e.guess && e.batch ? '<span class="guess">推定</span>' : ''}${w ? `<span class="guess rtag-wait">待入庫${w < e.total ? ' ' + esc(fmt(w)) : ''}</span>` : ''}${sh ? '<span class="guess rtag-short">少收</span>' : ''}・可販售到 ${esc(md(e.expiry))}（${esc(st.label)}）・${esc(fmt(e.total))} ${u}</span>`; };
    $('shopCount-' + id).textContent = mode === 'all' ? `目前有庫存的產品 ${list.length} 項，共 ${fmt(sumQ(list, p => p.total))} 個${waitTot ? `（其中待入庫 ${fmt(waitTot)} 個：入庫單還沒到，批號是推定、待確認）` : ''}；每個批號一個標籤，寫可販售到哪天、第幾天、剩幾天（${nx ? `照明天 ${md(view)} 算` : '照今天算'}）` : mode === 'wait' ? `待入庫：${shown.length} 項產品，共 ${fmt(sumQ(shown, waitOf))} 個（入口網站帶進來了、入庫單還沒到；批號是推定、待確認）` : `${modeName}：${shown.length} 項產品，共 ${fmt(sumQ(shown, p => sumQ(p.show, e => e.total)))} 個`;
    $('shopStock-' + id).innerHTML = table(['產品', mode === 'all' ? '各批號（可販售到、第幾天、剩幾天、數量；由早到晚）' : `${modeName}的批號`, '剩餘庫存#', '待入庫#', '最早到期'], rows.map(p => {
      const u = esc(getUnit(p.product)), st = sst(p.product, p.exps[0].expiry), w = waitOf(p);
      return `<tr>${td(`<strong>${esc(p.product)}</strong>`)}<td class="exp-cell"><div class="exp-chips">${p.show.map(e => chip(e, u, p.product)).join('')}</div></td><td class="num">${fmt(p.total)} ${u}</td><td class="num">${w ? badge(fmt(w), 'due') : '—'}</td>${td(badge(st.label, st.cls))}</tr>`;
    }), mode === 'all' ? `${s.name}門市目前沒有庫存` : `${s.name}門市沒有${modeName}的庫存`);
    // 摘要
    const recs = data.shops.filter(r => r.shop === id), todayQ = t => sumQ(recs.filter(r => r.date === today && r.type === t));
    $('shopKpi-' + id).innerHTML = [
      ['目前庫存', `${fmt(sumQ(list, p => p.total))} 個`, `${list.length} 項產品、${list.reduce((n, p) => n + p.exps.length, 0)} 個批號${waitTot ? `；其中待入庫 ${fmt(waitTot)} 個` : ''}`, ''],
      ['今日入貨／銷售', `${fmt(todayQ('in'))}／${fmt(todayQ('sale'))}`, todayQ('waste') || todayQ('take') ? [todayQ('waste') ? `報廢 ${fmt(todayQ('waste'))} 個` : '', todayQ('take') ? `領取 ${fmt(todayQ('take'))} 個` : ''].filter(Boolean).join('、') : '今天還沒有報廢、領取', ''],
      ['快到期', `${nSoon} 項`, nSoon ? '請優先銷售' : '沒有', nSoon ? 'warn' : ''],
      ['已過期', `${nExp} 項`, nExp ? (nx ? '下班時報廢下架（含今天最後一天的）' : '請報廢下架') : '沒有', nExp ? 'bad' : ''],
    ].map(([l, v, d, c]) => `<article class="kpi ${c}"><div class="kpi-label">${esc(l)}</div><div class="kpi-value" style="font-size:20px">${esc(v)}</div><div class="kpi-desc">${esc(d)}</div></article>`).join('');
    // 快到期依第幾天（跟營運日誌的「即期商品」一樣分欄：第 15 天、第 14 天…，最急的在左邊）：
    // 出庫日算第 1 天、照今天算第幾天（晚班看隔天即期：照明天算）；從提醒日的前一天起列出（蛋糕第 10 天起、生巧第 6 天起），過期的不列（在「已過期」）
    const dayM = new Map();
    for (const l of L.lots) {
      if (!(l.left > 0) || l.date > today) continue;
      const so = sellOf(l.product), left = dayDiff(view, l.expiry); if (left < 0) continue; // view＝今天，看隔天時＝明天
      const nDay = so.days - left; if (nDay < so.warnFrom - 1) continue;
      // 同一天、同一個產品、同一個批號一列（批號照門市確認的；沒確認的是推定，期初現貨／批號不明照寫）
      const m = dayM.get(nDay) || new Map(), k = `${l.product}|${l.batch}|${l.opening ? 'o' : ''}|${l.guess ? 'g' : ''}`, x = m.get(k) || { product: l.product, batch: l.batch, opening: l.opening, guess: l.guess, inf: false, fix: '', q: 0 };
      x.q = clampQty(x.q + l.left); if (l.inf) x.inf = true; if (l.fix) x.fix = l.fix; m.set(k, x); dayM.set(nDay, m);
    }
    const shortName = p => p.slice(productCodeOf(p).length).trim() || p;
    $('shopDaysInfo-' + id).textContent = `出庫日算第 1 天；${nx ? `晚班看隔天：照明天（${md(view)}）算第幾天，第 10 天下班時看到的是第 11 天` : `照今天（${md(today)}）算第幾天；晚班下班前可以按右邊「晚班看隔天即期」看明天的`}。蛋糕第 ${Math.max(1, sr.cake.warnFrom - 1)} 天、生巧第 ${Math.max(1, sr.choc.warnFrom - 1)} 天起列出（快到期的前一天），最急的在左邊。紅色＝快到期，黃色＝${nx ? '後天' : '明天'}就快到期`;
    $('shopDays-' + id).innerHTML = dayM.size ? `<div class="day-cols">${[...dayM.keys()].sort((a, b) => b - a).map(nDay => {
      const items = [...dayM.get(nDay).values()].sort((a, b) => productOrder(a.product, b.product) || cmp(a.batch, b.batch));
      return `<div class="day-col"><div class="day-col-head">第 ${nDay} 天 <span class="who">${fmt(sumQ(items, x => x.q))} 個</span></div><ul>${items.map(x => { const so = sellOf(x.product), last = nDay >= so.days, b = guessLabel(x), gs = x.guess && x.batch; return `<li title="${esc(`${x.product}｜批號 ${b}${gs ? guessWhy(x) : ''}${x.fix ? `（照 ${md(x.fix)} 閉店的 POS 批號庫存表校正）` : ''}`)}"><span class="day-item"><span>${esc(shortName(x.product))}</span><span class="mono day-batch">${esc(b)}${gs ? ' 推定' : ''}</span></span><span class="pill ${nDay >= so.warnFrom ? 'critical' : 'due'}">${fmt(x.q)}${last ? '・最後一天' : ''}</span></li>`; }).join('')}</ul></div>`;
    }).join('')}</div>` : '<p class="who">沒有快到期的庫存</p>';
    // 紀錄：每個品號一列
    const groups = groupByProduct(recs.map(r => ({ ...r, kind: shopTypeLabel(r), btxt: r.type === 'in' ? shopInText(r, plan) : r.batch })), $('shopRecFilter-' + id).value, ['date', 'kind', 'note', 'btxt', 'expiryDate']);
    const unkN = recs.filter(r => shopUnknownQ(r, plan) > 0).length;
    $('shopRecCount-' + id).textContent = `共 ${groups.length} 項產品、${recs.length} 筆紀錄；每個品號一列，日期新的在前（綠＝入貨、黃＝有批號不明、紅＝有缺口），「推定」＝照總公司出貨扣批推算的批號（期初現貨照門市 POS 賣出的批號推算），點「明細」看每一筆或更正批號${unkN ? `；有 ${unkN} 筆入貨的批號推不出來（總公司當天這個品號的出貨不夠分）` : ''}`;
    $('shopRecs-' + id).innerHTML = table(['產品', '紀錄（日期新到舊）', '入貨#', '銷售#', '報廢#', '缺口#', '明細'], groups.map(g => {
      const by = t => sumQ(g.recs.filter(r => r.type === t)), short = sumQ(g.recs, r => (L.outs.get(r.id) || {}).short || 0), more = g.recs.length > CHIP_MAX ? `<button type="button" class="pill other exp-chip linkchip" data-action="shop-detail" data-shop="${id}" data-id="${esc(g.product)}">還有 ${g.recs.length - CHIP_MAX} 筆…</button>` : '';
      return `<tr>${td(`<strong>${esc(g.product)}</strong>`)}<td class="exp-cell"><div class="exp-chips">${g.recs.slice(0, CHIP_MAX).map(r => shopChip(r, L.outs.get(r.id), plan)).join('')}${more}</div></td><td class="num">${fmt(by('in'))}</td><td class="num">${fmt(by('sale'))}</td><td class="num">${fmt(by('waste'))}</td><td class="num">${short ? badge(fmt(short), 'bad') : '—'}</td>${td(`<button type="button" class="btn small" data-action="shop-detail" data-shop="${id}" data-id="${esc(g.product)}">明細</button>`)}</tr>`;
    }), `${s.name}門市還沒有紀錄`);
  }
}
async function openShopDetail(sid, product) {
  if (!SHOPS.some(s => s.id === sid)) return;
  const L = shopLedger(sid), u = esc(getUnit(product)), canEdit = can(shopPerm(sid)), plan = shopBatchPlan();
  const rows = data.shops.filter(r => r.shop === sid && r.product === product).sort((a, b) => cmp(b.date, a.date) || b.seq - a.seq);
  const html = table(['日期', '類別', '批號', '數量#', '門市到期日／扣除', '缺口#', '備註', '登錄人', ...(canEdit ? ['管理'] : [])], rows.map(r => {
    const o = L.outs.get(r.id), isIn = r.type === 'in', pt = String(r.id).startsWith('pt-');
    const bcell = isIn ? (r.batch ? `<span class="mono">${esc(r.batch)}</span>${r.editBy ? ' <span class="pill ok">已更正</span>' : ''}` : `<span class="mono">${esc(shopInText(r, plan))}</span>`) : `<span class="mono">${esc(r.batch || '先到期先扣')}</span>`;
    const btns = [isIn ? `<button type="button" class="btn small" data-action="shop-batch" data-shop="${sid}" data-id="${esc(r.id)}">${r.batch ? '改批號' : '更正批號'}</button>` : '', pt ? (String(r.id).startsWith('pt-in-') ? '<span class="pill other" title="揀貨總表帶入的數量，要修改請在揀貨總表改後再帶入一次">揀貨總表</span>' : '<span class="pill other" title="入口網站同步的數量，要修改請在入口網站改後再同步">入口網站</span>') : `<button type="button" class="btn small danger" data-action="shop-delete" data-shop="${sid}" data-id="${esc(r.id)}">刪除</button>`].filter(Boolean).join('');
    return `<tr>${tdm(r.date)}${td(esc(shopTypeLabel(r)))}${td(bcell)}<td class="num">${fmt(r.quantity)} ${u}</td>${td(esc(isIn ? '可販售到 ' + shopExp(r) + (shopFrom(r) !== r.date ? `（總公司 ${shopFrom(r)} 轉出）` : '') : (o && shopPartsText(o.parts)) || '—'))}<td class="num">${o && o.short ? fmt(o.short) : '—'}</td>${td(esc(r.note || '—'))}${tdWho(r)}${canEdit ? td(`<div class="segment">${btns}</div>`) : ''}</tr>`;
  }));
  await modal({ title: `${shopName(sid)}門市「${product}」的紀錄（${rows.length} 筆）`, html: `<div class="table-scroll">${html}</div>`, ok: '關閉', wide: true, noCancel: true });
}
// 更正入貨的批號：填貨上標籤的批號（整筆都是這個批號）；清空＝改回自動推定
async function editShopBatch(sid, id) {
  closeModal();
  if (!can(shopPerm(sid))) return;
  const r = data.shops.find(x => x.id === id && x.shop === sid && x.type === 'in'); if (!r) return;
  const pool = (hqShipBatches(calculateLedger()).get(shopFrom(r) + '|' + baseCode(r.product)) || []).filter(p => p.batch);
  const om = new Map(pool.map(p => [p.batch, `總公司 ${shopFrom(r)} 出貨 ${fmt(p.qty)} 個`]));
  for (const x of factoryBatches(r.product)) if (!om.has(x.batch)) om.set(x.batch, `工廠 ${x.date} 入庫`);
  const opts = [...om.entries()];
  const res = await modal({ title: `更正入貨批號：${r.product}`, ok: '儲存',
    html: `<p>${esc(`${shopName(sid)}門市｜${r.date} 入貨 ${fmt(r.quantity)} ${getUnit(r.product)}｜可販售到 ${shopExp(r)}`)}</p><p class="modal-note">目前：${esc(shopInText(r))}。填貨上標籤的批號（這筆全部都是這個批號）；如果其實是好幾個批號，請把這筆刪掉，一個批號登錄一筆。清空＝改回自動推定。可販售日期不會變（照入貨日算）。</p><div class="field"><label for="sb-batch">批號</label><input id="sb-batch" list="sb-list" value="${esc(r.batch || '')}" placeholder="例如 CKAS1B08" maxlength="30" autocomplete="off" style="text-transform:uppercase"><datalist id="sb-list">${opts.map(([v, l]) => `<option value="${esc(v)}" label="${esc(l)}"></option>`).join('')}</datalist></div><p class="modal-error" hidden></p>`,
    collect: b => ({ batch: cleanBatch(b.querySelector('#sb-batch').value) }) });
  if (!res || res.batch === (r.batch || '')) return;
  act(() => { const { scan, ...rest } = r; FEStore.save('shop', { ...rest, batch: res.batch, ...stampEdit() }); toast(res.batch ? `已更正為批號 ${res.batch}，門市庫存已重算` : '已改回自動推定，門市庫存已重算'); });
}
async function deleteShopRec(sid, id) {
  closeModal();
  if (!can(shopPerm(sid))) return;
  const r = data.shops.find(x => x.id === id && x.shop === sid); if (!r) return;
  if (!await modal({ title: '刪除這筆門市紀錄？', html: `<p>${esc(`${shopName(sid)}門市｜${r.date}｜${shopTypeLabel(r)} ${r.product}${r.batch ? ' 批號 ' + r.batch : ''} ${fmt(r.quantity)} ${getUnit(r.product)}${r.type === 'in' ? '｜可販售到 ' + shopExp(r) : ''}`)}</p><p class="modal-note">刪除後，這間門市的庫存與扣除會重新計算。</p>`, ok: '刪除', danger: true })) return;
  act(() => { FEStore.remove('shop', r.id); toast('已刪除，門市庫存已重算'); });
}
/* ---------- 門市出庫（揀貨總表）→ 門市入貨 ----------
   雲端後端讀「揀貨總表」每天的排單表（MMDD排），照「商品總計」分頁同樣的條件加總各門市的出庫量（京站、A11、東橋…）；
   這裡把 A11、京站、東橋 的數量存成門市「入貨」：id pt-in-門市-日期-品號，同一天同一個品號一筆，重複帶入會更新、總表刪掉的會移除。
   批號留空＝照總公司當天的出貨扣批自動推定；門市人員更正過的批號會保留。入貨日＝出庫那天，到期日＝入貨日＋門市保存天數。
   只帶入同步品號開頭（CK、CC…）的產品，擺盤不帶；總公司沒有這些產品的出貨資料就推不出批號。 */
const canStoreOut = sid => can('ship') || can(shopPerm(sid));
// 門市出庫量從哪裡讀（2026-12-02 起）：STORE_API_FROM（含）以後的排單日讀入口網站 API 3（store-outbound：每天 × 門市 × 完整品號含烙印，
// 組合品附訂單單號；跟物管駕駛艙「商品總計」列印的出庫量同一套算法，門市申請的補量有算），以前的日子照舊讀揀貨總表（雲端後端 storeOut）。
// 回傳跟 storeOut 一樣的格式 { 日期: { found, stores: { 門市名: [[品號, 品名, 數量]] }, orders: { 門市名: { 品名: { 訂單單號: 數量 } } }, hq: {} } }；
// API 沒有「總公司訂的門市單」（hq，商品總計本來就不算），所以 hq 是空的。總表沒開帳的日子 closed（當成那天沒有寄門市，不提醒）
const STORE_API_FROM = '2026-11-30';
async function fetchStoreOutDays(dates) {
  const days = {}, api = [...new Set(dates)].filter(d => d >= STORE_API_FROM).sort(), old = [...new Set(dates)].filter(d => d < STORE_API_FROM);
  if (old.length) Object.assign(days, (await FEAuth.api('storeOut', { dates: old })).days || {});
  for (let i = 0; i < api.length;) {
    let j = i; while (j + 1 < api.length && dayDiff(api[i], api[j + 1]) < 14) j++; // API 一次最多 14 天
    const d = await exportApi('store-outbound', { from: api[i], to: api[j], store: SHOPS.map(s => s.name).join(','), prefix: portalPrefixes().join(',') });
    const st = new Map((d.days || []).map(x => [x.date, x.status]));
    for (const ds of api.slice(i, j + 1)) days[ds] = !st.has(ds) ? { found: false, why: '入口網站沒有回傳這天' } : st.get(ds) == null ? { found: false, closed: true, why: '這天總表沒開帳' } : { found: true, api: true, stores: {}, orders: {}, hq: {} };
    for (const r of d.rows || []) {
      const v = days[r.date], shop = SHOPS.find(s => s.name === clean(r.storeCode)); if (!v || !v.found || !shop) continue;
      const code = clean(r.productCode).toUpperCase(), name = clean(r.productName), q = Number(r.quantity); if (!code || !(q > 0)) continue;
      (v.stores[shop.name] = v.stores[shop.name] || []).push([code, name, q]);
      const os = (Array.isArray(r.orders) ? r.orders : []).filter(x => orderNo(x && x.orderNo) && Number(x.quantity) > 0); if (!os.length) continue;
      const om = v.orders[shop.name] = v.orders[shop.name] || {}, o = om[name] = om[name] || {};
      for (const x of os) { const k = orderNo(x.orderNo); o[k] = clampQty((o[k] || 0) + Number(x.quantity)); }
    }
    i = j + 1;
  }
  return days;
}
const storeOutErr = e => e && e.code === 'unknown_action' ? '雲端後端還沒更新' : /不支援的資料種類/.test((e && e.message) || '') ? '雲端後端還沒更新（要部署新版才能讀門市出庫量 API）' : exportErr(e);
const storeOutMeta = () => FEStore.get('settings', 'storeout') || {};
let storeOutBusy = false, storeOutOldWarned = false;
// 帶入今天和最近 3 天的門市出庫（跟「商品總計」看到的一樣）：入口網站 API 建議每天重讀最近 3 天（鎖帳前數字會變），
// 2026-12-02 起已經帶入過的日子也重讀、照最新的數字更新（門市確認過的批號保留）。門市入貨日＝排單日
function storeOutDates() {
  const t = TODAY(), from = syncFromDate();
  return [3, 2, 1, 0].map(k => addDays(t, -k)).filter(d => !from || d >= from);
}
async function syncStoreOut(dates, { quiet = false, delay = 0 } = {}) {
  if (storeOutBusy || !window.FEAuth || !FEAuth.user() || loading()) return;
  if (!SHOPS.some(x => canStoreOut(x.id))) { if (!quiet) toast('你沒有「出貨」或門市的權限，不能帶入門市入貨', true); return; }
  dates = [...new Set((dates || []).filter(isDate))].sort().slice(-31);
  if (!dates.length) return;
  storeOutBusy = true;
  const t0 = Date.now(), say = (msg, err = false, ms = 9000) => setTimeout(() => toast(msg, err, ms), Math.max(0, delay - (Date.now() - t0)));
  if (!quiet) toast('正在讀取門市出庫量…', false, 30000);
  try {
    let j;
    try { j = { days: await fetchStoreOutDays(dates) }; }
    catch (e) {
      if (!quiet || !storeOutOldWarned) say('門市出庫量讀取失敗：' + storeOutErr(e), true, 10000);
      if (quiet) storeOutOldWarned = true;
      return;
    }
    const prefixes = portalPrefixes(), byCode = new Map(), byName = new Map(), newProducts = [];
    for (const p of data.products) { if (p.virtual) continue; const c = productCodeOf(p.name), nm = clean(p.name.slice(c.length)); if (!byCode.has(c)) byCode.set(c, p); if (nm && !byName.has(nm)) byName.set(nm, p); }
    const productFor = (code, name) => {
      const p = code ? byCode.get(code) : byName.get(name);
      if (p || !code || !CODE_RE.test(code)) return p || null;
      const nm = `${code} ${name}`.trim(), np = { id: productId(nm), name: nm, unit: '個', shelfDays: data.settings.defaultShelf, lowStock: 0 };
      byCode.set(code, np); if (name && !byName.has(name)) byName.set(name, np); newProducts.push(np); return np;
    };
    const existing = new Map(data.shops.filter(r => String(r.id).startsWith('pt-in-')).map(r => [r.id, r]));
    const saves = [], removes = [], who = myName(), at = nowIso(), cnt = Object.fromEntries(SHOPS.map(x => [x.id, 0])), qn = Object.fromEntries(SHOPS.map(x => [x.id, 0])), notFound = [], unknown = new Set();
    for (const ds of dates) {
      const d = (j.days || {})[ds];
      // 週末等沒有排單的日子，排單表是空的（沒有取貨門市欄）、或總表沒開帳（API）：當成那天沒有寄門市，不提醒、也不動已經帶入的紀錄
      if (!d || !d.found) { if (!(d && (d.closed || /找不到取貨門市或其他附註/.test(d.why || '')))) notFound.push(ds); continue; }
      const want = new Set();
      for (const sh of SHOPS) {
        if (!canStoreOut(sh.id)) continue;
        const merged = new Map(), ords = new Map(), shopOrders = (d.orders || {})[sh.name] || {};
        for (const x of ((d.stores || {})[sh.name] || [])) {
          if (!Array.isArray(x)) continue;
          const code = clean(x[0]), name = clean(x[1]), q = Number(x[2]);
          if (!(q > 0) || q >= 1e7 || isExcluded(name) || (code && !prefixes.includes(codePrefix(code)))) continue;
          const p = productFor(code, name);
          if (!p) { unknown.add(name); continue; }
          if (!prefixes.includes(codePrefix(productCodeOf(p.name))) || isExcluded(p.name)) continue;
          merged.set(p.name, clampQty((merged.get(p.name) || 0) + q));
          // 組合品是哪幾張訂單寄來的（POS 匯入時用訂單單號把 6原＋烙印 組回組合品）
          const on = shopOrders[name];
          if (on && typeof on === 'object') { const o = ords.get(p.name) || {}; for (const [k, v] of Object.entries(on)) { const n = Number(v); if (ORDER_RE.test(k) && n > 0) o[k] = clampQty((o[k] || 0) + n); } ords.set(p.name, o); }
        }
        const hasOrders = !!d.orders; // 後端有回傳訂單單號（新版後端）才記；舊版後端不動原本的紀錄
        for (const [pname, q] of merged) {
          const id = `pt-in-${sh.id}-${ds}-${productCodeOf(pname)}`, old = existing.get(id), o = ords.get(pname);
          want.add(id); cnt[sh.id]++; qn[sh.id] = clampQty(qn[sh.id] + q);
          let rec = old ? { ...old, product: pname, quantity: q } : { id, shop: sh.id, type: 'in', date: ds, fromDate: ds, product: pname, quantity: q, batch: '', expiryDate: shopExpiryFor(pname, ds), note: d.api ? '入口網站：門市出庫量' : '揀貨總表：門市出庫', seq: nextSeq(), by: who, at };
          if (hasOrders && productCodeOf(pname).includes('|')) { const { orders: _o, ...rest } = rec; rec = { ...rest, orders: o && Object.keys(o).length ? o : {} }; }
          if (!old || old.quantity !== q || old.product !== pname || JSON.stringify(old.orders || null) !== JSON.stringify(rec.orders || null)) saves.push(rec);
        }
      }
      for (const [id, r] of existing) if (r.date === ds && !want.has(id) && canStoreOut(r.shop)) removes.push(id);
    }
    const changed = saves.length + removes.length, found = dates.filter(d => !notFound.includes(d));
    act(() => {
      if (newProducts.length) FEStore.saveMany('products', newProducts.map(p => ({ id: p.id, name: p.name, unit: p.unit, shelfDays: p.shelfDays, lowStock: 0 })));
      if (saves.length) FEStore.saveMany('shop', saves);
      if (removes.length) FEStore.removeMany('shop', removes);
      FEStore.save('settings', { id: 'storeout', at: Date.now(), by: who, first: dates[0], last: dates[dates.length - 1], days: found.length, counts: cnt, qty: qn, notFound, changed, unknown: [...unknown].slice(0, 20) });
    });
    if (quiet && !changed) return;
    const range = dates.length === 1 ? shortDate(dates[0]) : `${shortDate(dates[0])}～${shortDate(dates[dates.length - 1])}`;
    const parts = SHOPS.filter(x => canStoreOut(x.id)).map(x => `${x.name} ${cnt[x.id]} 項（${fmt(qn[x.id])} 個）`).join('、');
    const notes = [notFound.length ? `${notFound.map(shortDate).join('、')} 還沒有出庫資料，沒有帶入` : '', unknown.size ? `${unknown.size} 個品名對不到產品（${[...unknown].slice(0, 3).join('、')}${unknown.size > 3 ? '…' : ''}）` : '', newProducts.length ? `新增產品 ${newProducts.length} 項` : ''].filter(Boolean).join('；');
    say(`門市入貨已從${dates.some(x => x >= STORE_API_FROM) ? '入口網站門市出庫量' : '揀貨總表'}帶入（${range}）：${parts}${changed ? '' : '（數字都沒變）'}。批號照總公司當天的出貨扣批自動推定${notes ? '。' + notes : ''}`, false, 12000);
  } finally { storeOutBusy = false; }
}
function renderStoreOutInfo() {
  const el = $('storeOutInfo'); if (!el) return;
  const m = storeOutMeta();
  el.textContent = m.at ? `上次帶入：${new Date(m.at).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}（${m.by || '—'}）${m.first === m.last ? shortDate(m.first) : `${shortDate(m.first)}～${shortDate(m.last)}`}：${SHOPS.map(x => `${x.name} ${(m.counts || {})[x.id] || 0} 項`).join('、')}${(m.notFound || []).length ? `；${m.notFound.map(shortDate).join('、')} 沒有出庫資料` : ''}${(m.unknown || []).length ? `；對不到產品：${m.unknown.slice(0, 5).join('、')}` : ''}` : '還沒有帶入過。按右邊的按鈕，或入口網站自動同步時會一起帶入最近 3 天。';
}
/* ---------- 門市入貨確認 ----------
   總公司那天寄門市的這個品號只有一個批號（扣掉交易明細客人的之後）→ 自動確認；出了好幾個批號 → 門市看盒子上的批號，跟推定的一樣按「確認」，不一樣就點正確的批號。
   確認的數量存在入貨紀錄的 scan，其他門市推定時會先扣掉。 */
const rcvDate = {};
// 總公司某天可能出給門市的批號：前一天結束還有的現貨（與半成品，當天轉現貨的批號）＋當天新做的
let candMemo = null;
function hqCandidates(product, date) {
  if (!candMemo || candMemo.data !== data) candMemo = { data, led: new Map(), out: new Map() };
  const key = product + '|' + date; if (candMemo.out.has(key)) return candMemo.out.get(key);
  const led = d => { if (!candMemo.led.has(d)) candMemo.led.set(d, calculateLedger(d)); return candMemo.led.get(d); };
  const lab = l => l.expiryDate === NO_EXPIRY ? '' : (l.pool === 'stock' || (l.batch && l.batch !== '—') ? l.batch : makeBatch(product, date) || ''), set = new Set();
  for (const l of led(addDays(date, -1)).lots) if (l.product === product && l.remaining > 1e-7 && l.expiryDate >= date) { const b = lab(l); if (b) set.add(b); }
  for (const l of led(date).lots) if (l.product === product && l.entryDate === date) { const b = lab(l); if (b) set.add(b); }
  const out = [...set].sort(); candMemo.out.set(key, out); return out;
}
function rcvDay(sid) { if (isDate(rcvDate[sid])) return rcvDate[sid]; const t = TODAY(), ds = [...new Set(data.shops.filter(r => r.shop === sid && r.type === 'in' && !r.aud && r.date <= t).map(r => r.date))].sort(); return ds.length ? ds[ds.length - 1] : t; }
// 待確認品項：每個可能的批號一格數量（先填推定的），門市照盒子上的批號改數量，合計要等於入貨數量，再按「確認」
// rcvDraft：還沒按確認前改的數量（畫面重新整理時保留）
const rcvDraft = {};
function renderReceive(sid, plan) {
  const day = rcvDay(sid), di = $('rcvDate-' + sid); if (document.activeElement !== di) di.value = day;
  const recs = data.shops.filter(r => r.shop === sid && r.type === 'in' && !r.aud && r.date === day).sort((a, b) => productOrder(a.product, b.product)), edit = can(shopPerm(sid));
  const shipPools = recs.length ? hqShipBatches(calculateLedger()) : new Map();
  let done = 0, auto = 0, wait = 0;
  const rows = recs.map(r => {
    const parts = plan.get(r.id) || [], conf = parts.filter(p => p.confirmed), guess = parts.filter(p => !p.confirmed && !p.unknown), unk = parts.filter(p => p.unknown);
    const cq = sumQ(conf, p => p.qty), allAuto = conf.length && conf.every(p => p.auto), manual = shopConfirmedQ(r) > 0, pending = cq < r.quantity - 1e-7 && (guess.length || unk.length);
    let st;
    if (!pending) { st = allAuto ? badge('自動確認（寄門市的只有一個批號）', 'ok') : badge('已確認', 'ok'); if (allAuto) auto++; else done++; }
    else { st = cq > 0 ? badge(`已確認 ${fmt(cq)}／${fmt(r.quantity)}`, 'due') : badge('待確認', 'bad'); wait++; }
    const md2 = b => batchMd(b) ? `${batchMd(b)} ` : '';
    const chips = [...conf.map(p => `<span class="pill ok exp-chip">${esc(md2(p.batch))}<span class="mono">${esc(p.batch)}</span> ×${fmt(p.qty)}${p.auto ? ' <span class="guess">自動</span>' : ''}</span>`), ...guess.map(p => `<span class="pill other exp-chip">${esc(md2(p.batch))}<span class="mono">${esc(guessLabel(p))}</span> ×${fmt(p.qty)} <span class="guess">推定</span></span>`), ...unk.map(p => `<span class="pill due exp-chip">批號不明 ×${fmt(p.qty)}</span>`)].join('');
    let ops = '';
    if (edit && pending) {
      // 可以填的批號：總公司那天出的＋那天可能出的；先填「已確認＋推定」的數量
      const shippedB = (shipPools.get(shopFrom(r) + '|' + baseCode(r.product)) || []).map(p => p.batch).filter(Boolean);
      const pre = {}; for (const p of parts) if (p.batch && !p.unknown) pre[p.batch] = clampQty((pre[p.batch] || 0) + p.qty);
      const alt = [...new Set([...Object.keys(pre), ...shippedB, ...hqCandidates(r.product, shopFrom(r))])].sort(), dr = rcvDraft[r.id] || {};
      const val = b => b in dr ? dr[b] : (pre[b] || 0), sum = clampQty(alt.reduce((t, b) => t + (Number(val(b)) || 0), 0));
      ops = `<div class="rq-row">${alt.map(b => `<label class="rq" title="批號 ${esc(b)}${batchDate(b) ? '，製造日期 ' + batchDate(b) : ''}">${batchMd(b) ? `<b>${esc(batchMd(b))}</b> ` : ''}<span class="mono rq-b">${esc(b)}</span><input type="number" inputmode="numeric" min="0" max="${r.quantity}" step="1" value="${esc(val(b))}" data-rq="${esc(r.id)}" data-batch="${esc(b)}" aria-label="${esc(b)} 數量"></label>`).join('')}<span class="rq-sum${Math.abs(sum - r.quantity) > 1e-7 ? ' bad' : ''}" data-rqsum="${esc(r.id)}" data-total="${r.quantity}">合計 ${fmt(sum)}／${fmt(r.quantity)}</span><button type="button" class="btn small primary" data-action="rcv-confirm" data-shop="${sid}" data-id="${esc(r.id)}" title="照左邊填的數量確認">確認</button></div>`;
    }
    if (edit && manual) ops += `<button type="button" class="btn small danger" data-action="rcv-clear" data-shop="${sid}" data-id="${esc(r.id)}">清除</button>`;
    // 品項待確認（入庫單多收、揀貨總表找不到品名）：門市選實際是一般品還是哪一種烙印
    if (r.pend) { const opts = data.products.filter(p => !p.virtual && !isExcluded(p.name) && baseCode(p.name) === baseCode(r.product)).sort((a, b) => productOrder(a.name, b.name)); ops = (edit ? `<div class="rq-row"><select data-pendsel="${esc(r.id)}" aria-label="實際品項">${opts.map(p => `<option value="${esc(p.name)}"${p.name === r.product ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}</select><button type="button" class="btn small primary" data-action="pend-confirm" data-shop="${sid}" data-id="${esc(r.id)}">確認品項</button></div>` : '') + ops; }
    return `<tr>${td(r.pend ? `<strong>${esc(baseCode(r.product))}</strong> ${badge('品項待確認', 'due')}<br><span class="who">入庫單多收，請選實際品項</span>` : `<strong>${esc(r.product)}</strong>${r.xfrom ? `<br><span class="who">由${esc(shopName(r.xfrom))}調入</span>` : ''}`)}<td class="num">${fmt(r.quantity)}</td>${td(st)}<td class="exp-cell"><div class="exp-chips">${chips || '<span class="who">—</span>'}</div></td><td class="exp-cell">${ops}</td></tr>`;
  });
  $('rcvInfo-' + sid).textContent = recs.length ? `${day} 入貨 ${recs.length} 項：自動確認 ${auto} 項（總公司那天寄門市的只有一個批號）、門市已確認 ${done} 項、待確認 ${wait} 項（寄門市的有好幾個批號）。待確認的照門市出庫單的「製造日期」（或盒子上的批號）填每個日期幾個（已先填推定的），合計對了按「確認」` : `${day} 沒有入貨紀錄`;
  $('rcvList-' + sid).innerHTML = table(['產品', '入貨#', '狀態', '批號（綠＝已確認、灰＝推定）', '每個製造日期（批號）幾個 → 確認'], rows, `${day} 沒有入貨紀錄`);
}
// 改數量：記到 rcvDraft，更新那一列的合計
function rcvInput(el) {
  const id = el.dataset.rq, b = el.dataset.batch; (rcvDraft[id] = rcvDraft[id] || {})[b] = el.value === '' ? '' : Number(el.value);
  const row = el.closest('tr'), sumEl = row && row.querySelector('[data-rqsum]'); if (!sumEl) return;
  const sum = clampQty([...row.querySelectorAll('[data-rq]')].reduce((t, x) => t + (Number(x.value) || 0), 0)), total = Number(sumEl.dataset.total);
  sumEl.textContent = `合計 ${fmt(sum)}／${fmt(total)}`; sumEl.classList.toggle('bad', Math.abs(sum - total) > 1e-7);
}
// 按「確認」：照那一列填的每個批號數量存成已確認（合計要等於入貨數量）
function rcvConfirm(sid, id, btn) {
  if (!can(shopPerm(sid))) return;
  const r = data.shops.find(x => x.id === id && x.shop === sid); if (!r) return;
  const row = btn && btn.closest('tr'), inputs = row ? [...row.querySelectorAll('[data-rq]')] : [], scan = {};
  for (const x of inputs) { const n = Number(x.value); if (x.value === '' || !Number.isFinite(n) || n < 0) { toast('數量要填 0 以上的數字', true); return; } if (n > 0) scan[x.dataset.batch] = clampQty((scan[x.dataset.batch] || 0) + n); }
  const sum = sumQ(Object.values(scan), v => v);
  if (Math.abs(sum - r.quantity) > 1e-7) { toast(`${r.product}：每個批號加起來要等於入貨 ${fmt(r.quantity)} 個（現在是 ${fmt(sum)} 個）`, true, 6000); return; }
  act(() => {
    const { batch: _b, ...rest } = r; FEStore.save('shop', { ...rest, batch: '', scan, ...stampEdit() }); delete rcvDraft[r.id];
    toast(`已確認 ${r.product}：${Object.entries(scan).map(([b, q]) => `${b}×${fmt(q)}`).join('、')}`);
  });
}
function saveScan(r, batch, n) {
  const c = shopConfirmed(r), left = clampQty(r.quantity - sumQ(Object.values(c), v => v)), add = clampQty(Math.min(n, left));
  if (add <= 0) return 0;
  const { batch: _b, ...rest } = r, scan = { ...c }; scan[batch] = clampQty((scan[batch] || 0) + add);
  FEStore.save('shop', { ...rest, batch: '', scan, ...stampEdit() });
  return add;
}
function rcvPick(sid, id, batch) {
  if (!can(shopPerm(sid))) return;
  const r = data.shops.find(x => x.id === id && x.shop === sid); if (!r) return;
  act(() => { const n = saveScan(r, batch, r.quantity); toast(`${r.product}：${fmt(n)} 個設成 ${batch}`); });
}
function rcvClear(sid, id) {
  if (!can(shopPerm(sid))) return;
  const r = data.shops.find(x => x.id === id && x.shop === sid); if (!r) return;
  delete rcvDraft[r.id];
  act(() => { const { scan, ...rest } = r; FEStore.save('shop', { ...rest, batch: '', ...stampEdit() }); toast(`已清除 ${r.product} 的確認，改回自動推定`); });
}
/* ---------- 拍門市出庫單辨識 ----------
   用手機拍（或選）門市出庫單的照片 → 在瀏覽器裡用 Tesseract.js（繁體中文＋英數字，第一次會下載辨識資料約 30MB，之後留在手機裡）辨識文字
   → 每一行找品號（對照 App 的品號）、數量（2.00）、製造日期（11月13日）→ 批號＝品號碼＋製造日期（現貨批號就是用轉現貨那天編的）
   → 預覽可以修改 → 套用：同一個品號各製造日期的數量存成那天入貨的「已確認」。照片只在手機上辨識，不會上傳。 */
let ocrLibPromise = null;
function loadOcr() {
  if (window.Tesseract) return Promise.resolve(window.Tesseract);
  if (!ocrLibPromise) ocrLibPromise = new Promise((res, rej) => { const sc = document.createElement('script'); sc.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js'; sc.onload = () => window.Tesseract ? res(window.Tesseract) : rej(Error('辨識元件載入失敗')); sc.onerror = () => { ocrLibPromise = null; rej(Error('辨識元件載入失敗，請確認網路')); }; document.head.appendChild(sc); });
  return ocrLibPromise;
}
// 照片前處理：放大或縮小到適合辨識的寬度、轉灰階、加強對比
async function ocrPrepare(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(Error('讀不到這張照片')); i.src = url; });
    const k = Math.min(2.5, Math.max(0.4, 1300 / img.width)), c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
    const g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(img, 0, 0, c.width, c.height);
    const d = g.getImageData(0, 0, c.width, c.height), px = d.data;
    for (let i = 0; i < px.length; i += 4) { const y = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2], v = y > 160 ? 255 : y < 100 ? 0 : (y - 100) * 4.25; px[i] = px[i + 1] = px[i + 2] = v; }
    g.putImageData(d, 0, 0); return c;
  } finally { URL.revokeObjectURL(url); }
}
// 從辨識出的文字讀出日期與每一行（品號、數量、製造日期）
function parseSlip(text, fallbackDate, hasRecs = () => true) {
  const codes = [...new Set(data.products.filter(p => !p.virtual).map(p => productCodeOf(p.name).split('|')[0]))].sort((a, b) => b.length - a.length);
  const res = codes.map(c => [c, new RegExp(c.replace(/[-]/g, '-?'))]);
  const T = String(text || '').replace(/[－—–]/g, '-');
  // 日期：表頭「日期 2026/11/13」或單號「…20261113010」；年份讀錯（差很多）就用今年；那天沒有入貨就用預設的入貨日
  const fix = (y, m, d) => { const now = TODAY(); let ds = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`; if (!isDate(ds)) return ''; if (Math.abs(dayDiff(now, ds)) > 60) { const alt = `${now.slice(0, 4)}-${ds.slice(5)}`; ds = isDate(alt) && Math.abs(dayDiff(now, alt)) <= 60 ? alt : ''; } return ds; };
  const cands = [];
  for (const m of T.matchAll(/(20\d{2})\s*[\/.\-年]\s*(\d{1,2})\s*[\/.\-月]\s*(\d{1,2})/g)) cands.push(fix(m[1], Number(m[2]), Number(m[3])));
  for (const m of T.matchAll(/[A-Z]{0,3}(20\d{2})(\d{2})(\d{2})\d{3}/g)) cands.push(fix(m[1], Number(m[2]), Number(m[3])));
  const okDates = cands.filter(Boolean);
  const date = okDates.find(hasRecs) || (hasRecs(fallbackDate) ? fallbackDate : okDates[0]) || fallbackDate;
  // 品號比對：先完全一樣；再校正常見錯字（O→0、L/I→1、S→5、B→8、Z→2、G→6）；再從那天的入貨品項找只差一個字、而且只有一個的
  const norm = c => c.replace(/-/g, '');
  const dayCodes = [...new Set(typeof window.dayCodesOf === 'function' ? window.dayCodesOf(date) : [])];
  const lev = (x, y) => { const d = Array.from({ length: x.length + 1 }, (_, i) => [i]); for (let j = 1; j <= y.length; j++) d[0][j] = j; for (let i = 1; i <= x.length; i++) for (let j = 1; j <= y.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1)); return d[x.length][y.length]; };
  const fixDigits = t => t.slice(0, 2) + t.slice(2).replace(/[OQD]/g, '0').replace(/[LIJ|!]/g, '1').replace(/S/g, '5').replace(/B/g, '8').replace(/Z/g, '2').replace(/G/g, '6');
  const lines = [];
  for (const raw of T.split(/\n/)) {
    const L = raw.toUpperCase().replace(/[|｜]/g, ' '), flat = L.replace(/\s+/g, '');
    const dm = raw.match(/(\d{1,2})\s*[月HB目]\s*(\d{1,2})\s*[日HB目曰]?/), qm = raw.match(/(\d{1,4})[.,](\d{1,2})(?!\d)/);
    let code = '', how = 'exact';
    const hit = res.find(([, re]) => re.test(flat)); if (hit) code = hit[0];
    if (!code && (dm || qm)) {
      const pre = (raw.split(/[\u3400-\u9fff|｜]/)[0] || '').toUpperCase().replace(/[^A-Z0-9-]/g, ''), tok = fixDigits(pre.replace(/-/g, ''));
      if (tok.length >= 3) {
        const exact = codes.find(c => norm(c) === tok);
        if (exact) { code = exact; how = 'fixed'; }
        else { const near = list => list.filter(c => lev(tok, norm(c)) <= 1), n1 = near(dayCodes), pick = n1.length === 1 ? n1 : (n1.length ? [] : near(codes)); if (pick.length === 1) { code = pick[0]; how = 'guess'; } else { code = pre || tok; how = 'unknown'; } }
      }
    }
    if (!code) continue;
    let mfg = '';
    if (dm) { let y = Number(date.slice(0, 4)); const mo = Number(dm[1]); if (mo > Number(date.slice(5, 7)) + 1) y--; const ds = `${y}-${String(mo).padStart(2, '0')}-${String(Number(dm[2])).padStart(2, '0')}`; if (isDate(ds)) mfg = ds; }
    lines.push({ code, qty: qm ? Number(qm[1]) : 0, mfg, how, raw: raw.trim().slice(0, 60) });
  }
  // 刪去法：讀不清楚的行，那天的入貨裡還沒對到、字形接近（差 2 個字以內）而且只有一個的品號，就猜它
  const used = new Set(lines.filter(x => x.how !== 'unknown').map(x => x.code));
  for (const x of lines.filter(x => x.how === 'unknown')) { const tok = fixDigits(x.code.replace(/[^A-Z0-9]/g, '')), left = dayCodes.filter(c => !used.has(c) && lev(tok, norm(c)) <= 2); if (left.length === 1) { x.code = left[0]; x.how = 'guess'; used.add(left[0]); } }
  return { date, lines };
}
async function ocrSlip(sid, file) {
  if (!can(shopPerm(sid)) || !file) return;
  toast('準備辨識…（第一次會下載辨識資料，約 30MB，請稍等）', false, 120000);
  let text = '';
  try {
    const T = await loadOcr(), canvas = await ocrPrepare(file);
    const w = await T.createWorker('chi_tra+eng', 1, { logger: m => { if (m.status === 'recognizing text') toast(`辨識中… ${Math.round((m.progress || 0) * 100)}%`, false, 120000); else if (/load|download/i.test(m.status || '')) toast(`下載辨識資料… ${Math.round((m.progress || 0) * 100)}%（只有第一次）`, false, 120000); } });
    try { await w.setParameters({ preserve_interword_spaces: '1' }); text = (await w.recognize(canvas)).data.text || ''; } finally { await w.terminate(); }
  } catch (e) { toast('辨識失敗：' + (e && e.message || e), true, 8000); return; }
  toast('辨識完成，請核對', false, 2500);
  window.dayCodesOf = d => data.shops.filter(r => r.shop === sid && r.type === 'in' && r.date === d).map(r => productCodeOf(r.product).split('|')[0]);
  const slip = parseSlip(text, rcvDay(sid), d => data.shops.some(r => r.shop === sid && r.type === 'in' && r.date === d));
  await ocrPreview(sid, slip, text);
}
// 預覽：每行可以改品號、數量、製造日期；對到那天的哪一筆入貨、換成哪個批號
async function ocrPreview(sid, slip, text) {
  const recsOn = d => data.shops.filter(r => r.shop === sid && r.type === 'in' && r.date === d);
  const optsFor = (d, code) => { const rs = recsOn(d), exact = rs.filter(r => productCodeOf(r.product) === code), base = rs.filter(r => productCodeOf(r.product).split('|')[0] === code.split('|')[0]); return exact.length ? [...exact, ...base.filter(r => !exact.includes(r))] : base; };
  const row = (x, i) => `<tr data-ol="${i}"><td><input class="ol-code" value="${esc(x.code)}" maxlength="30" style="width:110px;text-transform:uppercase">${x.how === 'guess' ? `<br><span class="pill due" title="讀到「${esc(x.raw.slice(0, 14))}」，照那天的入貨猜是這個">猜的，請確認</span>` : x.how === 'unknown' ? `<br><span class="pill bad" title="讀到「${esc(x.raw.slice(0, 20))}」">讀不清楚，請改品號</span>` : ''}</td><td><input class="ol-qty" type="number" min="0" step="1" value="${esc(x.qty)}" style="width:64px"></td><td><input class="ol-mfg" type="date" value="${esc(x.mfg)}"></td><td class="ol-out"></td></tr>`;
  const html = `<p class="modal-note">核對辨識結果（照片只在這台手機辨識，不會上傳）。每一行可以改品號、數量、製造日期；批號＝品號碼＋製造日期。按「套用」會把同一個品號各製造日期的數量，存成這天入貨的「已確認」。</p>
    <div class="field"><label for="ol-date">出庫單日期（入貨日）</label><input id="ol-date" type="date" value="${esc(slip.date)}"></div>
    <div class="table-scroll"><table class="data-table"><thead><tr><th>品號</th><th class="num">數量</th><th>製造日期</th><th>批號／對到的入貨</th></tr></thead><tbody id="ol-body">${slip.lines.map(row).join('') || '<tr><td colspan="4" class="who">沒有讀到任何品號，請再拍清楚一點（整張單攤平、光線充足、不要反光）</td></tr>'}</tbody></table></div>
    <details style="margin-top:10px"><summary class="who">看辨識出的原始文字</summary><pre style="white-space:pre-wrap;font-size:11px">${esc(text)}</pre></details><p class="modal-error" hidden></p>`;
  const pr = modal({ title: `${shopName(sid)}門市：出庫單辨識結果`, ok: '套用', wide: true, html,
    collect: b => {
      const date = b.querySelector('#ol-date').value; if (!isDate(date)) throw Error('請填出庫單日期');
      const rows = [...b.querySelectorAll('#ol-body tr[data-ol]')].map(tr => ({ code: cleanBatch(tr.querySelector('.ol-code').value).replace(/^([A-Z]{2})(\d)/, '$1-$2'), qty: Number(tr.querySelector('.ol-qty').value), mfg: tr.querySelector('.ol-mfg').value })).filter(x => x.code && x.qty > 0);
      if (!rows.length) throw Error('沒有可以套用的行');
      for (const x of rows) if (!isDate(x.mfg)) throw Error(`${x.code} 的製造日期沒填`);
      return { date, rows };
    } });
  const body = $('modalBody'), upd = () => {
    const d = body.querySelector('#ol-date').value;
    body.querySelectorAll('#ol-body tr[data-ol]').forEach(tr => {
      const code = cleanBatch(tr.querySelector('.ol-code').value).replace(/^([A-Z]{2})(\d)/, '$1-$2'), mfg = tr.querySelector('.ol-mfg').value, out = tr.querySelector('.ol-out'), o = isDate(d) ? optsFor(d, code) : [];
      const b = o[0] && isDate(mfg) ? makeBatch(o[0].product, mfg) : '', cands = o[0] ? hqCandidates(o[0].product, shopFrom(o[0])) : [];
      out.innerHTML = !o.length ? `<span class="pill bad">這天的入貨沒有 ${esc(code)}</span>` : `<span class="mono">${esc(b || '—')}</span> → ${esc(o[0].product)}${o.length > 1 ? ` <span class="who">（還有 ${o.length - 1} 個同品號的品項，會用這一個）</span>` : ''}${b && cands.length && !cands.includes(b) ? ' <span class="pill due">總公司那天沒有這個批號，請確認製造日期</span>' : ''}`;
    });
  };
  body.addEventListener('input', upd); upd();
  const res = await pr; if (!res) return;
  // 依入貨品項分組：{ 批號: 數量 }
  const by = new Map(), miss = [];
  for (const x of res.rows) { const r = optsFor(res.date, x.code)[0]; if (!r) { miss.push(x.code); continue; } const b = makeBatch(r.product, x.mfg); if (!b) { miss.push(x.code); continue; } const m = by.get(r.id) || { r, scan: {} }; m.scan[b] = clampQty((m.scan[b] || 0) + x.qty); by.set(r.id, m); }
  const warn = [];
  act(() => {
    const recs = [...by.values()].map(({ r, scan }) => { const sum = sumQ(Object.values(scan), v => v); if (Math.abs(sum - r.quantity) > 1e-7) warn.push(`${productCodeOf(r.product)} 出庫單 ${fmt(sum)}／入貨 ${fmt(r.quantity)}`); const { batch: _b, ...rest } = r; return { ...rest, batch: '', scan, ...stampEdit() }; });
    if (recs.length) FEStore.saveMany('shop', recs);
    rcvDate[sid] = res.date;
  });
  toast(`已套用 ${by.size} 個品項的批號${miss.length ? `；對不到：${miss.join('、')}` : ''}${warn.length ? `；數量跟入貨不一樣（以出庫單為準，多的部分不算）：${warn.join('、')}` : ''}`, !!(miss.length || warn.length), miss.length || warn.length ? 10000 : 4000);
}
/* ---------- 門市盤點（2026-11-20 起，每間門市頁的「門市盤點」分頁） ----------
   盤點單（audit 的 type 'session'，有 shop）：日期＋時間點（end＝當天結束、start＝當天開始前）＋狀態。
   實盤（type 'count'，有 shop）：每個產品＋批號一列（批號不明的一列），key＝「P|產品|批號」；實盤新增的列可以填入貨日（sellFrom，盤盈的可販售期第 1 天）。
   帳上：盤點時間點的門市庫存（當天結束＝含當天；當天開始前＝前一天結束），這張盤點單自己的調整也算進去，所以套用後就會一致。
   差異處理（門市沒有總表，App 自己調）：每個產品每列都盤了、跟帳上不一樣 →「套用盤點結果」：
     少的 → 盤虧（type 'loss'，照那個批號扣；批號不明的只扣批號不明的）
     多的 → 盤盈（type 'in'＋aud，批號照實盤）；同一個產品有盤虧的（其實是同一批貨、批號推定錯）照扣掉的那幾批的入貨日當可販售期第 1 天（可販售到不變），
            剩下真的多出來的（例如期初盤點的舊貨）用實盤時填的入貨日，沒填就保守用批號的製造日期，都沒有用盤點日。
     記在盤點日：當天結束的盤點記在當天最後（phase close），當天開始前的記在當天最一開始（phase open）。可以「取消這張的調整」還原。 */
const shopAudSel = {}, shopAudMode = Object.fromEntries(SHOPS.map(s => [s.id, 'all']));
let shopAudDirty = false;
const shopAudSessions = sid => data.audits.filter(r => r.type === 'session' && r.shop === sid).sort((a, b) => cmp(b.date, a.date) || b.seq - a.seq);
const shopAudSession = sid => shopAudSessions(sid).find(r => r.id === shopAudSel[sid]) || shopAudSessions(sid)[0] || null;
const shopAudKey = (product, batch) => `P|${product}|${batch || ''}`;
const shopAudAdj = sess => data.shops.filter(r => r.aud === sess.id);
function shopAudBook(sess) {
  const sid = sess.shop, list = data.shops.filter(r => r.shop === sid && (r.date < sess.date || (sess.phase === 'end' && r.date === sess.date) || r.aud === sess.id));
  const L = shopLedger(sid, list, shopBatchPlan()), m = new Map();
  for (const l of L.lots) {
    if (!(l.left > 1e-7)) continue;
    const key = shopAudKey(l.product, l.batch), x = m.get(key) || { key, product: l.product, batch: l.batch || '', book: 0, exps: new Set(), guess: false };
    x.book = clampQty(x.book + l.left); x.exps.add(l.expiry); if (l.guess && l.batch) x.guess = true; m.set(key, x);
  }
  return m;
}
function shopAudSheet(sess) {
  const book = shopAudBook(sess), counts = new Map(data.audits.filter(r => r.type === 'count' && r.session === sess.id).map(r => [r.key, r]));
  const lines = new Map([...book.values()].map(x => [x.key, { ...x, count: null, rec: null }]));
  for (const [k, c] of counts) { const x = lines.get(k) || { key: k, product: c.product, batch: c.batch || '', book: 0, exps: new Set(), guess: false, added: true }; x.count = c.qty; x.rec = c; if (c.sellFrom) x.sellFrom = c.sellFrom; if (c.sfFixed) x.sfFixed = true; lines.set(k, x); }
  const byP = new Map(); for (const x of lines.values()) { if (!byP.has(x.product)) byP.set(x.product, []); byP.get(x.product).push(x); }
  const prods = [...byP.entries()].map(([product, list]) => {
    list.sort((a, b) => (a.batch ? 0 : 1) - (b.batch ? 0 : 1) || cmp(batchDate(a.batch) || a.batch, batchDate(b.batch) || b.batch));
    const counted = list.filter(x => x.count !== null), bk = sumQ(list, x => x.book), cn = sumQ(counted, x => x.count);
    const st = !counted.length ? 'todo' : counted.length < list.length ? 'partial' : list.every(x => Math.abs(x.count - x.book) < 1e-7) ? 'ok' : Math.abs(cn - bk) < 1e-7 ? 'dist' : 'total';
    return { product, list, g: { st, book: bk, cnt: cn, counted: counted.length, n: list.length } };
  }).sort((a, b) => productOrder(a.product, b.product));
  return { prods };
}
const SAUD_ST = { todo: ['未盤', 'other'], partial: ['盤點中', 'due'], ok: ['一致', 'ok'], dist: ['批號不同（總數一樣）', 'due'], total: ['總數不同', 'bad'] };
function renderShopAudit(sid) {
  const listEl = $('saudList-' + sid); if (!listEl) return;
  const ss = shopAudSessions(sid), sess = shopAudSession(sid), editP = can(shopPerm(sid));
  $('saudListInfo-' + sid).textContent = ss.length ? `共 ${ss.length} 張盤點單，點一下打開` : '還沒有盤點單，按右邊「新增盤點單」開始。第一次盤點（期初盤點）請把架上所有的貨都盤，包含 App 帳上沒有的舊貨';
  listEl.innerHTML = ss.length ? table(['盤點日期', '時間點', '狀態', '調整', '建立人', ''], ss.map(r => `<tr${sess && r.id === sess.id ? ' class="row-on"' : ''}>${tdm(r.date)}${td(r.phase === 'start' ? '當天開始前' : '當天結束')}${td(r.status === 'done' ? badge('已完成', 'ok') : badge('盤點中', 'due'))}${td(shopAudAdj(r).length ? `${shopAudAdj(r).length} 筆` : '—')}${td(esc(r.by || '—'))}${td(`<button type="button" class="btn small" data-action="shop-aud-open" data-shop="${sid}" data-id="${esc(r.id)}">${sess && r.id === sess.id ? '目前這張' : '打開'}</button>`)}</tr>`), '') : '';
  const panel = $('saudSheet-' + sid); panel.hidden = !sess; if (!sess) return;
  const tbl = $('saudTable-' + sid);
  if (tbl.contains(document.activeElement) && document.activeElement.matches('[data-saud]')) { shopAudDirty = true; return; }
  const { prods } = shopAudSheet(sess), edit = editP && sess.status !== 'done', mode = shopAudMode[sid], cnt = st => prods.filter(p => p.g.st === st).length;
  document.querySelectorAll(`#saudSeg-${sid} [data-samode]`).forEach(b => b.classList.toggle('on', b.dataset.samode === mode));
  const adj = shopAudAdj(sess), need = prods.filter(p => p.g.st === 'dist' || p.g.st === 'total');
  $('saudTitle-' + sid).textContent = `盤點表：${sess.date}（${sess.phase === 'start' ? '當天開始前' : '當天結束'}）`;
  $('saudInfo-' + sid).textContent = `${sess.status === 'done' ? '已完成' : '盤點中'}｜帳上＝${sess.phase === 'start' ? `${addDays(sess.date, -1)} 結束` : `${sess.date} 結束`}的門市庫存｜一致 ${cnt('ok')} 項、批號不同 ${cnt('dist')} 項、總數不同 ${cnt('total')} 項、盤點中 ${cnt('partial')} 項、未盤 ${cnt('todo')} 項`;
  $('saudActions-' + sid).innerHTML = [
    sess.reset ? `<div class="notice"><strong>這張盤點單已經「歸零重來」</strong>：${esc(sess.phase === 'start' ? addDays(sess.date, -1) : sess.date)}（含）以前的${esc(shopName(sid))}門市紀錄都不算，帳上＝這次實盤（期初 ${adj.length} 個批號${sess.appliedBy ? '，' + esc(sess.appliedBy) : ''}）。${editP ? ` <button type="button" class="btn small danger" data-action="shop-aud-unapply" data-shop="${sid}">取消這張的調整</button>` : ''}</div>`
    : adj.length ? `<div class="notice">這張盤點單做過 ${adj.length} 筆調整（盤虧 ${adj.filter(r => r.type === 'loss').length} 筆、盤盈 ${adj.filter(r => r.type === 'in').length} 筆${sess.appliedAt ? `，${esc(new Date(sess.appliedAt).toLocaleString('zh-TW'))}` : ''}${sess.appliedBy ? '，' + esc(sess.appliedBy) : ''}），在「入貨／銷售／報廢匯入」分頁的紀錄看得到。${editP ? ` <button type="button" class="btn small danger" data-action="shop-aud-unapply" data-shop="${sid}">取消這張的調整</button>` : ''}</div>`
    : [need.length ? `<div class="notice warning"><strong>跟帳上不一樣 ${need.length} 項</strong>：${esc(need.map(p => `${productCodeOf(p.product)}（帳上 ${fmt(p.g.book)}／實盤 ${fmt(p.g.cnt)}）`).join('、'))}。按「套用盤點結果」會讓帳上照實盤：少的記成盤虧、多的記成盤盈（門市沒有總表，App 直接調整）。還沒盤完的品項不會調整。${editP ? ' <button type="button" class="btn small primary" data-action="shop-aud-apply" data-shop="' + sid + '">套用盤點結果</button>' : ''}</div>` : '',
       editP && prods.some(p => p.g.counted) ? `<div class="notice"><strong>歸零重來（當作期初）</strong>：不跟舊帳比，${esc(sess.phase === 'start' ? addDays(sess.date, -1) : sess.date)}（含）以前的門市紀錄全部不算，帳上直接等於這次實盤；隔天起照常記，盤點後才入庫的照入庫日算。適合第一次盤點或帳亂掉想重新開始時用。 <button type="button" class="btn small danger" data-action="shop-aud-reset" data-shop="${sid}">歸零重來</button></div>` : ''].join(''),
    editP ? `<div class="form-actions">${edit ? `<button type="button" class="btn small" data-action="shop-aud-pos" data-shop="${sid}">匯入 POS 批號庫存（Excel）</button><button type="button" class="btn small" data-action="shop-aud-api" data-shop="${sid}">從入口網站匯入實盤</button><button type="button" class="btn small" data-action="shop-aud-add" data-shop="${sid}">＋ 新增一列（帳上沒有的批號）</button><button type="button" class="btn small primary" data-action="shop-aud-done" data-shop="${sid}">完成盤點</button>` : `<button type="button" class="btn small" data-action="shop-aud-reopen" data-shop="${sid}">重新開啟</button>`}<button type="button" class="btn small danger" data-action="shop-aud-delete" data-shop="${sid}">刪除盤點單</button></div>` : ''].join('');
  const q = clean($('saudFilter-' + sid).value).toLowerCase();
  const show = p => { if (mode === 'diff' && !(p.g.st === 'dist' || p.g.st === 'total' || p.list.some(x => x.count !== null && Math.abs(x.count - x.book) > 1e-7))) return false; if (mode === 'todo' && !(p.g.st === 'todo' || p.g.st === 'partial')) return false; return !q || p.product.toLowerCase().includes(q) || p.list.some(x => x.batch.toLowerCase().includes(q)); };
  const rows = [];
  for (const p of prods.filter(show)) {
    const u = esc(getUnit(p.product));
    rows.push(`<tr class="aud-prod"><td colspan="5"><strong>${esc(p.product)}</strong>　${badge(SAUD_ST[p.g.st][0], SAUD_ST[p.g.st][1])} <span class="who">帳上 ${fmt(p.g.book)}／實盤 ${p.g.counted ? fmt(p.g.cnt) : '—'}</span></td></tr>`);
    for (const x of p.list) {
      const d = x.count === null ? null : clampQty(x.count - x.book), exps = [...x.exps].sort();
      // 帳上沒有的批號（實盤新增）：照填的入貨日，沒填就照批號的製造日期（轉現貨日）推算可販售到；都沒有用盤點日
      const sf0 = x.added ? ((x.sellFrom || batchDate(x.batch) || sess.date) > sess.date ? sess.date : (x.sellFrom || batchDate(x.batch) || sess.date)) : '';
      const gone = exps.length ? exps[0] < sess.date : x.added && shopExpiryFor(p.product, sf0) < sess.date;
      const expTxt = exps.length ? exps.map(md).join('、') : x.added ? (x.sfFixed && x.sellFrom ? `${md(shopExpiryFor(p.product, x.sellFrom))}（照門市填的日期）` : `${md(shopExpiryFor(p.product, sf0))}（照${x.sellFrom ? '入貨日' : batchDate(x.batch) ? '批號' : '盤點日'} ${md(sf0)} 推算）`) : '—';
      rows.push(`<tr>${td(`<span class="mono">${esc(x.batch || '批號不明')}</span>${x.guess ? ' ' + badge('推定', 'other') : ''}${x.added ? ' ' + badge('實盤新增', 'due') : ''}`)}${td(`<span class="mono">${esc(expTxt)}</span>${gone ? ' ' + badge('已過期', 'expired') : ''}`)}<td class="num">${fmt(x.book)} ${u}</td><td class="num">${edit ? `<input class="aud-in" type="number" inputmode="numeric" min="0" step="1" value="${x.count === null ? '' : esc(x.count)}" placeholder="未盤" data-saud="${esc(x.key)}" data-shop="${sid}" aria-label="${esc(p.product)} ${esc(x.batch || '批號不明')} 實盤">` : (x.count === null ? '—' : fmt(x.count))}</td><td class="num">${d === null ? '—' : Math.abs(d) < 1e-7 ? badge('0', 'ok') : badge((d > 0 ? '＋' : '－') + fmt(Math.abs(d)), 'bad')}</td></tr>`);
    }
  }
  tbl.innerHTML = table(['批號', '可販售到', '帳上#', '實盤#', '差異#'], rows, mode === 'all' ? '這個盤點時間點門市沒有庫存；帳上沒有的貨按「新增一列」加' : '沒有符合的品項');
}
function shopAudSave(el) {
  const sid = el.dataset.shop, sess = shopAudSession(sid); if (!sess || sess.status === 'done' || !can(shopPerm(sid))) return;
  const key = el.dataset.saud, line = shopAudSheet(sess).prods.flatMap(p => p.list).find(x => x.key === key); if (!line) return;
  const v = el.value.trim(), id = `scnt-${sess.id}-${key}`;
  if (v === '') { if (line.rec) act(() => FEStore.remove('audit', line.rec.id)); return; }
  const n = Number(v); if (!Number.isFinite(n) || n < 0) { toast('實盤數量要是 0 以上的數字', true); return; }
  act(() => FEStore.save('audit', { id, type: 'count', shop: sid, session: sess.id, date: sess.date, key, product: line.product, pool: 'stock', batch: line.batch, qty: n, added: !!line.added, ...(line.sellFrom ? { sellFrom: line.sellFrom } : {}), ...(line.rec ? { by: line.rec.by, at: line.rec.at, ...stampEdit() } : stampNew()) }));
}
async function shopAudNew(sid) {
  if (!can(shopPerm(sid))) return;
  const res = await modal({ title: `${shopName(sid)}門市：新增盤點單`, ok: '建立', html: `<div class="field"><label for="san-date">盤點日期</label><input id="san-date" type="date" value="${TODAY()}"></div><div class="field"><label for="san-phase">時間點</label><select id="san-phase"><option value="end">當天結束（已扣當天銷售，打烊後盤）</option><option value="start">當天開始前（開店前、還沒收貨前盤）</option></select></div><p class="modal-note">帳上數量照門市庫存在這個時間點的數字，每個產品＋批號一列。第一次盤點（期初盤點）請把架上所有的貨都盤，帳上沒有的批號按「新增一列」加。</p><p class="modal-error" hidden></p>`, collect: b => { const date = b.querySelector('#san-date').value, phase = b.querySelector('#san-phase').value; if (!isDate(date)) throw Error('請選盤點日期'); return { date, phase }; } });
  if (!res) return;
  const id = 'saud' + uid().replace(/[^A-Za-z0-9]/g, '').slice(-10);
  act(() => { FEStore.save('audit', { id, type: 'session', shop: sid, seq: nextSeq(), date: res.date, phase: res.phase, status: 'open', note: '', ...stampNew() }); shopAudSel[sid] = id; toast(`已建立${shopName(sid)} ${res.date} 的盤點單，開始填實盤數量`); });
}
async function shopAudAddLine(sid) {
  const sess = shopAudSession(sid); if (!sess || sess.status === 'done' || !can(shopPerm(sid))) return;
  const pr = modal({ title: '新增一列（帳上沒有的批號）', ok: '加入', html: `<div class="field"><label for="sal-product">產品</label><input id="sal-product" list="productNames" placeholder="輸入品號或品名" autocomplete="off"></div><div class="field"><label for="sal-batch">批號（盒子標籤上的；看不到就空白＝批號不明）</label><input id="sal-batch" placeholder="例如 CKAS9901" maxlength="30" style="text-transform:uppercase"></div><div class="field"><label for="sal-from">入貨日（可販售期的第 1 天；不知道就空白＝用批號的製造日期）</label><input id="sal-from" type="date"></div><div class="field"><label for="sal-qty">實盤數量</label><input id="sal-qty" type="number" min="0" step="1" inputmode="numeric"></div><p id="sal-prev" class="notice" hidden></p><p class="modal-note">入貨日不知道時照批號推算（批號的製造日期＝轉現貨日，當作入貨那天，可販售期比較保守）；批號也看不到就用盤點日。套用後多出來的記成盤盈；歸零重來的記成期初。</p><p class="modal-error" hidden></p>`,
    collect: b => {
      const p = getProduct(b.querySelector('#sal-product').value), batch = cleanBatch(b.querySelector('#sal-batch').value), from = b.querySelector('#sal-from').value, qty = Number(b.querySelector('#sal-qty').value);
      if (!p) throw Error('請從清單選產品'); if (from && (!isDate(from) || from > sess.date)) throw Error('入貨日要在盤點日（含）以前'); if (!(qty >= 0) || !Number.isFinite(qty) || b.querySelector('#sal-qty').value === '') throw Error('請填實盤數量');
      return { product: p.name, batch, from, qty };
    } });
  { // 邊填邊顯示推算的可販售到
    const body = $('modalBody'), pv = body && body.querySelector('#sal-prev'), upd = () => {
      const p = getProduct(body.querySelector('#sal-product').value), b = cleanBatch(body.querySelector('#sal-batch').value), f = body.querySelector('#sal-from').value;
      if (!p) { pv.hidden = true; return; }
      let sf = (isDate(f) && f) || batchDate(b) || sess.date; if (sf > sess.date) sf = sess.date;
      pv.hidden = false; pv.textContent = `可販售到 ${shopExpiryFor(p.name, sf)}（照${isDate(f) ? '入貨日' : batchDate(b) ? '批號' : '盤點日'} ${sf} 算第 1 天）`;
    };
    if (pv) for (const id of ['sal-product', 'sal-batch', 'sal-from']) { body.querySelector('#' + id).addEventListener('input', upd); body.querySelector('#' + id).addEventListener('change', upd); }
  }
  const res = await pr;
  if (!res) return;
  const key = shopAudKey(res.product, res.batch), old = data.audits.find(r => r.type === 'count' && r.session === sess.id && r.key === key);
  act(() => { FEStore.save('audit', { id: `scnt-${sess.id}-${key}`, type: 'count', shop: sid, session: sess.id, date: sess.date, key, product: res.product, pool: 'stock', batch: res.batch, qty: res.qty, added: old ? !!old.added : !shopAudBook(sess).has(key), ...(res.from ? { sellFrom: res.from } : {}), ...stampNew() }); toast('已加入'); });
}
// 套用盤點結果要新增的紀錄（還沒存）
function shopAudPlan(sess) {
  const { prods } = shopAudSheet(sess), date = sess.date, phase = sess.phase === 'start' ? 'open' : 'close', who = myName(), at = nowIso(), outs = [], ins = [];
  for (const p of prods) { if (p.g.st !== 'dist' && p.g.st !== 'total') continue; for (const x of p.list) { const d = clampQty(x.count - x.book); if (d < -1e-7) outs.push({ x, q: -d }); else if (d > 1e-7) ins.push({ x, q: d }); } }
  let n = shopAudAdj(sess).length;
  const base = (x, q) => ({ id: `saud-${sess.id}-${++n}`, shop: sess.shop, date, product: x.product, quantity: q, batch: x.batch || '', aud: sess.id, phase, seq: nextSeq(), by: who, at });
  const loss = outs.map(o => ({ ...base(o.x, o.q), type: 'loss', ...(o.x.batch ? {} : { unk: true }), note: `盤點盤虧（${sess.date}）` }));
  // 盤虧扣掉的是哪幾天入貨的：① 同一個產品的盤盈照這些入貨日（推定的批號錯、其實是同一批貨），可販售到不變
  // ② 2026-12-09 起（v104）同一個品號第一段的其他商品（一般品／烙印／組合品之間）盤虧了同一個批號的，當成同一個蛋糕改標，也照那批的入貨日
  //    （東橋 12/08：6原 帳上 4／實盤 8、射手烙(光芒) 4／1…，6原 總數一樣，只是烙印記錯）
  const L = shopLedger(sess.shop, [...data.shops, ...loss]), src = [];
  for (const r of loss) for (const pt of ((L.outs.get(r.id) || {}).parts || [])) { if (pt.date) src.push({ product: r.product, base: baseCode(r.product), batch: r.batch || '', date: pt.date, q: pt.q }); }
  const gain = [], left = ins.map(i => ({ ...i, need: i.q }));
  const take = (i, ok, note) => { for (const s of src) { if (i.need <= 1e-7) break; if (s.q <= 1e-7 || !ok(s)) continue; const q = clampQty(Math.min(i.need, s.q)); s.q = clampQty(s.q - q); i.need = clampQty(i.need - q); gain.push({ ...base(i.x, q), type: 'in', sellFrom: s.date, expiryDate: shopExpiryFor(i.x.product, s.date), ...(s.product !== i.x.product ? { relabel: s.product } : {}), note: note(s) }); } };
  for (const i of left) take(i, s => s.product === i.x.product, () => `盤點盤盈（${sess.date}，批號照實盤）`);
  for (const i of left) if (i.x.batch) take(i, s => s.product !== i.x.product && s.batch === i.x.batch && s.base === baseCode(i.x.product), s => `盤點盤盈（${sess.date}，從 ${productCodeOf(s.product)} 改標，批號照實盤）`);
  for (const i of left) if (i.need > 1e-7) { let sf = i.x.sellFrom || batchDate(i.x.batch) || date; if (sf > date) sf = date; gain.push({ ...base(i.x, i.need), type: 'in', sellFrom: sf, expiryDate: shopExpiryFor(i.x.product, sf), note: `盤點盤盈（${sess.date}）` }); }
  return { loss, gain };
}
async function shopAudApply(sid) {
  const sess = shopAudSession(sid); if (!sess || !can(shopPerm(sid))) return;
  const { loss, gain } = shopAudPlan(sess); if (!loss.length && !gain.length) { toast('沒有要調整的（每列都盤完、跟帳上不一樣的品項才會調整）'); return; }
  const li = r => `<li>${esc(productCodeOf(r.product))} ${r.type === 'loss' ? '盤虧 －' : '盤盈 ＋'}${fmt(r.quantity)}　${esc(r.batch || '批號不明')}${r.type === 'in' ? `・可販售到 ${md(shopExpiryFor(r.product, r.sellFrom))}（入貨日 ${md(r.sellFrom)}${r.relabel ? `，從 ${esc(productCodeOf(r.relabel))} 改標` : ''}）` : ''}</li>`;
  if (!await modal({ title: '套用盤點結果', ok: '套用', html: `<p>會新增 ${loss.length + gain.length} 筆調整（記在 ${esc(sess.date)} ${sess.phase === 'start' ? '最一開始' : '最後'}），讓帳上照實盤：</p><ul>${[...loss, ...gain].map(li).join('')}</ul><p class="modal-note">同一個產品有少有多（批號推定錯、其實是同一批貨）的，多的照扣掉的那幾批的入貨日，可販售到不變；同一個品號第一段的其他商品（一般品、烙印之間）少了同一個批號的，當成改標，也照那批的入貨日；真的多出來的用實盤時填的入貨日，沒填就用批號的製造日期（保守）。之後可以按「取消這張的調整」還原。</p>` })) return;
  act(() => { FEStore.saveMany('shop', [...loss, ...gain]); FEStore.save('audit', { ...sess, appliedAt: Date.now(), appliedBy: myName(), ...stampEdit() }); toast(`已套用：盤虧 ${loss.length} 筆、盤盈 ${gain.length} 筆，帳上已跟實盤一致`); });
}
// 歸零重來：盤點日以前的門市紀錄全部不算，實盤的每個批號記成期初（入貨，first＋aud），隔天起照常記（2026-11-24 起）
async function shopAudReset(sid) {
  const sess = shopAudSession(sid); if (!sess || !can(shopPerm(sid))) return;
  if (shopAudAdj(sess).length) { toast('這張盤點單已經套用過，請先按「取消這張的調整」再選歸零重來', true, 6000); return; }
  const { prods } = shopAudSheet(sess), lines = prods.flatMap(pr => pr.list).filter(x => x.count !== null && x.count > 1e-7), unc = prods.filter(pr => pr.g.st === 'todo' || pr.g.st === 'partial');
  if (!lines.length) { toast('還沒有填任何實盤數量', true); return; }
  const date = sess.date, phase = sess.phase === 'start' ? 'open' : 'close', cut = sess.phase === 'start' ? addDays(date, -1) : date, who = myName(), at = nowIso();
  // 入貨日（可販售期第 1 天）：門市填了下架日期的（入口網站匯入）照下架日期回推；帳上有這個批號的用帳上那批的入貨日；實盤新增的用填的入貨日；都沒有用批號的製造日期；再沒有用盤點日
  const lotDate = new Map(); for (const l of shopLedger(sid).lots) if (l.batch && l.left > 1e-7) { const k = l.product + '|' + l.batch; if (!lotDate.has(k) || l.date < lotDate.get(k)) lotDate.set(k, l.date); }
  let n = 0;
  const recs = lines.map(x => { let sf = (x.sfFixed && x.sellFrom) || (x.batch && lotDate.get(x.product + '|' + x.batch)) || x.sellFrom || batchDate(x.batch) || date; if (sf > date) sf = date; return { id: `saud-${sess.id}-${++n}`, shop: sid, type: 'in', date, fromDate: date, product: x.product, quantity: x.count, batch: x.batch || '', sellFrom: sf, expiryDate: shopExpiryFor(x.product, sf), aud: sess.id, first: true, phase, note: `期初（${date} 盤點歸零重來）`, seq: nextSeq(), by: who, at }; });
  if (!await modal({ title: `${shopName(sid)}門市：歸零重來`, ok: '歸零重來', danger: true, html: `<p><strong>${esc(cut)}（含）以前的${esc(shopName(sid))}門市紀錄全部不算</strong>（入貨、銷售、報廢、領取都保留，但不扣、不算缺口），帳上直接等於這次實盤：${recs.length} 個批號、共 ${fmt(sumQ(recs))} 個，記成期初。</p><p>從 ${esc(sess.phase === 'start' ? date : addDays(date, 1))} 起照常記：盤點後才入庫的貨（例如盤點日排單、隔天才到）匯入調整明細表時照入庫日記成入貨，品名用揀貨總表的。</p>${unc.length ? `<p class="modal-note">還沒盤完的 ${unc.length} 項，沒填的批號當成 0：${esc(unc.slice(0, 10).map(pr => productCodeOf(pr.product)).join('、'))}${unc.length > 10 ? '…' : ''}</p>` : ''}<p class="modal-note">之後可以按「取消這張的調整」還原。</p>` })) return;
  act(() => { FEStore.saveMany('shop', recs); FEStore.save('audit', { ...sess, reset: true, appliedAt: Date.now(), appliedBy: who, ...stampEdit() }); toast(`${shopName(sid)}已歸零重來：期初 ${fmt(sumQ(recs))} 個（${recs.length} 個批號），${cut} 以前的紀錄不再算`, false, 9000); });
}
async function shopAudUnapply(sid) {
  const sess = shopAudSession(sid); if (!sess || !can(shopPerm(sid))) return;
  const ids = shopAudAdj(sess).map(r => r.id); if (!ids.length) return;
  if (!await modal({ title: '取消這張的調整？', ok: '取消調整', danger: true, html: sess.reset ? `<p>會取消歸零重來：刪掉這張盤點單記的 ${ids.length} 筆期初，盤點日以前的門市紀錄恢復計算。</p>` : `<p>會刪掉這張盤點單做的 ${ids.length} 筆盤虧／盤盈，帳上回到調整前。</p>` })) return;
  act(() => { FEStore.removeMany('shop', ids); const { reset: _r, ...rest } = sess; FEStore.save('audit', { ...rest, appliedAt: '', appliedBy: '', ...stampEdit() }); toast(sess.reset ? '已取消歸零重來' : '已取消這張盤點單的調整'); });
}
function shopAudStatus(sid, status) { const sess = shopAudSession(sid); if (!sess || !can(shopPerm(sid))) return; act(() => { FEStore.save('audit', { ...sess, status, ...stampEdit() }); toast(status === 'done' ? '盤點單已完成（不能再改實盤；要改請按「重新開啟」）' : '已重新開啟盤點單'); }); }
async function shopAudDelete(sid) {
  const sess = shopAudSession(sid); if (!sess || !can(shopPerm(sid))) return;
  const cnts = data.audits.filter(r => r.type === 'count' && r.session === sess.id).map(r => r.id), adj = shopAudAdj(sess).length;
  if (!await modal({ title: '刪除這張盤點單？', ok: '刪除', danger: true, html: `<p>${esc(shopName(sid))} ${esc(sess.date)}（${sess.phase === 'start' ? '當天開始前' : '當天結束'}）的盤點單與 ${cnts.length} 筆實盤數量會刪除，不能復原。</p>${adj ? `<p class="modal-note">這張做過的 ${adj} 筆盤虧／盤盈不會刪掉；要還原請先按「取消這張的調整」。</p>` : ''}` })) return;
  act(() => { FEStore.removeMany('audit', [sess.id, ...cnts]); shopAudSel[sid] = ''; toast('已刪除盤點單'); });
}
function shopAudCsv(sid) {
  const sess = shopAudSession(sid); if (!sess) return;
  const rows = [];
  for (const p of shopAudSheet(sess).prods) for (const x of p.list) rows.push([shopName(sid), p.product, getUnit(p.product), x.batch || '批號不明', x.guess ? '推定' : '', [...x.exps].sort().join(' '), x.book, x.count === null ? '' : x.count, x.count === null ? '' : clampQty(x.count - x.book), SAUD_ST[p.g.st][0], x.added ? '實盤新增' : '', x.rec ? (x.rec.editBy || x.rec.by) : '']);
  const content = '﻿' + [['門市', '產品', '單位', '批號', '批號來源', '可販售到', '帳上', '實盤', '差異', '這項狀態', '備註', '盤點人'], ...rows].map(r => r.map(csvEscape).join(',')).join('\r\n');
  downloadFile(`門市盤點_${shopName(sid)}_${sess.date}_${sess.phase === 'start' ? '開始前' : '結束'}.csv`, content, 'text/csv;charset=utf-8', '盤點表 CSV 已下載');
}
/* ---------- 門市批次匯入（銷售／報廢） ----------
   選檔案（POS 銷售明細 Excel／CSV）或從 Excel 複製貼上，欄位規則見 parseShopPaste。存成那天的銷售（或報廢）紀錄，id imp-類別-門市-日期-品號：
   同一間門市、同一天、同一類別再匯入一次會取代上次匯入的數字（上次有、這次沒有的品項會移除），手動登錄的紀錄不受影響。
   批號不用填：有 POS 批號就存成 pref（先扣那個批號），其餘照先到期先扣。之後有匯入連結時，帶入也用同一套規則。 */
function matchProductCell(cell) {
  const v = clean(cell); if (!v) return null;
  const up = v.toUpperCase(), list = data.products.filter(p => !p.virtual);
  return list.find(p => p.name === v)
    || list.find(p => productCodeOf(p.name).toUpperCase() === up)
    || list.find(p => clean(p.name.slice(productCodeOf(p.name).length)) === v)
    || list.find(p => up.startsWith(productCodeOf(p.name).toUpperCase() + ' ')) || null;
}
// 表格的日期格子：2026/11/18、2026-11-18、11/18/26（Excel 預設）、20261118、Excel 日期序號
function parseCellDate(v) {
  const t = clean(v); if (!t) return '';
  let m = t.match(/(\d{4})\s*[\/\-.年]\s*(\d{1,2})\s*[\/\-.月]\s*(\d{1,2})/); if (m) { const ds = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`; return isDate(ds) ? ds : ''; }
  m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/); if (m) { const y = m[3].length === 2 ? '20' + m[3] : m[3], ds = `${y}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`; return isDate(ds) ? ds : ''; }
  m = t.match(/^(20\d{2})(\d{2})(\d{2})$/); if (m) { const ds = `${m[1]}-${m[2]}-${m[3]}`; return isDate(ds) ? ds : ''; }
  if (/^\d{5}(\.\d+)?$/.test(t)) { const n = Math.floor(Number(t)); if (n > 40000 && n < 60000) { const d = new Date(Date.UTC(1899, 11, 30) + n * 86400000); return d.toISOString().slice(0, 10); } }
  return '';
}
// 分欄：有 Tab 用 Tab（從 Excel 複製、Excel 檔轉出），沒有用逗號（CSV）；引號裡的分隔符號、換行不算
function splitTable(text) {
  const t = String(text || '').replace(/^\ufeff/, ''), fs = t.includes('\t') ? '\t' : ',', rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (q) { if (ch === '"') { if (t[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; continue; }
    if (ch === '"' && !cell.trim()) { q = true; cell = ''; continue; }
    if (ch === fs) { row.push(cell); cell = ''; continue; }
    if (ch === '\n' || ch === '\r') { if (ch === '\r' && t[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; continue; }
    cell += ch;
  }
  row.push(cell); rows.push(row);
  return rows.map(r => r.map(c => clean(c.replace(/\s+/g, ' ')))).filter(r => r.some(Boolean));
}
const numCell = v => { const t = clean(v).replace(/[,，\s]/g, ''); return t === '' ? NaN : Number(t); };
/* 系統報表每一列的代號（2026-12-05 起，門市分開上傳＋總公司隔天再匯一次）：帶入過的列記在 settings「imk-日期」
   { sale|take|waste|recv: { 門市: [代號…] } }，再匯入同一列就略過、沒帶入過的才加上去。代號＝內容的 32 位元雜湊（不存原始資料） */
const lineHash = s => { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } return h.toString(36); };
// 同一個檔案裡一模一樣的列（同一張單同品號同數量）照出現順序編號 #1、#2…
const lineCounter = () => { const m = new Map(); return k => { const n = (m.get(k) || 0) + 1; m.set(k, n); return n; }; };
// 交易時間：Excel 日期序號（46360.72843726852）或文字（2026/12/04 17:29:03、2026-12-05 19:22:37.250）都換成秒，秒以下捨去，xls、xlsx、CSV 匯出的都對得上。
// 2026-12-08 起序號也捨去：之前序號四捨五入、文字捨去，同一列用不同的匯出方式上傳時代號不一樣，12/06 三家門市的銷售被重複帶入（約兩倍）。
// legacy＝之前的算法（序號四捨五入），只用來認 v100 以前記下的代號
function tsKey(v, legacy = false) {
  const t = clean(v); if (!t) return '';
  if (/^\d{5}(\.\d+)?$/.test(t)) { const x = Number(t) * 86400; return 's' + (legacy ? Math.round(x) : Math.floor(x + 1e-5)); }
  const m = t.match(/(\d{4})\D(\d{1,2})\D(\d{1,2})\D+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (m) return 's' + Math.round((Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) - Date.UTC(1899, 11, 30)) / 1000);
  return t;
}
// 同一個訂單單號、不同天刷的配件（2026-12-09 起，v106）：預購那天刷了烙印（或腰帶），取貨那天才刷蛋糕，兩天兩張單。
// 沒組到蛋糕的配件（有訂單單號）記在 settings「ordacc-門市代號」（每間門市一份，三間門市同時上傳不會互相蓋掉；items：配件那一列的代號 → { s 門市, d 日期, o 訂單單號, c 品號, q 數量, u: { 蛋糕那一列的代號: 組了幾個 } }），
// 之後匯入同一個訂單單號的蛋糕就組回組合品。用列的代號記，重算同一天時不會重複用；60 天以前的刪掉
// 2026-12-09 起（v107）交易明細表一律先照訂單單號組合再扣庫存：同一個訂單單號、不同張單（同一天或不同天）的蛋糕和配件都組（不只系統報表匯入，門市頁的匯入銷售也會，
// 但只看這次的檔案）；先刷蛋糕、之後另一次匯入才刷配件的，蛋糕記在同一份的 cakes（蛋糕那一列的代號 → { s, d, o, c, q 算成一般品的數量, b 批號, pn 一般品, u: { 配件代號: 組了幾個 } }），
// 配件匯入時回頭把那天的一般品改成組合品（ordBackPlan）
const ORD_DAYS = 60;
// 盒子＝配件（2026-12-14 起，v109）：POS 刷了盒子（刷碼）就當成有這麼多配件，門市沒刷配件也照組。13PK14 Hello Kitty 小小 3 入盒＝小原、小朱、小藍各 1 個＋3 條 YC-09 腰帶
// （12/01～12/08 刷了盒子的 18 張單：14 張也刷了 3 條腰帶，4 張只刷盒子）
const BOX_ACC = { '13PK14': { code: 'YC-09', per: 3 } };
function ordAccCtx() { const items = {}, ck = {}; for (const sh of SHOPS) { const r = FEStore.get('settings', 'ordacc-' + sh.id) || {}; Object.assign(items, r.items || {}); Object.assign(ck, r.cakes || {}); } return { items, ck, put: new Map(), use: new Map(), seen: new Set(), ckPut: new Map(), ckUse: new Map(), n: 0 }; }
const ordAccLocal = () => ({ items: {}, ck: {}, put: new Map(), use: new Map(), seen: new Set(), ckPut: new Map(), ckUse: new Map(), n: 0, local: true });
// 配件已經組了幾個：之前記的（蛋糕不在這次的檔案裡）＋這次組的
const ordAccUsed = (A, hA) => { let u = 0; for (const [h, q] of Object.entries((A.items[hA] && A.items[hA].u) || {})) if (!A.seen.has(h)) u += q; for (const q of Object.values(A.use.get(hA) || {})) u += q; return clampQty(u); };
const ordAccDirty = A => !!A && !A.local && (A.put.size > 0 || A.use.size > 0 || A.ckPut.size > 0 || A.ckUse.size > 0 || Object.values(A.items).some(it => Object.keys(it.u || {}).some(h => A.seen.has(h))));
function ordAccSave(A, ok = sid => can(shopPerm(sid))) {
  if (!ordAccDirty(A)) return;
  const old = addDays(TODAY(), -60);
  for (const sh of SHOPS) {
    if (!ok(sh.id)) continue;
    const id = 'ordacc-' + sh.id, r = FEStore.get('settings', id) || { id }, items = { ...(r.items || {}) }, before = JSON.stringify(items);
    for (const [hA, it] of Object.entries(items)) { const u = { ...(it.u || {}) }; for (const h of Object.keys(u)) if (A.seen.has(h)) delete u[h]; items[hA] = { ...it, u }; }
    for (const [hA, it] of A.put) if (it.s === sh.id) items[hA] = { ...it, u: (items[hA] && items[hA].u) || {} };
    for (const [hA, m] of A.use) if (items[hA]) items[hA] = { ...items[hA], u: { ...items[hA].u, ...m } };
    for (const [hA, it] of Object.entries(items)) if (!(it.q > 0) || it.d < old) delete items[hA];
    // 蛋糕：這次的檔案裡有的照這次重記（重算那天時照新的結果）；回頭組的加到 u；都組完的、60 天以前的刪掉
    const cakes = { ...(r.cakes || {}) }, beforeC = JSON.stringify(cakes);
    for (const [h, k] of A.ckPut) if (k.s === sh.id) cakes[h] = { ...k, u: {} };
    for (const [h, m] of A.ckUse) if (cakes[h]) { const u = { ...(cakes[h].u || {}) }; for (const [a, q] of Object.entries(m)) u[a] = clampQty((u[a] || 0) + q); cakes[h] = { ...cakes[h], u }; }
    for (const [h, k] of Object.entries(cakes)) if (!(k.q - sumQ(Object.values(k.u || {}), v => v) > 1e-7) || k.d < old) delete cakes[h];
    if (JSON.stringify(items) !== before || JSON.stringify(cakes) !== beforeC) FEStore.save('settings', { ...r, id, items, cakes, at: nowIso() });
  }
}
// 先刷蛋糕、之後（另一次匯入）才刷配件（v107）：這次剩下、有訂單單號的配件，找之前記的同一個訂單單號、前後 ORD_DAYS 天、還沒組的蛋糕，
// 門市收過這個組合品就把那天的匯入紀錄改掉：一般品 −、組合品 +（POS 批號跟著搬）。list＝套上這次匯入以後的門市紀錄；回傳要存的紀錄和要刪的 id
function ordBackPlan(A, list, ok) {
  const res = { n: 0, days: new Set(), recs: [], removes: [] };
  if (!A || A.local) return res;
  const accs = [...A.put].filter(([, it]) => ok(it.s)).map(([hA, it]) => ({ hA, s: it.s, d: it.d, o: it.o, c: it.c, left: clampQty(it.q - ordAccUsed(A, hA)) })).filter(x => x.left > 0);
  if (!accs.length) return res;
  // 之前記的蛋糕（這次的檔案沒有）＋這次的檔案裡還是一般品的（v108：同一次選了好幾個檔案，前面檔案的蛋糕配後面檔案的配件）
  const cks = [...Object.entries(A.ck).filter(([h]) => !A.seen.has(h) && !A.ckPut.has(h)).map(([h, k]) => ({ ...k, h, left: clampQty(k.q - sumQ(Object.values(k.u || {}), v => v)) })),
    ...[...A.ckPut].map(([h, k]) => ({ ...k, h, left: clampQty(k.q) }))]
    .filter(k => k.left > 0 && ok(k.s) && accs.some(a => a.s === k.s && a.o === k.o)).sort((a, b) => cmp(a.d, b.d));
  if (!cks.length) return res;
  const combos = data.products.filter(x => !x.virtual && !isExcluded(x.name) && productCodeOf(x.name).includes('|')).map(x => ({ p: x, codes: productCodeOf(x.name).toUpperCase().split('|') }));
  const byId = new Map(list.map(r => [r.id, r])), chg = new Map(), recOf = id => chg.get(id) || byId.get(id), who = myName(), at = nowIso();
  for (const k of cks) {
    const P = accs.filter(a => a.s === k.s && a.o === k.o && a.d >= addDays(k.d, -ORD_DAYS) && a.d <= addDays(k.d, ORD_DAYS));
    const elig = combos.filter(c => c.codes[0] === k.c && c.codes.length > 1 && c.codes.slice(1).every(cd => P.some(x => x.c === cd)) && list.some(r => r.shop === k.s && r.type === 'in' && r.product === c.p.name && r.date <= k.d));
    for (let more = true; more && k.left > 0;) {
      more = false;
      for (const c of elig) {
        if (!(k.left > 0)) break;
        const parts = c.codes.slice(1).map(cd => P.find(x => x.c === cd && x.left > 0)); if (parts.some(x => !x)) continue;
        const pid = shopImportId(k.s, 'sale', k.d, k.pn), pr = recOf(pid);
        if (!pr || !(pr.quantity > 0)) { k.left = 0; break; } // 那天的一般品紀錄不在了（例如手動改過）就不改
        const t = clampQty(Math.min(1, k.left, pr.quantity, ...parts.map(x => x.left))); if (!(t > 0)) continue;
        const pp = { ...(pr.pref || {}) }, mv = !!(k.b && pp[k.b] > 0); if (mv) { pp[k.b] = clampQty(pp[k.b] - t); if (!(pp[k.b] > 0)) delete pp[k.b]; }
        const { pref: _p, ...rest } = pr; chg.set(pid, { ...rest, quantity: clampQty(pr.quantity - t), ...(Object.keys(pp).length ? { pref: pp } : {}), ...stampEdit() });
        const cid = shopImportId(k.s, 'sale', k.d, c.p.name), cr = recOf(cid);
        if (cr) { const cp = { ...(cr.pref || {}) }; if (mv) cp[k.b] = clampQty((cp[k.b] || 0) + t); chg.set(cid, { ...cr, quantity: clampQty(cr.quantity + t), ...(Object.keys(cp).length ? { pref: cp } : {}), ...stampEdit() }); }
        else chg.set(cid, { id: cid, shop: k.s, type: 'sale', date: k.d, product: c.p.name, quantity: t, batch: '', ...(mv ? { pref: { [k.b]: t } } : {}), note: '批次匯入', seq: nextSeq(), by: who, at });
        k.left = clampQty(k.left - t);
        for (const x of parts) { x.left = clampQty(x.left - t); const m = A.use.get(x.hA) || {}; m[k.h] = clampQty((m[k.h] || 0) + t); A.use.set(x.hA, m); }
        const m2 = A.ckUse.get(k.h) || {}; m2[parts[0].hA] = clampQty((m2[parts[0].hA] || 0) + t); A.ckUse.set(k.h, m2);
        res.n = clampQty(res.n + t); res.days.add(k.s + '|' + k.d); more = true;
      }
    }
  }
  for (const [id, r] of chg) if (r.quantity > 1e-7) res.recs.push(r); else res.removes.push(id);
  return res;
}
/* 解析貼上的內容或檔案（Excel／CSV）：
   有標題列（品號／品名＋數量）就照欄位讀：日期欄 → 依每一列的日期分開匯入；倉庫欄（POS 代號，見 SHOPS.pos；1＝總公司）或門市欄 → 分門市（總公司和其他倉庫不匯入）；
   批號欄 → 存成 pref（門市帳先扣那個批號，不夠才先到期先扣）；不在產品清單的（運費、蠟燭、蛋捲…）不匯入。
   組合品（例如 CK-01|YB-86 6原|天蠍烙）：POS 會分成 CK-01、YB-86 兩行（品號跟一般 6原 一樣），用訂單單號對揀貨總表：
   這張訂單有寄這個組合品到這間門市（門市入貨紀錄的 orders），就把 POS 上這張單的 CK-01（和 YB-86）組回組合品，最多到寄來的數量；
   其他的（現場買、沒有訂單單號、門市自己預留）：POS 同一張單上組合品的品號都有（例如 CA-07＋YC-09 腰帶），而且門市收過這個組合品，
   也組回組合品（2026-12-07 起，不管有沒有訂單；之前現場買的一律扣一般品，京站現場賣的 Hello Kitty 集齊組沒扣到組合庫存）。
   組合庫存不夠時，門市帳會改扣同一個品號第一段的一般品（見 shopLedger），不會因為這樣變缺口。
   沒有標題列：每一行找品號或品名，數量取那一行最後一個數字（舊做法）。
   回傳 groups：[{ shop, date（'' = 用畫面選的日期）, items: [{ product, quantity, pref }] }]
   opt.skip(shop, date, 代號, 舊代號)：回傳 true 的列不匯入（系統報表重複匯入時略過帶入過的列）；hashes：每間門市每天所有列的代號；
   alts：舊算法（交易時間序號四捨五入）的代號，跟之前記下的代號比對用 */
function parseShopPaste(text, sid, opt = {}) {
  const rows = splitTable(text), skipped = [], untracked = new Map(), otherWh = new Map(), hashes = new Map(), alts = new Map(), dup = new Map(), occ = lineCounter(), occA = lineCounter();
  let hi = -1, col = {};
  for (let i = 0; i < Math.min(rows.length, 8) && hi < 0; i++) {
    const f = re => rows[i].findIndex(c => re.test(c));
    const qty = f(/數量|件數|^數$|qty|quantity/i), code = f(/品號|商品編號|商品代碼|編號|代碼|貨號|sku/i), name = f(/品名|商品名稱|名稱|品項|商品/);
    // 新版交易明細表（2026-12-04 起）有「單號」（POS 交易單號 JS…）和「訂單單號」（預購 OO…）兩欄：組合品要用訂單單號
    const order = f(/訂單單號|訂單編號|銷貨單號/), doc = f(/^單號$/);
    if (qty >= 0 && (code >= 0 || name >= 0)) hi = i, col = { qty, code, name, date: f(/日期|date/i), wh: f(/倉庫|倉別|庫別/), shop: f(/門市|分店|店別|店名|store/i), batch: f(/批號|批次|^lot/i), order: order >= 0 ? order : doc, doc, time: f(/交易時間|交易序號|交易編號/) };
  }
  const ents = [];
  rows.forEach((cells, i) => {
    if (hi >= 0 && i <= hi) return; // 標題列（和上面的抬頭）
    if (cells.some(c => /^(合計|小計|總計|總和|total)/i.test(c))) return; // 合計列
    const line = cells.join(' ').slice(0, 40);
    let shop = sid, date = '', p = null, q = NaN, batch = '', code = '', key = 'r' + i, ord = '';
    if (hi >= 0) {
      if (col.wh >= 0 || col.shop >= 0) {
        const v = col.wh >= 0 ? cells[col.wh] || '' : cells[col.shop] || '', s = col.wh >= 0 ? SHOPS.find(x => x.pos === v.replace(/^0+(?=\d)/, '')) : v && SHOPS.find(x => v.includes(x.name));
        if (!s) { const vk = v.replace(/^0+(?=\d)/, '') || '空白'; otherWh.set(vk, (otherWh.get(vk) || 0) + 1); return; }
        shop = s.id;
      }
      code = col.code >= 0 ? (cells[col.code] || '').toUpperCase() : '';
      p = (code && matchProductCell(code)) || (col.name >= 0 && matchProductCell(cells[col.name])) || null;
      q = numCell(cells[col.qty]);
      batch = col.batch >= 0 ? cleanBatch(cells[col.batch]) : '';
      ord = col.order >= 0 ? orderNo(cells[col.order]) : '';
      key = ord || (col.doc >= 0 && cells[col.doc]) || (col.order >= 0 && cells[col.order]) || (col.time >= 0 && cells[col.time]) || key;
      if (col.date >= 0) { date = parseCellDate(cells[col.date]); if (!date) { if (p || q > 0) skipped.push(line); return; } }
    } else {
      let pi = -1;
      for (let k = 0; k < cells.length && !p; k++) { p = matchProductCell(cells[k]); if (p) pi = k; }
      for (let k = cells.length - 1; k >= 0; k--) { if (k === pi) continue; const n = numCell(cells[k]); if (Number.isFinite(n)) { q = n; break; } }
      if (p) code = productCodeOf(p.name).toUpperCase();
    }
    if (!(q > 0) || q >= 1e7) { if (p || (hi < 0 && cells.some(Boolean))) skipped.push(line); return; }
    if (p && isExcluded(p.name)) return;
    // 只匯同步範圍的品號（2026-11-23 起）：門市入貨只帶 CK、CC、CA、CL、CS、KA，其他的（蛋捲、費雪、蠟燭、Hello Kitty 盒…）匯進來只會變缺口
    if (p && !portalPrefixes().includes(codePrefix(productCodeOf(p.name)))) { code = code || productCodeOf(p.name); p = null; }
    if (!p && !code) { skipped.push(line); return; }
    // 這一列的代號：門市＋日期＋交易時間（沒有就用單號、訂單單號）＋品號＋數量（不含批號，新舊格式都一樣）
    let rowH = '';
    if (hi >= 0) {
      const tm = col.time >= 0 ? tsKey(cells[col.time]) : '', tid = tm || (col.doc >= 0 && clean(cells[col.doc])) || (col.order >= 0 && clean(cells[col.order])) || cells.join('¦');
      const cd = code || productCodeOf(p.name), lk = [shop, date, tid, cd, q].join('|'), h = lineHash(lk + '#' + occ(lk)), gk = shop + '|' + date; rowH = h;
      (hashes.get(gk) || hashes.set(gk, []).get(gk)).push(h);
      let ha = ''; if (tm) { const la = [shop, date, tsKey(cells[col.time], true), cd, q].join('|'), x = lineHash(la + '#' + occA(la)); if (x !== h) { ha = x; (alts.get(gk) || alts.set(gk, []).get(gk)).push(x); } }
      if (opt.skip && opt.skip(shop, date, h, ha)) { dup.set(gk, (dup.get(gk) || 0) + 1); return; }
    }
    ents.push({ shop, date, key, ord, code, p, left: q, h: rowH, batch, label: p ? p.name : `${code} ${col.name >= 0 ? cells[col.name] || '' : ''}`.trim() });
  });
  // 組合品：照訂單單號對門市入貨（揀貨總表寄來的組合品），其他照 POS 同一張單上的品號
  let comboN = 0;
  const out = new Map(), add = (shop, date, prod, q, batch) => {
    const k = shop + '|' + date, g = out.get(k) || { shop, date, m: new Map() }, x = g.m.get(prod.name) || { product: prod.name, quantity: 0, pref: {} };
    x.quantity = clampQty(x.quantity + q); if (batch) x.pref[batch] = clampQty((x.pref[batch] || 0) + q);
    g.m.set(prod.name, x); out.set(k, g);
  };
  if (hi >= 0) {
    const combos = data.products.filter(x => !x.virtual && !isExcluded(x.name) && productCodeOf(x.name).includes('|')).map(x => ({ p: x, codes: productCodeOf(x.name).toUpperCase().split('|') }));
    const byTxn = new Map(); for (const e of ents) { const k = `${e.shop}|${e.date}|${e.key}`; byTxn.set(k, [...(byTxn.get(k) || []), e]); }
    for (const g of byTxn.values()) {
      const { shop, date, ord, key } = g[0], elig = [];
      // 盒子換成配件（v109）：這張單盒子數×per 比 POS 刷的配件多，就補上不夠的（只在這張單裡用，不記成 POS 的列）
      for (const [bx, a] of Object.entries(BOX_ACC)) { const nb = sumQ(g.filter(e => e.code === bx), e => e.left), extra = clampQty(nb * a.per - sumQ(g.filter(e => e.code === a.code), e => e.left)); if (extra > 0) g.push({ shop, date, key, ord, code: a.code, p: null, left: extra, h: '', batch: '', box: bx, label: '' }); }
      // 把 POS 這張單上的品號組回組合品（每個品號各扣 n 個，第一段的批號帶到組合品），最多 cap 個；回傳組了幾個
      const grab = (c, need, cap) => {
        const got = need.map(cd => g.filter(e => e.code === cd && e.left > 0));
        if (!got.length || got.some(a => !a.length)) return 0;
        const n = Math.min(cap, ...got.map(a => sumQ(a, e => e.left))); if (!(n > 0)) return 0;
        got.forEach((a, k) => { let left = n; for (const e of a) { const t = clampQty(Math.min(e.left, left)); e.left = clampQty(e.left - t); left = clampQty(left - t); if (k === 0) add(shop, date, c.p, t, e.batch); } });
        comboN = clampQty(comboN + n);
        return n;
      };
      for (const c of combos) {
        if (!g.some(e => e.code === c.codes[0] && e.left > 0)) continue;
        const ins = data.shops.filter(r => r.shop === shop && r.type === 'in' && r.product === c.p.name && (!date || r.date <= date));
        if (!ins.length) continue; // 門市沒收過這個組合品
        // 1) 揀貨總表這張訂單有寄這個組合品來：組到寄來的數量；POS 上沒有的配件（盒子、腰帶）不用對
        if (ord && ins.some(r => r.orders)) { const cap = sumQ(ins, r => (r.orders && r.orders[ord]) || 0); if (cap > 0) grab(c, c.codes.filter(cd => g.some(e => e.code === cd)), cap); }
        elig.push(c);
      }
      // 2) 其他（現場買、門市預留、訂單沒寄這個組合品）：POS 這張單上組合品的品號都有就組合（2026-12-07 起，不管有沒有訂單單號）。
      //    2026-12-09 起（v105）一次一個輪流組：好幾個組合品共用同一個配件（小原／小朱／小藍 都用 YC-09 腰帶）時平均分，
      //    之前照產品清單順序先給第一個（東橋 12/03 小原×2、小朱×2、小藍×2＋腰帶×3＝集齊 1 組，被組成小原|腰帶 2、小朱|腰帶 1）
      for (let more = true; more;) { more = false; for (const c of elig) if (grab(c, c.codes, 1) > 0) more = true; }
    }
    // 3) 同一個訂單單號、不同張單（v106 起；v107 起一律跑）：剩下的蛋糕找同一個訂單單號還沒組的配件（這個檔案裡別張單、別天的；
    //    系統報表匯入 opt.acc＝ordAccCtx() 還有之前匯入記在 ordacc 的），前後 ORD_DAYS 天內，門市收過這個組合品就組回組合品，一次一個輪流
    const A = opt.acc || ordAccLocal();
    {
      const cakeCodes = new Set(combos.map(c => c.codes[0])), accCodes = new Set(combos.flatMap(c => c.codes.slice(1)).filter(cd => !cakeCodes.has(cd)));
      for (const e of ents) if (e.ord && e.h && cakeCodes.has(e.code)) A.seen.add(e.h);
      for (const e of ents) if (e.ord && e.h && accCodes.has(e.code) && (e.left > 0 || A.items[e.h])) A.put.set(e.h, { s: e.shop, d: e.date, o: e.ord, c: e.code, q: e.left });
      const poolOf = (shop, ord, d) => [...new Set([...Object.keys(A.items), ...A.put.keys()])].map(hA => ({ hA, it: A.put.get(hA) || A.items[hA] })).filter(({ it }) => it && it.s === shop && it.o === ord && it.d >= addDays(d, -ORD_DAYS) && it.d <= addDays(d, ORD_DAYS)).map(({ hA, it }) => ({ hA, c: it.c, left: clampQty(it.q - ordAccUsed(A, hA)) })).filter(x => x.left > 0);
      const cakes = ents.filter(e => e.ord && e.h && e.p && e.left > 0 && cakeCodes.has(e.code)).sort((a, b) => cmp(a.date, b.date));
      for (const e of cakes) {
        const P = poolOf(e.shop, e.ord, e.date); if (!P.length) continue;
        const elig = combos.filter(c => c.codes[0] === e.code && c.codes.length > 1 && c.codes.slice(1).every(cd => P.some(x => x.c === cd)) && data.shops.some(r => r.shop === e.shop && r.type === 'in' && r.product === c.p.name && (!e.date || r.date <= e.date)));
        for (let more = true; more && e.left > 0;) {
          more = false;
          for (const c of elig) {
            if (!(e.left > 0)) break;
            const parts = c.codes.slice(1).map(cd => P.find(x => x.c === cd && x.left > 0)); if (parts.some(x => !x)) continue;
            const t = clampQty(Math.min(1, e.left, ...parts.map(x => x.left))); if (!(t > 0)) continue;
            e.left = clampQty(e.left - t);
            for (const x of parts) { x.left = clampQty(x.left - t); const m = A.use.get(x.hA) || {}; m[e.h] = clampQty((m[e.h] || 0) + t); A.use.set(x.hA, m); const ae = ents.find(y => y.h === x.hA); if (ae) ae.left = clampQty(ae.left - t); }
            add(e.shop, e.date, c.p, t, e.batch); comboN = clampQty(comboN + t); A.n = clampQty(A.n + t); more = true;
          }
        }
      }
      // 還是一般品、有訂單單號的蛋糕記下來：之後匯入同一個訂單單號的配件時回頭改（ordBackPlan）
      for (const e of ents) if (e.ord && e.h && e.p && cakeCodes.has(e.code) && (e.left > 0 || A.ck[e.h])) A.ckPut.set(e.h, { s: e.shop, d: e.date, o: e.ord, c: e.code, q: e.left, b: e.batch || '', pn: e.p.name });
    }
  }
  for (const e of ents) {
    if (!(e.left > 0)) continue;
    if (e.p) add(e.shop, e.date, e.p, e.left, e.batch); else untracked.set(e.label, clampQty((untracked.get(e.label) || 0) + e.left));
  }
  const groups = [...out.values()].sort((x, y) => cmp(x.shop === sid ? '' : x.shop, y.shop === sid ? '' : y.shop) || cmp(x.date, y.date))
    .map(g => ({ shop: g.shop, date: g.date, items: [...g.m.values()].map(x => Object.keys(x.pref).length ? x : { product: x.product, quantity: x.quantity }).sort((a, b) => productOrder(a.product, b.product)) }));
  return { groups, items: groups.flatMap(g => g.items), skipped, untracked, otherWh, comboN, header: hi >= 0, dateCol: hi >= 0 && col.date >= 0, shopCol: hi >= 0 && (col.wh >= 0 || col.shop >= 0), hashes, alts, dup };
}
const shopImportId = (sid, type, date, product) => `imp-${type}-${sid}-${date}-${productCodeOf(product)}`;
function shopImportRecords(sid, type, date, items, note = '批次匯入') {
  const who = myName(), at = nowIso(), old = new Map(data.shops.filter(r => r.shop === sid && r.type === type && r.date === date && String(r.id).startsWith(`imp-${type}-${sid}-${date}-`)).map(r => [r.id, r]));
  const recs = items.map(x => {
    const id = shopImportId(sid, type, date, x.product), o = old.get(id), pref = x.pref && Object.keys(x.pref).length ? x.pref : undefined;
    if (o) { const { pref: _drop, ...rest } = o; return { ...rest, product: x.product, quantity: x.quantity, ...(pref ? { pref } : {}), ...stampEdit() }; }
    return { id, shop: sid, type, date, product: x.product, quantity: x.quantity, batch: '', ...(pref ? { pref } : {}), note, seq: nextSeq(), by: who, at };
  });
  const keep = new Set(recs.map(r => r.id));
  return { recs, removes: [...old.keys()].filter(id => !keep.has(id)), replaced: old.size };
}
// 加上去（系統報表重複匯入：只有沒帶入過的列）：同一天同一個產品的匯入紀錄數量相加、批號合併，其他不動
function shopImportAdd(sid, type, date, items, note = '批次匯入') {
  const who = myName(), at = nowIso();
  const recs = items.map(x => {
    const id = shopImportId(sid, type, date, x.product), o = data.shops.find(r => r.id === id), add = x.pref && Object.keys(x.pref).length ? x.pref : null;
    if (!o) return { id, shop: sid, type, date, product: x.product, quantity: x.quantity, batch: '', ...(add ? { pref: add } : {}), note, seq: nextSeq(), by: who, at };
    const pref = { ...(o.pref || {}) }; if (add) for (const [b, q] of Object.entries(add)) pref[b] = clampQty((pref[b] || 0) + q);
    return { ...o, quantity: clampQty(o.quantity + x.quantity), ...(Object.keys(pref).length ? { pref } : {}), ...stampEdit() };
  });
  return { recs, removes: [], replaced: 0 };
}
// 同一間門市、同一天的好幾組（選了好幾個檔案）合成一組：同一個產品數量相加、批號合併
function mergeShopGroups(gs) {
  const m = new Map();
  for (const g of gs) {
    const k = g.shop + '|' + g.date, o = m.get(k) || { shop: g.shop, date: g.date, by: new Map() };
    for (const it of g.items) { const x = o.by.get(it.product) || { product: it.product, quantity: 0, pref: {} }; x.quantity = clampQty(x.quantity + it.quantity); for (const [b, q] of Object.entries(it.pref || {})) x.pref[b] = clampQty((x.pref[b] || 0) + q); o.by.set(it.product, x); }
    m.set(k, o);
  }
  return [...m.values()].map(o => ({ shop: o.shop, date: o.date, items: [...o.by.values()].map(x => Object.keys(x.pref).length ? x : { product: x.product, quantity: x.quantity }).sort((a, b) => productOrder(a.product, b.product)) }));
}
// 讀檔案：Excel（.xlsx／.xls，第一個有資料的工作表）或 CSV／文字檔（UTF-8，讀起來是亂碼就改用 Big5）→ 轉成用 Tab 分隔的文字（格子裡的換行改成空白）
async function readTableFile(file) {
  const nm = (file.name || '').toLowerCase();
  if (/\.(xlsx|xlsm|xls|ods)$/.test(nm)) {
    const XLSX = await loadXLSX(), wb = XLSX.read(await file.arrayBuffer(), { type: 'array' });
    const ws = wb.SheetNames.map(n => wb.Sheets[n]).find(w => w && w['!ref']) || wb.Sheets[wb.SheetNames[0]];
    return XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: '', blankrows: false }).map(r => r.map(c => String(c ?? '').replace(/[\t\r\n]+/g, ' ')).join('\t')).join('\n');
  }
  const buf = await file.arrayBuffer();
  let t = new TextDecoder('utf-8').decode(buf);
  if (t.includes('\ufffd')) { try { t = new TextDecoder('big5').decode(buf); } catch (e) {} }
  return t.replace(/^\ufeff/, '');
}
const prefText = pref => pref ? Object.entries(pref).map(([b, q]) => `${b}×${fmt(q)}`).join('、') : '';
async function openShopImport(sid) {
  if (!can(shopPerm(sid))) return;
  const name = shopName(sid), whNote = SHOPS.map(x => `${x.pos}＝${x.name}`).join('、');
  const pr = modal({ title: `${name}門市：匯入銷售／報廢`, ok: '匯入', wide: true,
    html: `<p class="modal-note"><strong>選擇檔案</strong>（POS 銷售明細等 Excel .xls／.xlsx 或 CSV）或從 Excel <strong>直接複製貼上</strong>。有標題列就照欄位讀：<strong>品號</strong>（或品名）、<strong>數量</strong>；有<strong>日期</strong>欄照每一列的日期分開匯入；有<strong>倉庫</strong>欄照代號分門市（${esc(whNote)}；1＝總公司不匯入，總公司的出貨照入口網站總表的實際揀貨）；有<strong>批號</strong>欄就先扣那個批號，門市沒有那個批號才照先到期先扣。<strong>組合品</strong>（6原|天蠍烙、小原|Hello Kitty小腰帶 等）：POS 同一張單上組合品的品號都有（例如 CA-07＋YC-09 腰帶）就扣組合品，不管有沒有訂單單號；有訂單單號、總公司有寄這個組合品來的，POS 上沒刷配件也組合。組合品不夠時改扣一般品。不在產品清單的（運費、蠟燭…）不匯入。同一天、同一類別再匯入一次會<strong>取代</strong>上次匯入的數字；手動登錄的不受影響。</p>
      <div class="form-grid"><div class="field"><label for="si-date">日期（檔案裡沒有日期欄時用）</label><input id="si-date" type="date" value="${TODAY()}"></div><div class="field"><label for="si-type">類別</label><select id="si-type"><option value="sale">銷售</option><option value="waste">報廢</option><option value="take">領取</option></select></div><div class="field span2"><label for="si-file">選擇檔案</label><input id="si-file" type="file" accept=".xlsx,.xls,.xlsm,.ods,.csv,.txt,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel"></div></div>
      <label id="si-allrow" class="tog" for="si-all" hidden><input id="si-all" type="checkbox" checked> <span id="si-alltext">同時匯入其他門市</span></label>
      <div class="field"><label for="si-text">或貼上資料（選了檔案會自動帶進來，可以再改）</label><textarea id="si-text" rows="6" wrap="off" placeholder="例如：&#10;品號	品名	數量&#10;CK-01	6原	5&#10;CK-01|YB-86	6原|天蠍烙(閃耀)	3"></textarea></div>
      <div id="si-preview"></div><p class="modal-error" hidden></p>`,
    collect: b => {
      const date = b.querySelector('#si-date').value, type = b.querySelector('#si-type').value, r = parseShopPaste(b.querySelector('#si-text').value, sid), all = b.querySelector('#si-all').checked;
      const st0 = shopStartDate(), gs = r.groups.filter(g => g.shop === sid || (all && can(shopPerm(g.shop)))).filter(g => !st0 || !(g.date || date) || (g.date || date) >= st0);
      if (!gs.length) throw Error(r.items.length ? `檔案裡沒有${name}的資料（倉庫代號 ${SHOPS.find(x => x.id === sid).pos}）` : '沒有對到任何產品和數量，請確認內容有品號（或品名）和數量');
      if (!r.dateCol && !isDate(date)) throw Error('請選日期');
      return { type, groups: gs.map(g => ({ shop: g.shop, date: g.date || date, items: g.items })) };
    } });
  const body = $('modalBody'), upd = () => {
    const date = body.querySelector('#si-date').value, type = body.querySelector('#si-type').value, r = parseShopPaste(body.querySelector('#si-text').value, sid), box = body.querySelector('#si-preview');
    const others = [...new Set(r.groups.map(g => g.shop))].filter(x => x !== sid && can(shopPerm(x))), allRow = body.querySelector('#si-allrow');
    allRow.hidden = !others.length; body.querySelector('#si-alltext').textContent = `同時匯入其他門市（${others.map(shopName).join('、')}）`;
    const all = body.querySelector('#si-all').checked;
    if (!r.items.length && !r.skipped.length && !r.untracked.size && !r.otherWh.size) { box.innerHTML = ''; return; }
    const gs = r.groups.filter(g => g.shop === sid || (all && others.includes(g.shop))).map(g => ({ shop: g.shop, date: g.date || date, items: g.items })).filter(g => isDate(g.date));
    let list = data.shops; const done = [];
    for (const g of gs) { const x = shopImportRecords(g.shop, type, g.date, g.items); list = [...list.filter(y => !x.removes.includes(y.id) && !x.recs.some(z => z.id === y.id)), ...x.recs]; done.push({ ...g, ...x }); }
    const Ls = new Map([...new Set(done.map(g => g.shop))].map(x => [x, shopLedger(x, list)])), outOf = (g, rec) => rec && Ls.get(g.shop).outs.get(rec.id);
    const short = sumQ(done.flatMap(g => g.recs.map(rec => (outOf(g, rec) || {}).short || 0)), v => v), replaced = sumQ(done, g => g.replaced), multi = new Set(done.map(g => g.shop)).size > 1;
    const rows = done.flatMap(g => g.items.map(x => { const rec = g.recs.find(y => y.product === x.product), o = outOf(g, rec); return `<tr>${multi ? td(esc(shopName(g.shop))) : ''}${tdm(g.date)}${td(`<strong>${esc(x.product)}</strong>`)}<td class="num">${fmt(x.quantity)}</td>${tdm(prefText(x.pref) || '—')}${td(esc(o ? shopPartsText(o.parts) || '—' : '—'))}<td class="num">${o && o.short ? badge(fmt(o.short), 'bad') : '—'}</td></tr>`; }));
    const perShop = [...new Set(done.map(g => g.shop))].map(x => `${shopName(x)} ${fmt(sumQ(done.filter(g => g.shop === x).flatMap(g => g.items)))} 個`).join('、');
    const wh = [...r.otherWh.entries()].map(([k, n]) => `${k}${posWhName(k) ? ' ' + posWhName(k) : ''}（${n} 列）`).join('、'), un = [...r.untracked.keys()];
    const dates = [...new Set(done.map(g => g.date))];
    box.innerHTML = `<div class="notice${short || r.skipped.length ? ' warning' : ''}">${r.dateCol ? `檔案裡的日期：${esc(dates.map(shortDate).join('、') || '—')}。` : ''}會匯入 ${done.reduce((s, g) => s + g.items.length, 0)} 筆${multi || r.shopCol ? `：${esc(perShop)}` : `、共 ${fmt(sumQ(done.flatMap(g => g.items)))} 個`}${r.comboN ? `；照訂單單號組成組合品 ${fmt(r.comboN)} 個` : ''}${replaced ? `；會取代上次匯入的 ${replaced} 筆` : ''}${short ? `；有 ${fmt(short)} 個庫存不夠扣（缺口${type === 'sale' ? '，過了可販售期的不能銷售' : ''}）` : ''}${r.skipped.length ? `；略過 ${r.skipped.length} 行（數量或日期讀不到）：${esc(r.skipped.slice(0, 3).join('｜'))}${r.skipped.length > 3 ? '…' : ''}` : ''}</div>
      ${wh || un.length ? `<p class="modal-note">${wh ? `不是門市的倉庫沒有匯入：${esc(wh)}${[...r.otherWh.keys()].some(posWhName) ? '（總公司的出貨已經照入口網站總表的實際揀貨帶入）' : ''}。` : ''}${un.length ? `不在產品清單或不在追蹤範圍（只匯 ${esc(portalPrefixes().join('、'))} 開頭的）、沒有匯入的 ${un.length} 種：${esc(un.slice(0, 8).join('、'))}${un.length > 8 ? '…' : ''}` : ''}</p>` : ''}
      <div class="table-scroll">${table([...(multi ? ['門市'] : []), '日期', '產品', '數量#', 'POS 批號', '預估扣除（批號優先，再先到期先扣）', '缺口#'], rows, '')}</div>`;
  };
  for (const id of ['si-date', 'si-type', 'si-text']) body.querySelector('#' + id).addEventListener('input', upd);
  for (const id of ['si-type', 'si-all']) body.querySelector('#' + id).addEventListener('change', upd);
  body.querySelector('#si-file').addEventListener('change', async e => {
    const f = e.target.files && e.target.files[0]; if (!f) return;
    try { body.querySelector('#si-text').value = await readTableFile(f); upd(); toast(`已讀入「${f.name}」，請看下面的預覽`, false, 3000); }
    catch (err) { toast('檔案讀取失敗：' + (err && err.message || err), true, 7000); }
  });
  const res = await pr;
  if (!res) return;
  act(() => {
    const sum = new Map();
    for (const g of res.groups) {
      if (!can(shopPerm(g.shop))) continue;
      const { recs, removes } = shopImportRecords(g.shop, res.type, g.date, g.items);
      if (removes.length) FEStore.removeMany('shop', removes);
      FEStore.saveMany('shop', recs);
      const x = sum.get(g.shop) || { n: 0, q: 0, rm: 0, ids: [], dates: [] }; x.n += recs.length; x.q += sumQ(recs); x.rm += removes.length; x.ids.push(...recs.map(r => r.id)); x.dates.push(g.date); sum.set(g.shop, x);
    }
    let short = 0;
    const msg = [...sum.entries()].map(([shop, x]) => { const L = shopLedger(shop), sh = sumQ(x.ids, id => (L.outs.get(id) || {}).short || 0); short += sh; const ds = [...new Set(x.dates)].sort(); return `${shopName(shop)} ${ds.length > 1 ? `${shortDate(ds[0])}～${shortDate(ds[ds.length - 1])}` : shortDate(ds[0])} ${x.n} 筆、${fmt(x.q)} 個${x.rm ? `（移除上次匯入、這次沒有的 ${x.rm} 筆）` : ''}${sh ? `，缺口 ${fmt(sh)} 個` : ''}`; }).join('；');
    toast(`已匯入${SHOP_TYPES[res.type]}：${msg}`, !!short, short ? 9000 : 6000);
  });
}
// 可販售期設定（只用在門市：出庫日算第 1 天）
async function editShopRule() {
  if (!can('setting')) return;
  const r = sellRule(), f = (id, lab, v, max) => `<div class="field"><label for="${id}">${lab}</label><input id="${id}" type="number" min="1" max="${max}" step="1" value="${v}"></div>`;
  const res = await modal({ title: '可販售期', ok: '儲存',
    html: `<p class="modal-note">只用在<strong>門市</strong>：出庫日（＝排單日）算第 1 天，最後可販售日＝出庫日＋可販售天數－1。生巧克力＝品號 CL 開頭，其他都算蛋糕類。改了之後，門市現有的庫存也會照新規則重算。總公司不受影響（照半成品、現貨的有效日期）。</p>${f('sl-cd', '蛋糕類：可販售幾天', r.cake.days, 365)}${f('sl-cw', '蛋糕類：第幾天開始提醒', r.cake.warnFrom, 365)}${f('sl-hd', '生巧克力：可販售幾天', r.choc.days, 365)}${f('sl-hw', '生巧克力：第幾天開始提醒', r.choc.warnFrom, 365)}<p class="modal-error" hidden></p>`,
    collect: b => {
      const v = id => Number(b.querySelector('#' + id).value), out = { cake: { days: v('sl-cd'), warnFrom: v('sl-cw') }, choc: { days: v('sl-hd'), warnFrom: v('sl-hw') } };
      for (const [k, x] of Object.entries(out)) { if (!Number.isInteger(x.days) || x.days < 1 || x.days > 365) throw Error(`${SELL_NAMES[k]}的可販售天數要是 1～365 的整數`); if (!Number.isInteger(x.warnFrom) || x.warnFrom < 1 || x.warnFrom > x.days) throw Error(`${SELL_NAMES[k]}的提醒日要在第 1～${x.days} 天之間`); }
      return out;
    } });
  if (!res) return;
  act(() => { FEStore.save('settings', { id: 'sell', ...res }); toast(`可販售期已更新：蛋糕類 ${res.cake.days} 天（第 ${res.cake.warnFrom} 天起提醒）、生巧克力 ${res.choc.days} 天（第 ${res.choc.warnFrom} 天起提醒）`); });
}
// 表單：入貨要批號（列出工廠現貨的批號），到期日自動＝日期＋門市保存天數；銷售、報廢的批號選填（選門市現有的批號）
function shopFormSync(sid) {
  const type = $('shType-' + sid).value, date = $('shDate-' + sid).value, p = getProduct($('shProduct-' + sid).value), box = $('shPreview-' + sid), q = Number($('shQty-' + sid).value), batch = cleanBatch($('shBatch-' + sid).value);
  $('shBatchLab-' + sid).textContent = type === 'in' ? '批號（選填）' : '批號（選填）';
  $('shBatch-' + sid).placeholder = type === 'in' ? '不填＝自動推定' : '不填＝先到期先扣';
  const opts = !p ? [] : type === 'in' ? factoryBatches(p.name).map(x => [x.batch, `工廠 ${x.date} 入庫${x.left > 0 ? `，還剩 ${fmt(x.left)}` : '，已出完'}`])
    : [...new Map(shopLedger(sid).lots.filter(l => l.product === p.name && l.left > 0 && l.batch).map(l => [l.batch, `門市到期 ${l.expiry}，剩 ${fmt(l.left)}`])).entries()];
  $('shBatchList-' + sid).innerHTML = opts.map(([v, l]) => `<option value="${esc(v)}" label="${esc(l)}"></option>`).join('');
  if (!p || !isDate(date)) { box.hidden = true; return; }
  if (type === 'in') {
    let guess = '';
    if (!batch && q > 0) { const tmp = { id: '__preview__', shop: sid, type: 'in', date, product: p.name, quantity: q, batch: '', expiryDate: shopExpiryFor(p.name, date), seq: Date.now() }; guess = shopInText(tmp, shopBatchPlan([...data.shops, tmp])); }
    box.hidden = false; box.className = `notice${guess.includes('批號不明') ? ' warning' : ''}`;
    box.textContent = `可販售到：${shopExpiryFor(p.name, date)}（${date} 入貨算第 1 天，${SELL_NAMES[sellKind(p.name)]}可販售 ${sellOf(p.name).days} 天、第 ${sellOf(p.name).warnFrom} 天起提醒）${batch ? `｜批號 ${batch}` : guess ? `｜${guess}（照總公司 ${date} 的出貨扣批）${guess.includes('批號不明') ? '：總公司當天這個品號的出貨不夠分，多的標「批號不明」' : ''}` : '｜批號不填會自動推定'}${batch && opts.length && !opts.some(([v]) => v === batch) ? '（不在工廠現貨的批號清單裡，請再確認）' : ''}`;
    return;
  }
  if (!(q > 0)) { box.hidden = true; return; }
  const o = shopLedger(sid, [...data.shops, { id: '__preview__', shop: sid, type, date, product: p.name, quantity: q, batch, seq: Date.now() }]).outs.get('__preview__');
  box.hidden = false; box.className = `notice${o.short ? ' warning' : ''}`;
  box.textContent = `預估會扣：${shopPartsText(o.parts) || '沒有可扣的庫存'}${o.short ? `；缺 ${fmt(o.short)} ${getUnit(p.name)}${type === 'sale' ? '（已過期的不能銷售，要用「報廢」扣）' : ''}` : ''}`;
}
function resetShopForm(sid, keep = false) {
  if (!keep) { $('shDate-' + sid).value = TODAY(); $('shType-' + sid).value = 'in'; $('shProduct-' + sid).value = ''; }
  for (const f of ['shBatch-', 'shQty-', 'shNote-']) $(f + sid).value = '';
  shopFormSync(sid);
}
function saveShop(e, sid) { e.preventDefault(); if (!can(shopPerm(sid))) return; act(() => {
  const date = $('shDate-' + sid).value, type = $('shType-' + sid).value, product = clean($('shProduct-' + sid).value), quantity = inputPositive('shQty-' + sid), note = clean($('shNote-' + sid).value), batch = cleanBatch($('shBatch-' + sid).value);
  if (!isDate(date) || !product) throw Error('請輸入日期與產品');
  if (!SHOP_TYPES[type]) throw Error('請選擇類別');
  if (!getProduct(product)) throw Error('此產品尚未建檔，請從清單選擇（可輸入品號或品名搜尋）');
  const rec = { id: uid(), shop: sid, type, date, product, quantity, batch, note, seq: nextSeq(), ...stampNew() };
  if (type === 'in') rec.expiryDate = shopExpiryFor(product, date);
  const o = type === 'in' ? null : shopLedger(sid, [...data.shops, rec]).outs.get(rec.id);
  FEStore.save('shop', rec);
  resetShopForm(sid, true);
  toast(o && o.short ? `已登錄${SHOP_TYPES[type]}：扣 ${fmt(o.done)}，缺 ${fmt(o.short)}（庫存不夠${batch ? '、這個批號不夠' : ''}${type === 'sale' ? '，或剩下的已過期' : ''}）` : type === 'in' ? `已登錄${shopName(sid)}門市入貨 ${fmt(quantity)} ${getUnit(product)}（${shopInText(rec)}），可販售到 ${rec.expiryDate}` : `已登錄${shopName(sid)}門市${SHOP_TYPES[type]} ${fmt(quantity)} ${getUnit(product)}`, !!(o && o.short), o && o.short ? 7000 : 5000);
}); }

/* ---------- 批號產生（依「活頁簿1.xlsx」的批號規則） ----------
   批號 8 碼：第 1、2、7、8 碼＝品號碼；第 3 碼＝月碼；第 4 碼＝年碼；第 5、6 碼＝日期碼
   例：CK-08 在 2026-11-11 生產 → 品號碼 CK08、月碼 A、年碼 S、日期碼 1B → CKAS1B08
   品號碼預設取品號第一段（CK-08 → CK＋08），可在「批號產生」頁逐項自訂（存在 settings 'batch'.codes，以品號為 key） */
const MONTH_CODES = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0', 'A', 'B'];
const YEAR_BASE = 2024, YEAR_CODES = 'QRSTUVWXYZ'; // 2024＝Q … 2033＝Z
const monthCode = m => MONTH_CODES[m - 1] || '';
const yearCode = y => YEAR_CODES[y - YEAR_BASE] || '';
const dayCode = d => d >= 1 && d <= 31 ? String(d % 10) + (d < 10 ? String(d) : String.fromCharCode(65 + d - 10)) : '';
// 反過來：從批號讀出日期（現貨批號＝轉現貨那天＝出庫單上的「製造日期」），讀不出來回傳 ''
function batchDate(b) {
  b = String(b || ''); if (b.length !== 8) return '';
  const m = MONTH_CODES.indexOf(b[2]) + 1, y = YEAR_BASE + YEAR_CODES.indexOf(b[3]), c = b[5], d = /[0-9]/.test(c) ? Number(c) : c.charCodeAt(0) - 55;
  if (m < 1 || YEAR_CODES.indexOf(b[3]) < 0 || !(d >= 1 && d <= 31) || dayCode(d) !== b.slice(4, 6)) return '';
  const ds = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`; return isDate(ds) ? ds : '';
}
const batchMd = b => { const d = batchDate(b); return d ? `${Number(d.slice(5, 7))}/${Number(d.slice(8))}` : ''; };
const batchMeta = () => FEStore.get('settings', 'batch') || {};
const customCodes = () => { const c = batchMeta().codes; return c && typeof c === 'object' ? c : {}; };
const BCODE_RE = /^[A-Z0-9]{4}$/;
// 自動品號碼：品號第一段「英文 2 碼－數字 1～2 碼」→ 英文＋兩位數字（CK-08 → CK08、KA-1 → KA01）
function autoProductCode(name) { const m = /^([A-Za-z]{2})-?(\d{1,2})(?![\d])/.exec(productCodeOf(name).split('|')[0]); return m ? (m[1] + m[2].padStart(2, '0')).toUpperCase() : ''; }
function productBatchCode(name) { const c = customCodes()[productCodeOf(name)]; return BCODE_RE.test(c || '') ? c : autoProductCode(name); }
// 產生批號；品號碼或日期不能編碼時回傳 ''
function makeBatch(name, date) {
  if (!isDate(date)) return '';
  const pc = productBatchCode(name), [y, m, d] = date.split('-').map(Number), mc = monthCode(m), yc = yearCode(y), dc = dayCode(d);
  return pc && mc && yc && dc ? pc.slice(0, 2) + mc + yc + dc + pc.slice(2) : '';
}
const batchFor = (name, date) => makeBatch(name, date) || String(date).replace(/-/g, '');
function renderBatchRule(today) {
  for (const id of ['brDate', 'brListDate']) if (!$(id).value) $(id).value = today;
  // 1. 查批號
  const name = clean($('brProduct').value), date = $('brDate').value, p = getProduct(name), box = $('brResult');
  if (!name || !p || !isDate(date)) box.innerHTML = `<div class="empty">${name && !p ? '找不到這個產品，請從清單選擇（可輸入品號或品名）' : '選產品和生產日期，就會產生批號與有效日期'}</div>`;
  else {
    const b = makeBatch(p.name, date), pc = productBatchCode(p.name), [y, m, d] = date.split('-').map(Number), exp = addDays(date, p.shelfDays);
    box.innerHTML = b ? `<div class="br-code mono">${esc(b)}</div><div class="br-parts"><span><b class="mono">${esc(pc.slice(0, 2))}</b>品號碼（1-2 碼）</span><span><b class="mono">${esc(monthCode(m))}</b>${m} 月（第 3 碼）</span><span><b class="mono">${esc(yearCode(y))}</b>${y} 年（第 4 碼）</span><span><b class="mono">${esc(dayCode(d))}</b>${d} 日（第 5-6 碼）</span><span><b class="mono">${esc(pc.slice(2))}</b>品號碼（7-8 碼）</span></div><p class="br-exp">半成品有效日期：<strong>${esc(exp)}</strong>（${esc(date)} ＋ 保存 ${fmt(p.shelfDays)} 天）｜當天轉現貨的話，現貨有效日期：<strong>${esc(addDays(date, stockDaysOf()))}</strong>（＋${stockDaysOf()} 天）</p>`
      : `<div class="notice warning">${!pc ? `「${esc(p.name)}」的品號沒辦法自動變成 4 碼品號碼，請在下方「品號碼對照」設定。` : `${y} 年沒有年碼（規則只到 ${YEAR_BASE}～${YEAR_BASE + YEAR_CODES.length - 1} 年），請更新批號規則。`}</div>`;
  }
  // 2. 某一天的生產批號
  const ld = $('brListDate').value, prods = data.movements.filter(r => r.type === 'production' && r.date === ld).sort((a, b) => productOrder(a.product, b.product) || cmp(a.batch, b.batch));
  $('brListCount').textContent = isDate(ld) ? `${ld} 共 ${prods.length} 筆生產（入口網站同步後自動帶入批號與有效日期）` : '請選日期';
  $('brList').innerHTML = table(['產品', '類別', '數量#', '批號', '製作日期', '有效日期'], prods.map(r => `<tr>${td(`<strong>${esc(r.product)}</strong>`)}${td(esc(prodKind(r) || '生產'))}<td class="num">${fmt(r.quantity)} ${esc(getUnit(r.product))}</td>${td(r.batch === '—' ? `— ${badge('半成品', 'other')}` : `<span class="mono">${esc(r.batch)}</span>${r.batch === makeBatch(r.product, r.date) ? '' : ' ' + badge('舊格式', 'other')}`)}${tdm(r.manufactureDate)}${tdm(expShow(prodExp(r)))}</tr>`), '這天沒有生產紀錄');
  // 3. 品號碼對照
  const codes = customCodes(), list = searchable(byProductName(data.products.filter(x => !x.virtual)), $('brFilter').value, ['name']);
  $('brCodeCount').textContent = `共 ${list.length} 項產品；品號碼預設取品號（CK-08 → CK08），需要時可自訂`;
  $('brCodes').innerHTML = table(['產品', '品號碼', '來源', `今天（${shortDate(today)}）的批號`, '保存天數#', '今天生產的有效日期', ...(can('setting') ? ['管理'] : [])], list.map(x => {
    const custom = BCODE_RE.test(codes[productCodeOf(x.name)] || ''), pc = productBatchCode(x.name), b = makeBatch(x.name, today);
    return `<tr>${td(`<strong>${esc(x.name)}</strong>`)}${td(pc ? `<span class="mono">${esc(pc)}</span>` : badge('無法自動產生', 'bad'))}${td(custom ? badge('自訂', 'future') : badge('自動', 'other'))}${td(b ? `<span class="mono">${esc(b)}</span>` : '—')}<td class="num">${fmt(x.shelfDays)}</td>${tdm(addDays(today, x.shelfDays))}${can('setting') ? td(`<button type="button" class="btn small" data-action="edit-bcode" data-id="${esc(x.name)}">修改</button>`) : ''}</tr>`;
  }), '沒有產品');
}
function renderBatchRefs() {
  const cell = (k, v) => `<div class="br-ref-cell"><span>${esc(k)}</span><b class="mono">${esc(v)}</b></div>`;
  $('brRefs').innerHTML = `<div class="br-ref"><h3>月碼（第 3 碼）</h3><div class="br-ref-grid">${MONTH_CODES.map((c, i) => cell(`${i + 1} 月`, c)).join('')}</div></div>`
    + `<div class="br-ref"><h3>年碼（第 4 碼）</h3><div class="br-ref-grid">${[...YEAR_CODES].map((c, i) => cell(`${YEAR_BASE + i}`, c)).join('')}</div></div>`
    + `<div class="br-ref"><h3>日期碼（第 5、6 碼）</h3><div class="br-ref-grid">${Array.from({ length: 31 }, (_, i) => cell(`${i + 1} 日`, dayCode(i + 1))).join('')}</div></div>`;
}
async function editBatchCode(name) {
  if (!can('setting')) return;
  const code = productCodeOf(name), cur = customCodes()[code] || '', auto = autoProductCode(name);
  const res = await modal({ title: `「${name}」的品號碼`, ok: '儲存',
    html: `<p class="modal-note">品號碼是批號的第 1、2、7、8 碼，共 4 碼英文或數字。留空＝用自動的${auto ? `「${esc(auto)}」` : '（這個品號沒辦法自動產生，一定要填）'}。同一個品號（${esc(code)}）的產品都會用這個品號碼。</p><div class="field"><label for="bc-code">品號碼</label><input id="bc-code" value="${esc(cur)}" maxlength="4" placeholder="${esc(auto || '例如 CK08')}" autocomplete="off" style="text-transform:uppercase"></div><p class="modal-error" hidden></p>`,
    collect: b => { const v = clean(b.querySelector('#bc-code').value).toUpperCase(); if (v && !BCODE_RE.test(v)) throw Error('品號碼要剛好 4 碼英文或數字'); return { v }; } });
  if (!res) return;
  const meta = batchMeta(), codes = { ...customCodes() };
  if (res.v && res.v !== auto) codes[code] = res.v; else delete codes[code];
  act(() => { FEStore.save('settings', { ...meta, id: 'batch', codes }); toast(res.v && res.v !== auto ? `已設定品號碼 ${res.v}；之後同步的生產會用新的批號` : '已改回自動品號碼'); });
}

/* ---------- 入口網站同步（書籤帶入 半成品入庫＝生產、實際揀貨＝出貨）---------- */
const PORTAL_URL = 'https://cheeseduke.flowings.app/logistics-console';
const PORTAL_DAYS = 14;
const CODE_RE = /^[\w.|\-]{1,60}$/;
const canPortal = () => can('produce') || can('ship');
const PORTAL_BM_V = 6; // 目前書籤的版本（書籤裡的 v）；上次同步用比這個舊的書籤，畫面上方會一直提醒換書籤
const portalMeta = () => FEStore.get('settings', 'portal') || {};
// 預設起算日＝期初庫存（不含入口網站帶入的期初現貨 pt-o-）最晚入帳日的隔天
function defaultSyncFrom() { const last = data.opening.reduce((m, r) => !r.id.startsWith('pt-') && r.entryDate > m ? r.entryDate : m, ''); return last ? addDays(last, 1) : ''; }
const syncFromDate = () => isDate(portalMeta().syncFrom) ? portalMeta().syncFrom : defaultSyncFrom();
// 只同步這些開頭的品號（品號第一段「-」前面的英文，例如 CK-01|YB-08 → CK）；設定存在 settings 'portal'.prefixes
const DEFAULT_PREFIXES = ['CK', 'CC', 'CA', 'CL', 'CS', 'KA'];
const parsePrefixes = s => [...new Set(String(s || '').toUpperCase().split(/[\s,，、;；]+/).map(x => x.trim()).filter(x => /^[A-Z0-9]{1,10}$/.test(x)))];
const portalPrefixes = () => { const p = portalMeta().prefixes; return Array.isArray(p) && p.length ? p : DEFAULT_PREFIXES; };
const codePrefix = code => String(code).split(/[-|]/)[0].toUpperCase();
// 兩種流程，依「改用全現貨模式的日期」（settings 'portal'.stockFrom）切換，每一天各自套用：
//   半成品模式：半成品入庫＝有效期批次、生產轉現貨＝當天現貨（無效期）；出貨 ①現貨 ②半成品（FEFO）③當天生產轉現貨
//   全現貨模式：當天生產（半成品入庫＋生產轉現貨）＝一個有效期的現貨批次；出貨 ①既有現貨（FEFO）②當天生產，剩下的就是現貨入庫
const stockFromDate = () => isDate(portalMeta().stockFrom) ? portalMeta().stockFrom : '';
const isStockModeDay = d => { const s = stockFromDate(); return !!s && d >= s; };
const productCodeOf = name => { const s = clean(name), i = s.indexOf(' '); return i > 0 ? s.slice(0, i) : s; };
function decodeB64url(s) { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return JSON.parse(decodeURIComponent(escape(atob(s)))); }
// 書籤資料整理乾淨：{ v:5, t: 書籤當天, d: { 日期: [[品號, 品名, 半成品入庫, 實際揀貨, 期初現貨, 生產轉現貨, 半成品轉現貨, 半成品增減(±), 現貨增減(±), 半成品轉試吃,
//                                        手動半成品(±), 手動現貨(±), 隔夜差異半成品(±), 隔夜差異現貨(±), 實際生產], ...] }, ng: 沒讀到前一天、算不出隔夜差異的日期, w: 讀取失敗的日期說明 }
// 隔夜差異＝總表當天的期初 − 前一天的期末（總表自己對不上的數字，例如盤點後直接改期初）
// （舊書籤：v:1 只有前 4 欄，不動現貨紀錄；v:2 沒有半成品轉現貨，不動轉現貨紀錄；v:3 沒有增減，不動增減紀錄；v:4 沒有手動與隔夜差異，不動那些紀錄；
//   v:5 沒有實際生產——2026-11-30 起總表拿掉半成品，當天生產記在「實際生產」，全現貨模式要用 v:6 才讀得到）
function cleanPortal(p) {
  if (!p || ![1, 2, 3, 4, 5, 6].includes(p.v) || !p.d || typeof p.d !== 'object') throw Error('資料格式不對，請重新拖曳最新的書籤');
  const qty = v => { v = Number(v); return v > 0 && v < 1e7 ? clampQty(v) : 0; }, sqty = v => { v = Number(v); return Number.isFinite(v) && Math.abs(v) < 1e7 ? clampQty(v) : 0; };
  const days = {};
  for (const ds of Object.keys(p.d).slice(0, 62)) {
    if (!isDate(ds) || !Array.isArray(p.d[ds])) continue;
    const rows = [], seen = new Set();
    for (const a of p.d[ds].slice(0, 3000)) {
      if (!Array.isArray(a)) continue;
      const code = clean(a[0]);
      if (!CODE_RE.test(code) || seen.has(code)) continue;
      seen.add(code);
      rows.push({ code, name: clean(a[1]).slice(0, 40), inQ: qty(a[2]), outQ: qty(a[3]), openStock: qty(a[4]), toStock: qty(a[5]), semiToStock: qty(a[6]), semiAdj: sqty(a[7]), stockAdj: sqty(a[8]), toTasting: qty(a[9]), manSemi: sqty(a[10]), manStock: sqty(a[11]), gapSemi: sqty(a[12]), gapStock: sqty(a[13]), prod: qty(a[14]) });
    }
    days[ds] = rows;
  }
  if (!Object.keys(days).length) throw Error('沒有讀到任何日期的總表');
  return { days, v: p.v, hasStock: p.v >= 2, hasConvert: p.v >= 3, hasAdjust: p.v >= 4, hasExtra: p.v >= 5, hasProd: p.v >= 6, noGap: new Set(p.v >= 5 && Array.isArray(p.ng) ? p.ng.filter(isDate) : []), warn: typeof p.w === 'string' ? p.w.slice(0, 300) : '' };
}
let portalApplying = false;
function applyPortalPending({ quiet = false } = {}) {
  if (portalApplying || loading() || !window.FEAuth || !FEAuth.user()) return;
  let raw = null; try { raw = sessionStorage.getItem(PORTAL_PENDING); } catch (e) {}
  if (!raw) return;
  try { sessionStorage.removeItem(PORTAL_PENDING); } catch (e) {}
  const okP = can('produce'), okS = can('ship');
  if (!okP && !okS) { toast('你沒有「生產與期初庫存」或「出貨」的權限，這次入口網站的資料沒有存。請找管理員開權限。', true, 8000); return; }
  portalApplying = true;
  try {
    const c = cleanPortal(decodeB64url(raw)), today = TODAY(), from = syncFromDate();
    const prefixes = portalPrefixes(), skippedCodes = new Set(), excludedCodes = new Set();
    // 擺盤等不需要的品號：總表品名有「擺盤」，或產品設定裡同品號的品名有「擺盤」
    const exclCodes = new Set(FEStore.list('products').map(p => clean(p && p.name)).filter(isExcluded).map(productCodeOf));
    for (const ds of Object.keys(c.days)) c.days[ds] = c.days[ds].filter(r => {
      if (!prefixes.includes(codePrefix(r.code))) { skippedCodes.add(r.code); return false; }
      if (exclCodes.has(r.code) || isExcluded(`${r.code} ${r.name}`)) { excludedCodes.add(r.code); return false; }
      return true;
    });
    const all = Object.keys(c.days).sort();
    const dates = all.filter(d => d <= today && (!from || d >= from));
    const before = all.filter(d => from && d < from);
    const byCode = new Map();
    for (const p of data.products) { const k = productCodeOf(p.name); if (!byCode.has(k) || byCode.get(k).virtual) byCode.set(k, p); }
    const newProducts = [];
    const productFor = (code, name) => {
      let p = byCode.get(code);
      if (!p || p.virtual) { const nm = `${code} ${name}`.trim(); p = { id: productId(nm), name: nm, unit: '個', shelfDays: data.settings.defaultShelf, lowStock: 0 }; byCode.set(code, p); newProducts.push(p); }
      return p;
    };
    const existing = new Map(data.movements.filter(r => r.id.startsWith('pt-')).map(r => [r.id, r]));
    const saves = [], removes = [], who = myName(), at = nowIso(), sum = { pN: 0, pQ: 0, sN: 0, sQ: 0, qN: 0, qQ: 0, cN: 0, cQ: 0, jN: 0, gN: 0 };
    // 期初現貨：起算日那天總表的「期初現貨」，每個品號一筆期初庫存（批號「現貨」、沒有效期）；書籤有讀到起算日才更新
    const openSaves = [], openRemoves = [], stockOpen = { n: 0, q: 0, set: false };
    if (c.hasStock && okP && from && c.days[from] && !data.opening.some(r => String(r.id).startsWith('aud-open-') && r.entryDate === from)) {
      stockOpen.set = true;
      const oldOpen = new Map(data.opening.filter(r => r.id.startsWith('pt-o-')).map(r => [r.id, r])), wantOpen = new Set();
      for (const r of c.days[from]) {
        if (!(r.openStock > 0)) continue;
        const p = productFor(r.code, r.name), id = `pt-o-${r.code}`, old = oldOpen.get(id);
        wantOpen.add(id); stockOpen.n++; stockOpen.q += r.openStock;
        const rec = old ? { ...old, product: p.name, quantity: r.openStock, entryDate: from, manufactureDate: from } : { id, type: 'opening', pool: 'stock', seq: nextSeq(), product: p.name, batch: '現貨', manufactureDate: from, expiryDate: NO_EXPIRY, entryDate: from, quantity: r.openStock, note: '入口網站：期初現貨', by: who, at };
        if (!old || old.quantity !== rec.quantity || old.product !== rec.product || old.entryDate !== from) openSaves.push(rec);
      }
      for (const id of oldOpen.keys()) if (!wantOpen.has(id)) openRemoves.push(id);
    }
    let modeB = 0;
    for (const ds of dates) {
      const want = new Set(), stockMode = isStockModeDay(ds);
      if (stockMode) modeB++;
      for (const r of c.days[ds]) {
        if (c.hasAdjust && okP) {
          // 半成品增減（±）、半成品轉試吃（減）、現貨增減（±）、總表的手動數字（±）：記成「增減」紀錄（包裝區，出貨前算）
          // 隔夜差異（±）：總表當天期初跟前一天期末對不上的數字，算在當天一開始（phase 'open'）；增加的不知道是哪一批，製作日期用前一天
          const adjOne = (suffix, signed, pool, label, phase = 'pack') => {
            if (!signed) return;
            const p = productFor(r.code, r.name), id = `pt-j${suffix}-${ds}-${r.code}`, old = existing.get(id), dir = signed > 0 ? 'add' : 'sub', q = clampQty(Math.abs(signed)), mfg = phase === 'open' ? addDays(ds, -1) : ds;
            want.add(id); sum.jN++; if (phase === 'open') sum.gN++;
            const body = { type: 'adjust', dir, date: ds, product: p.name, quantity: q, note: `入口網站：${label}`, phase, ...(pool === 'stock' ? { pool: 'stock' } : {}), ...(dir === 'add' ? { batch: '—', manufactureDate: mfg, expiryDate: pool === 'stock' ? stockExpOn(mfg, p.shelfDays, ds) : addDays(mfg, p.shelfDays) } : { fromMfg: '', fromExp: '' }) };
            const rec = old ? { ...old, ...body } : { id, seq: nextSeq(), ...body, by: who, at };
            if (!old || old.quantity !== rec.quantity || old.dir !== rec.dir || old.product !== rec.product || (old.pool || '') !== (rec.pool || '') || old.note !== rec.note || old.phase !== rec.phase || old.manufactureDate !== rec.manufactureDate || old.expiryDate !== rec.expiryDate) saves.push(rec);
          };
          adjOne('s', r.semiAdj, 'semi', r.semiAdj > 0 ? '半成品增加' : '半成品減少');
          adjOne('t', -r.toTasting, 'semi', '半成品轉試吃');
          adjOne('k', r.stockAdj, 'stock', r.stockAdj > 0 ? '現貨增加' : '現貨減少');
          if (c.hasExtra) {
            adjOne('m', r.manSemi, 'semi', r.manSemi > 0 ? '總表手動・半成品增加' : '總表手動・半成品減少');
            adjOne('n', r.manStock, 'stock', r.manStock > 0 ? '總表手動・現貨增加' : '總表手動・現貨減少');
            // 起算日當天的期初已經用 App 的期初庫存（與期初現貨），不再算隔夜差異；
            // 但期初是總公司盤點「當作期初」（前一天收班的數字）時，起算日的隔夜差異（總表收班到開帳之間的變動）還是要算
            if ((ds !== from || data.opening.some(r => String(r.id).startsWith('aud-open-') && r.entryDate === from)) && !c.noGap.has(ds)) {
              adjOne('g', r.gapSemi, 'semi', r.gapSemi > 0 ? '隔夜差異・半成品增加' : '隔夜差異・半成品減少', 'open');
              adjOne('h', r.gapStock, 'stock', r.gapStock > 0 ? '隔夜差異・現貨增加' : '隔夜差異・現貨減少', 'open');
            }
          }
        }
        if (stockMode) {
          // 全現貨模式：當天生產＝總表的「實際生產」（書籤 v6 起；2026-11-30 起總表拿掉半成品）；舊書籤＝半成品入庫＋生產轉現貨。一個有效期的現貨批次
          const q = clampQty(c.hasProd ? r.prod : r.inQ + r.toStock);
          if (okP && q > 0) {
            const p = productFor(r.code, r.name), id = `pt-p-${ds}-${r.code}`, old = existing.get(id);
            want.add(id); sum.pN++; sum.pQ += q;
            const exS = stockModeExp(ds, p.shelfDays), rec = old ? { ...old, product: p.name, quantity: q, batch: batchFor(p.name, ds), expiryDate: old.editBy ? old.expiryDate : exS, note: '入口網站：當天生產（全現貨模式）' } : { id, type: 'production', seq: nextSeq(), date: ds, product: p.name, batch: batchFor(p.name, ds), manufactureDate: ds, expiryDate: exS, quantity: q, note: '入口網站：當天生產（全現貨模式）', by: who, at };
            if (!old || old.quantity !== rec.quantity || old.product !== rec.product || old.note !== rec.note || old.batch !== rec.batch || old.expiryDate !== rec.expiryDate) saves.push(rec);
          }
          if (okS && r.outQ > 0) {
            const p = productFor(r.code, r.name), id = `pt-s-${ds}-${r.code}`, old = existing.get(id);
            want.add(id); sum.sN++; sum.sQ += r.outQ;
            const rec = old ? { ...old, product: p.name, quantity: r.outQ } : { id, type: 'shipment', seq: nextSeq(), date: ds, product: p.name, quantity: r.outQ, orderNo: '入口網站：實際揀貨', note: '', by: who, at };
            if (!old || old.quantity !== rec.quantity || old.product !== rec.product) saves.push(rec);
          }
          continue;
        }
        if (c.hasStock && okP && r.toStock > 0) {
          // 生產轉現貨：當天生產直接做成現貨，製作日＝當天，有效日期＝當天＋保存天數
          const p = productFor(r.code, r.name), id = `pt-q-${ds}-${r.code}`, old = existing.get(id), exp = addDays(ds, stockDaysOf());
          want.add(id); sum.qN++; sum.qQ += r.toStock;
          const rec = old ? { ...old, product: p.name, quantity: r.toStock, batch: batchFor(p.name, ds), expiryDate: old.editBy ? old.expiryDate : exp } : { id, type: 'production', pool: 'stock', seq: nextSeq(), date: ds, product: p.name, batch: batchFor(p.name, ds), manufactureDate: ds, expiryDate: exp, quantity: r.toStock, note: '入口網站：生產轉現貨', by: who, at };
          if (!old || old.quantity !== rec.quantity || old.product !== rec.product || old.batch !== rec.batch || old.expiryDate !== rec.expiryDate) saves.push(rec);
        }
        if (c.hasConvert && okP && r.semiToStock > 0) {
          // 半成品轉現貨：照總表的實際數量，從效期最早的半成品轉；轉多了沒出完的留在現貨，隔天繼續出
          const p = productFor(r.code, r.name), id = `pt-c-${ds}-${r.code}`, old = existing.get(id);
          want.add(id); sum.cN++; sum.cQ += r.semiToStock;
          const rec = old ? { ...old, product: p.name, quantity: r.semiToStock } : { id, type: 'convert', seq: nextSeq(), date: ds, product: p.name, quantity: r.semiToStock, note: '入口網站：半成品轉現貨', by: who, at };
          if (!old || old.quantity !== rec.quantity || old.product !== rec.product) saves.push(rec);
        }
        if (okP && r.inQ > 0) {
          const p = productFor(r.code, r.name), id = `pt-p-${ds}-${r.code}`, old = existing.get(id);
          want.add(id); sum.pN++; sum.pQ += r.inQ;
          const rec = old ? { ...old, product: p.name, quantity: r.inQ, batch: '—', note: '入口網站：半成品入庫' } : { id, type: 'production', seq: nextSeq(), date: ds, product: p.name, batch: '—', manufactureDate: ds, expiryDate: addDays(ds, p.shelfDays), quantity: r.inQ, note: '入口網站：半成品入庫', by: who, at };
          if (!old || old.quantity !== rec.quantity || old.product !== rec.product || old.note !== rec.note || old.batch !== rec.batch) saves.push(rec);
        }
        if (okS && r.outQ > 0) {
          const p = productFor(r.code, r.name), id = `pt-s-${ds}-${r.code}`, old = existing.get(id);
          want.add(id); sum.sN++; sum.sQ += r.outQ;
          const rec = old ? { ...old, product: p.name, quantity: r.outQ } : { id, type: 'shipment', seq: nextSeq(), date: ds, product: p.name, quantity: r.outQ, orderNo: '入口網站：實際揀貨', note: '', by: who, at };
          if (!old || old.quantity !== rec.quantity || old.product !== rec.product) saves.push(rec);
        }
      }
      for (const [id, r] of existing) if (r.date === ds && !want.has(id) && ((r.type === 'production' && okP && (c.hasStock || !id.startsWith('pt-q-'))) || (r.type === 'convert' && okP && (c.hasConvert || stockMode)) || (r.type === 'adjust' && okP && c.hasAdjust && (c.hasExtra || !/^pt-j[mngh]-/.test(id)) && !(/^pt-j[gh]-/.test(id) && c.noGap.has(ds))) || (r.type === 'shipment' && okS))) removes.push(id);
    }
    if (newProducts.length) FEStore.saveMany('products', newProducts.map(p => ({ id: p.id, name: p.name, unit: p.unit, shelfDays: p.shelfDays, lowStock: 0 })));
    if (openSaves.length) FEStore.saveMany('opening', openSaves.map(recordBody));
    if (openRemoves.length) FEStore.removeMany('opening', openRemoves);
    if (saves.length) FEStore.saveMany('moves', saves.map(recordBody));
    if (removes.length) FEStore.removeMany('moves', removes);
    const meta = portalMeta(), changed = saves.length + removes.length + openSaves.length + openRemoves.length;
    FEStore.save('settings', { ...meta, id: 'portal', order: portalOrderMerge(c.days, meta.order), at: Date.now(), by: who, bv: c.v, first: dates[0] || '', last: dates[dates.length - 1] || '', days: dates.length, ...sum, pQ: clampQty(sum.pQ), sQ: clampQty(sum.sQ), qQ: clampQty(sum.qQ), cQ: clampQty(sum.cQ), ...(stockOpen.set ? { stockOpenDate: from, stockOpenN: stockOpen.n, stockOpenQ: clampQty(stockOpen.q) } : {}), newProducts: newProducts.length, changed, warn: c.warn });
    const range = dates.length ? `${shortDate(dates[0])}～${shortDate(dates[dates.length - 1])}` : '沒有可匯入的日期';
    const parts = [okP ? `${modeB === dates.length && dates.length ? '當天生產' : modeB ? '半成品入庫／當天生產' : '半成品入庫'} ${sum.pN} 筆（${fmt(sum.pQ)} 個）` : '', okP && c.hasStock && sum.qN ? `生產轉現貨 ${sum.qN} 筆（${fmt(sum.qQ)} 個）` : '', okP && c.hasConvert && sum.cN ? `半成品轉現貨 ${sum.cN} 筆（${fmt(sum.cQ)} 個）` : '', okP && c.hasAdjust && sum.jN ? `半成品／現貨增減 ${sum.jN} 筆${sum.gN ? `（其中隔夜差異 ${sum.gN} 筆）` : ''}` : '', okS ? `出貨 ${sum.sN} 筆（${fmt(sum.sQ)} 個）` : ''].filter(Boolean).join('、');
    const notes = [modeB ? `${modeB === dates.length ? '全部' : `其中 ${modeB} 天`}用全現貨模式（${stockFromDate()} 起）` : '', stockOpen.set ? `期初現貨 ${stockOpen.n} 個品號（${fmt(stockOpen.q)} 個，${from}）` : '', !c.hasExtra ? '這是舊版書籤，' + (!c.hasStock ? '沒有帶入現貨' : !c.hasConvert ? '沒有帶入半成品轉現貨' : !c.hasAdjust ? '沒有帶入半成品／現貨增減' : '沒有帶入總表的手動數字與隔夜差異') + '，請到「入口網站同步」重新拖曳書籤' : '', dates.some(d => c.noGap.has(d)) ? `${dates.filter(d => c.noGap.has(d)).map(shortDate).join('、')} 沒讀到前一天的總表，隔夜差異沒有更新` : '', newProducts.length ? `新增產品 ${newProducts.length} 項` : '', skippedCodes.size ? `略過 ${prefixes.join('、')} 以外的品號 ${skippedCodes.size} 個` : '', excludedCodes.size ? `略過${EXCLUDE_WORDS.join('、')} ${excludedCodes.size} 個品號` : '', before.length ? `起算日 ${from} 以前的 ${before.length} 天沒有匯入` : '', !okP ? '你沒有生產權限，生產數字沒有存' : '', !okS ? '你沒有出貨權限，出貨數字沒有存' : '', c.warn ? '注意：' + c.warn : ''].filter(Boolean).join('；');
    // 自動同步：不跳頁，數字有變才提示
    if (!quiet) { toast(`已同步入口網站 ${range}：${parts}${changed ? '' : '（數字都沒變）'}${notes ? '。' + notes : ''}`, false, 10000); go('portal'); }
    else if (changed) toast(`入口網站已自動同步 ${range}：${parts}`, false, 7000);
    // 接著帶入門市出庫（揀貨總表：今天＋最近 3 天還沒帶入的），結果在入口網站的提示之後顯示
    if (dates.length) setTimeout(() => syncStoreOut(storeOutDates(), { quiet: true, delay: 7000 }), 50);
  } catch (e) { toast('入口網站資料讀取失敗：' + e.message, true, 8000); }
  finally { portalApplying = false; }
}
// 書籤：在入口網站讀最近 14 天的總表（只讀；多讀前一天算隔夜差異），每天每個品號 [品號, 品名, 半成品入庫, 實際揀貨, 期初現貨, 生產轉現貨, 半成品轉現貨, 半成品增減, 現貨增減, 半成品轉試吃, 手動半成品, 手動現貨, 隔夜差異半成品, 隔夜差異現貨]，放在網址 #portal= 後開啟 App
function portalBookmarklet() {
  const app = location.origin + location.pathname;
  const code = "(async()=>{" +
    "if(location.hostname.indexOf('flowings.app')<0){if(confirm('這顆書籤要在「入口網站」的頁面按，你現在在別的網站。\\n\\n要現在打開入口網站嗎？打開後請登入，再按一次這顆書籤。'))window.open('" + PORTAL_URL + "','_blank');return}" +
    "var ov=document.createElement('div');ov.textContent='正在讀取總表最近 " + PORTAL_DAYS + " 天的現貨、實際生產與實際揀貨…';ov.style.cssText='position:fixed;left:50%;top:20px;transform:translateX(-50%);z-index:2147483647;background:#153b48;color:#fff;padding:12px 18px;border-radius:10px;font:14px sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.3)';document.body.appendChild(ov);" +
    "try{var p=function(n){return String(n).padStart(2,'0')},f=function(d){return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())},N=function(v){return Number(v)||0},now=new Date(),R={},D={},bad=[],days=[],ng=[];" +
    // 多讀一天（最舊那天只用來算隔夜差異：當天期初 − 前一天期末）
    "for(var i=" + PORTAL_DAYS + ";i>=0;i--)days.push(f(new Date(now.getFullYear(),now.getMonth(),now.getDate()-i)));" +
    "await Promise.all(days.map(async function(ds){var u=location.origin+'/api/internal/logistics-console/hq-ledger?date='+ds;" +
    "try{var r=await fetch(u,{credentials:'include',headers:{Accept:'application/json'}});if(!r.ok){bad.push(ds+' HTTP '+r.status);return}" +
    "var j=await r.json(),M={};(j.rows||[]).forEach(function(x){if(x&&x.code)M[x.code]=x});R[ds]=M}catch(e1){bad.push(ds+' '+e1.message)}}));" +
    "days.forEach(function(ds,i){if(!i||!R[ds])return;var M=R[ds],P=R[days[i-1]],L=[],seen={};if(!P)ng.push(ds);" +
    "Object.keys(M).concat(P?Object.keys(P):[]).forEach(function(cd){if(seen[cd])return;seen[cd]=1;var x=M[cd]||{code:cd,name:P[cd].name},w=x.row||{},o=w.opening||{},k=w.packing||{},mn=w.manual||{},q=P&&P[cd]?((P[cd].row||{}).closing||{}):{}," +
    "a=N(w.semiIn),b=N(w.actualPick),c=N(o.stock),e=N(k.productionToStock),kk=N(k.semiToStock),sa=N(k.semiAdjust),ta=N(k.stockAdjust),tt=N(k.semiToTasting),ms=N(mn.semi),mk=N(mn.stock),gs=P?N(o.semi)-N(q.semi):0,gk=P?N(o.stock)-N(q.stock):0,ap=N(w.actualProduction);" +
    "if(a>0||b>0||c>0||e>0||kk>0||sa||ta||tt>0||ms||mk||gs||gk||ap>0)L.push([cd,String(x.name||'').slice(0,30),a,b,c,e,kk,sa,ta,tt,ms,mk,gs,gk,ap])});D[ds]=L});" +
    "if(!Object.keys(D).length)throw new Error('總表沒有讀到任何日期'+(bad.length?'（'+bad.join('；')+'）':''));" +
    "var s=btoa(unescape(encodeURIComponent(JSON.stringify({v:6,t:f(now),d:D,ng:ng,w:bad.length?'這幾天沒讀到：'+bad.join('；'):''})))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');" +
    "ov.textContent='讀取完成，正在開啟庫存效期 App…';location.href='" + app + "#portal='+s}catch(e){ov.remove();alert('讀取入口網站失敗：'+e.message+'\\n\\n請確認已經登入入口網站，並在入口網站的頁面（例如物管駕駛艙總表）按這個書籤')}})()";
  return 'javascript:' + encodeURIComponent(code);
}
const FLOW_SEMI = '<strong>半成品模式</strong>：<strong>半成品入庫</strong>登錄成有效期的半成品批次；<strong>半成品轉現貨</strong>照總表的實際數量，從效期最早的半成品轉成現貨（<strong>轉現貨那天算第一天</strong>：製作日期與批號用轉現貨日，有效日期＝轉現貨日＋保存天數；轉多了沒出完的留到隔天）；<strong>生產轉現貨</strong>是當天生產直接做成的現貨；<strong>半成品增減、半成品轉試吃、現貨增減、總表的手動數字</strong>記到「半成品／現貨增減」頁；總表當天期初跟前一天期末對不上的<strong>隔夜差異</strong>也記到那頁，算在當天一開始（換盒的情況：同一天同品號開頭的半成品減少會變成另一個品號的現貨增加，也是換盒那天算第一天）；起算日的<strong>期初現貨</strong>沒有效期資料。<strong>實際揀貨</strong>登錄成出貨：<strong>①現貨（含當天轉好的）→ ②現貨不夠再直接扣半成品（效期最早的先）→ ③當天的生產轉現貨</strong>，當天的半成品入庫是出完貨剩下的。';
const FLOW_STOCK = '<strong>全現貨模式</strong>：沒有半成品，<strong>當天生產</strong>（總表的半成品入庫＋生產轉現貨）登錄成有效期的現貨批次；<strong>實際揀貨</strong>登錄成出貨：<strong>①既有現貨（效期最早的先）→ ②不夠再從當天生產直接取</strong>，剩下的就是現貨入庫。';
// 隔夜差異：半成品／現貨各自的 ±（沒有就 —）
const gapText = g => { const f = (v, l) => v ? `${l}${v > 0 ? '＋' : '－'}${fmt(Math.abs(clampQty(v)))}` : ''; return [f(clampQty(g.gSemi), '半'), f(clampQty(g.gStock), '現')].filter(Boolean).join(' ') || '—'; };
function renderPortal() {
  renderStoreOutInfo();
  const m = portalMeta(), from = syncFromDate(), sf = stockFromDate(), nowB = isStockModeDay(TODAY());
  $('portalFlow').innerHTML = `從入口網站（物管駕駛艙「總表」）帶入每日數字。${nowB ? FLOW_STOCK : FLOW_SEMI}${sf ? (nowB ? `（${sf} 以前的日期仍用半成品模式）` : `<br>${sf} 起改用${FLOW_STOCK}`) : ''}<br>`;
  $('portalKpis').innerHTML = [
    ['上次同步', m.at ? new Date(m.at).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '還沒同步過', m.by || '', m.at ? '' : 'warn'],
    ['目前流程', nowB ? '全現貨模式' : '半成品模式', sf ? (nowB ? `${sf} 起` : `${sf} 起改全現貨`) : '尚未設定切換日期', nowB ? 'warn' : ''],
    ['期初現貨', m.stockOpenDate ? `${fmt(m.stockOpenQ)} 個` : '還沒帶入', m.stockOpenDate ? `${m.stockOpenN} 個品號（${m.stockOpenDate}）` : '同步一次就會帶入', m.stockOpenDate ? '' : 'warn'],
    ['起算日', from || '不限', m.last ? `上次同步 ${shortDate(m.first)}～${shortDate(m.last)}` : (isDate(m.syncFrom) ? '手動設定' : '期初庫存入帳日的隔天'), ''],
  ].map(([l, v, d, c]) => `<article class="kpi ${c}"><div class="kpi-label">${esc(l)}</div><div class="kpi-value" style="font-size:20px">${esc(v)}</div><div class="kpi-desc">${esc(d)}</div></article>`).join('');
  const fEl = $('portalFrom'); if (document.activeElement !== fEl) fEl.value = from || '';
  const sEl = $('portalStockFrom'); if (document.activeElement !== sEl) sEl.value = sf;
  const pEl = $('portalPrefixes'); if (document.activeElement !== pEl) pEl.value = portalPrefixes().join(', ');
  $('portalPrefixText').textContent = portalPrefixes().join('、');
  $('portalFromHint').textContent = isDate(m.syncFrom) ? '' : '目前用預設：期初庫存最晚入帳日的隔天';
  const ledger = calculateLedger(), by = new Map();
  for (const r of data.movements) {
    if (!r.id.startsWith('pt-')) continue;
    if (!by.has(r.date)) by.set(r.date, { date: r.date, pQ: 0, qQ: 0, cQ: 0, sQ: 0, fromStock: 0, fromSemi: 0, fromToday: 0, short: 0, jSemi: 0, jStock: 0, gSemi: 0, gStock: 0 });
    const g = by.get(r.date), B = isStockModeDay(r.date);
    if (r.type === 'production') { if (r.pool === 'stock') g.qQ += r.quantity; else g.pQ += r.quantity; }
    else if (r.type === 'convert') g.cQ += r.quantity;
    else if (r.type === 'adjust') { const v = r.dir === 'add' ? r.quantity : -r.quantity, k = r.phase === 'open' ? 'g' : 'j'; if (r.pool === 'stock') g[k + 'Stock'] += v; else g[k + 'Semi'] += v; }
    else {
      // 扣現貨＝現貨（期初、之前留下的、當天半成品轉好的；全現貨模式含之前的有效期批次）
      // 扣半成品＝現貨不夠、直接從半成品扣（總表沒記到的轉現貨）；扣當天生產＝當天生產轉現貨／全現貨模式的當天生產
      const s = ledger.shipments.get(r.id); g.sQ += r.quantity; g.short += s?.shortage || 0;
      for (const a of s?.allocations || []) {
        if (a.source === 'production' && a.entryDate === r.date) g.fromToday += a.quantity;
        else if (a.pool === 'stock' || B) g.fromStock += a.quantity;
        else g.fromSemi += a.quantity;
      }
    }
  }
  const rows = [...by.values()].sort((a, b) => cmp(b.date, a.date));
  $('portalCount').textContent = rows.length ? `共 ${rows.length} 天。要看明細，到「出貨扣批明細」或「每日生產紀錄」「每日出貨紀錄」按「明細」` : '入口網站帶入的生產與出貨紀錄，依日期彙總';
  const n = v => `<td class="num">${v ? fmt(clampQty(v)) : '—'}</td>`, sn = v => `<td class="num">${v ? (v > 0 ? '＋' : '－') + fmt(clampQty(Math.abs(v))) : '—'}</td>`;
  $('portalTable').innerHTML = table(['日期', '流程', '半成品入庫／當天生產#', '生產轉現貨#', '半成品轉現貨#', '半成品增減#', '現貨增減#', '隔夜差異', '實際揀貨#', '扣現貨#', '扣半成品#', '扣當天生產#', '出貨缺口#'], rows.map(g => `<tr>${tdm(g.date)}${td(isStockModeDay(g.date) ? badge('全現貨', 'due') : badge('半成品', 'other'))}${n(g.pQ)}${n(g.qQ)}${n(g.cQ)}${sn(g.jSemi)}${sn(g.jStock)}${td(gapText(g))}${n(g.sQ)}${n(g.fromStock)}${n(g.fromSemi)}${n(g.fromToday)}<td class="num">${g.short ? badge(fmt(clampQty(g.short)), 'bad') : '—'}</td></tr>`), '還沒有從入口網站同步過');
}

/* ---------- 人員與權限（管理員）---------- */
const U = { list: null, admins: [], loading: false, error: '' };
async function loadUsers() {
  if (!isAdmin() || U.loading) return;
  U.loading = true; renderUsers();
  try { const j = await FEAuth.api('users'); U.list = j.users || []; U.admins = j.admins || []; U.error = ''; }
  catch (e) { U.error = e.message; }
  U.loading = false; renderUsers();
}
function renderUsers() {
  const root = $('userList');
  if (!U.list) { root.innerHTML = U.error ? `<div class="banner bad">讀不到人員名單：${esc(U.error)}<button class="btn small" type="button" data-action="reload-users">重試</button></div>` : '<div class="empty">正在讀取人員名單…</div>'; return; }
  const when = ms => ms ? new Date(ms).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '還沒登入過';
  const admins = U.admins.map(a => `<div class="urow"><div class="urow-main"><b>${esc(a)}</b><div class="chips"><span class="chip perm">管理員：全部權限</span></div></div><span class="hint">要更換管理員，請改雲端後端 Code.gs 的 ADMIN_EMAILS_</span></div>`).join('');
  const rows = U.list.map(u => `<div class="urow"><div class="urow-main"><b>${esc(u.name || u.email)}</b><span class="hint">${esc(u.email)} · 最後登入 ${esc(when(u.lastLogin))}</span><div class="chips">${u.enabled ? '' : '<span class="chip off">已停用</span>'}${(u.pages || []).map(p => `<span class="chip perm">${esc(PERM_LABEL[p] || p)}</span>`).join('') || '<span class="chip">只能查看</span>'}</div></div><div class="segment"><button class="btn small" type="button" data-action="edit-user" data-id="${esc(u.email)}">編輯</button><button class="btn small" type="button" data-action="toggle-user" data-id="${esc(u.email)}">${u.enabled ? '停用' : '啟用'}</button><button class="btn small danger" type="button" data-action="delete-user" data-id="${esc(u.email)}">刪除</button></div></div>`).join('');
  root.innerHTML = `<div class="ulist">${admins}${rows}</div>${U.list.length ? '' : '<p class="helper">還沒有加入任何同事。按「＋ 新增人員」，輸入同事的 Gmail 並勾選權限。</p>'}${U.loading ? '<p class="helper">更新中…</p>' : ''}`;
}
async function openUserForm(u, isEdit = !!u, err = '') {
  u = u || { email: '', name: '', pages: ['produce', 'ship'], enabled: true };
  const res = await modal({ title: isEdit ? '編輯人員' : '新增人員', ok: '儲存',
    html: `<p class="modal-note">同事用這個 Gmail 登入後，就能看到全部資料；下面勾選的是他能做的事。</p><div class="field"><label for="u-email">Gmail</label><input id="u-email" type="email" value="${esc(u.email)}" ${isEdit ? 'readonly' : ''} placeholder="name@gmail.com" autocomplete="off"></div><div class="field"><label for="u-name">姓名（顯示在登錄紀錄）</label><input id="u-name" value="${esc(u.name)}" placeholder="例如：王小明" maxlength="30"></div><div class="field"><label>權限</label><div class="perm-list">${PERMS.map(p => `<label class="perm" for="u-p-${p.id}"><input type="checkbox" id="u-p-${p.id}" value="${p.id}"${(u.pages || []).includes(p.id) ? ' checked' : ''}><span><b>${p.label}</b><span>${p.desc}</span></span></label>`).join('')}</div><span class="hint">都不勾＝只能查看與下載資料</span></div><p class="modal-error"${err ? '' : ' hidden'}>${esc(err)}</p>`,
    collect: b => { const email = clean(b.querySelector('#u-email').value); if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw Error('請輸入正確的 Gmail 地址。'); return { email, name: clean(b.querySelector('#u-name').value), pages: PERMS.filter(p => b.querySelector('#u-p-' + p.id).checked).map(p => p.id) }; } });
  if (!res) return;
  try { const j = await FEAuth.api('userSave', { ...res, enabled: u.enabled !== false }); U.list = j.users || U.list; renderUsers(); toast(isEdit ? '已更新' : `已加入 ${res.email}，請他用這個 Gmail 登入`); }
  catch (e) { openUserForm({ ...u, ...res }, isEdit, e.message); }
}
async function userCall(action, payload, okMsg) { try { const j = await FEAuth.api(action, payload); U.list = j.users || U.list; renderUsers(); toast(okMsg); } catch (e) { toast(e.message, true); } }

/* ---------- 事件 ---------- */
async function handleAction(el) {
  const a = el.dataset.action, id = el.dataset.id;
  if (a === 'backup') return exportBackup();
  if (a === 'xlsx-all') return exportXlsx();
  if (a === 'sync') return FEStore.syncNow();
  if (a.startsWith('csv-')) return exportCsv(a.slice(4));
  if (a === 'cancel-opening') return resetOpening();
  if (a === 'reload-users') return loadUsers();
  if (a === 'edit-user') { const u = (U.list || []).find(x => x.email === id); return u && openUserForm(u, true); }
  if (a === 'toggle-user') { const u = (U.list || []).find(x => x.email === id); return u && userCall('userSave', { email: u.email, name: u.name, pages: u.pages, enabled: !u.enabled }, u.enabled ? '已停用，這個人會馬上被登出' : '已啟用'); }
  if (a === 'delete-user') { const u = (U.list || []).find(x => x.email === id); if (!u || !await modal({ title: '刪除這位人員？', html: `<p>${esc(u.name || u.email)}（${esc(u.email)}）會馬上被登出，之後不能再登入。他登錄過的資料會保留。</p>`, ok: '刪除', danger: true })) return; return userCall('userDelete', { email: u.email }, '已刪除'); }
  if (a === 'alloc-day') { if (isDate(el.dataset.date)) { allocDate = el.dataset.date; scheduleRender(); } return; }
  if (a === 'edit-bcode') return editBatchCode(id);
  if (a === 'adjust-detail') return openAdjustDetail(id);
  if (a === 'adjust-delete') return deleteAdjust(id);
  if (a === 'shop-rule') return editShopRule();
  if (a === 'shop-nextday') { const sid = el.dataset.shop; if (SHOPS.some(x => x.id === sid)) { shopNextDay[sid] = !shopNextDay[sid]; scheduleRender(); } return; }
  if (a === 'shop-detail') return openShopDetail(el.dataset.shop, id);
  if (a === 'shop-import') return openShopImport(el.dataset.shop);
  if (a === 'audit-new') return auditNew();
  if (a === 'audit-open') { auditSel = id; return scheduleRender(); }
  if (a === 'audit-add') return auditAddLine();
  if (a === 'audit-apply') return auditApply();
  if (a === 'audit-unapply') return auditUnapply();
  if (a === 'audit-done') return auditStatus('done');
  if (a === 'audit-reopen') return auditStatus('open');
  if (a === 'audit-delete') return auditDelete();
  if (a === 'audit-csv') return auditCsv();
  if (a === 'audit-xlsx') return auditXlsxDownload(false);
  if (a === 'audit-xlsx-blank') return auditXlsxDownload(true);
  if (a === 'audit-import') return auditXlsxImport();
  if (a === 'audit-api') return auditApiImport();
  if (a === 'posfix') return openPosFix();
  if (a === 'posfix-undo') return undoPosFix();
  if (a === 'portal-api-sync') return portalApiSync();
  if (a === 'pick-sync') { portalAutoErrShown = false; toast('正在從入口網站重新同步…'); return portalApiSync({ quiet: true }).then(ok => { if (ok) toast('已重新同步今天的出庫、宅配需求'); scheduleRender(); }); }
  if (a === 'pick-print') return pickPrint();
  if (a === 'rcv-pick') return rcvPick(el.dataset.shop, id, el.dataset.batch);
  if (a === 'rcv-confirm') return rcvConfirm(el.dataset.shop, id, el);
  if (a === 'ocr-slip') { const f = $('ocrFile-' + el.dataset.shop); if (f) { f.value = ''; f.click(); } return; }
  if (a === 'rcv-clear') return rcvClear(el.dataset.shop, id);
  if (a === 'shop-delete') return deleteShopRec(el.dataset.shop, id);
  if (a === 'shop-batch') return editShopBatch(el.dataset.shop, id);
  if (a === 'store-out') return syncStoreOut(storeOutDates());
  if (a === 'tx-import' || a === 'sys-import') return openSysImport(el.dataset.shop || '');
  if (a === 'tx-rematch') return txRematchNow();
  if (a === 'audit-opening') return auditOpening();
  if (a === 'audit-open-undo') return auditOpeningUndo();
  if (a === 'pend-confirm') { const sid = el.dataset.shop, r = data.shops.find(x => x.id === el.dataset.id && x.shop === sid); if (!r || !can(shopPerm(sid))) return; const sel = el.closest('tr') && el.closest('tr').querySelector('[data-pendsel]'), pn = sel && sel.value; if (!pn || !getProduct(pn)) return; act(() => { const { pend: _p, ...rest } = r; FEStore.save('shop', { ...rest, product: pn, expiryDate: shopExpiryFor(pn, r.date), note: '入庫單多收（門市確認品項）', ...stampEdit() }); toast(`已確認品項：${pn}`); }); return; }
  if (a.startsWith('shop-aud-')) { const sid = el.dataset.shop, k = a.slice(9);
    if (k === 'new') return shopAudNew(sid); if (k === 'open') { shopAudSel[sid] = el.dataset.id; return scheduleRender(); } if (k === 'add') return shopAudAddLine(sid); if (k === 'api') return shopAudApiImport(sid); if (k === 'pos') return shopAudPosImport(sid); if (k === 'apply') return shopAudApply(sid); if (k === 'reset') return shopAudReset(sid); if (k === 'unapply') return shopAudUnapply(sid);
    if (k === 'done') return shopAudStatus(sid, 'done'); if (k === 'reopen') return shopAudStatus(sid, 'open'); if (k === 'delete') return shopAudDelete(sid); if (k === 'csv') return shopAudCsv(sid); return; }
  if (a === 'chk-go') { const v = el.dataset.view, d = el.dataset.date; if (v === 'allocations') { if (isDate(d)) allocDate = d; return go('allocations'); } if (v.startsWith('shop-')) { const sid = v.slice(5); if (isDate(d)) { rcvDate[sid] = d; } return go(v); } return go(v); }
  if (a.startsWith('detail-')) return openDetail(a.slice(7), id);
  if (a === 'edit-opening') { closeModal(); return can('produce') && populateEdit('opening', id); }
  if (a === 'edit-product') return editProduct(id);
  if (a.startsWith('delete-') && a !== 'delete-user') {
    closeModal();
    const typ = a.slice(7); if (!can(permFor(typ))) return;
    const rec = typ === 'opening' ? data.opening.find(x => x.id === id) : data.movements.find(x => x.id === id); if (!rec) return;
    if (!await modal({ title: '刪除這筆資料？', html: `<p>${esc(describeRec(rec))}</p><p class="modal-note">刪除後，所有庫存與歷史 FEFO 扣批會重新計算。</p>`, ok: '刪除', danger: true })) return;
    return act(() => { FEStore.remove(kindOfRec(rec), rec.id); if (editOpening === id) resetOpening(); toast('已刪除，庫存及出貨分配已重算'); });
  }
  if (a === 'demo') return seedDemo();
  if (a === 'import') return isAdmin() && $('importFile').click();
  if (a === 'reset') return resetAll();
}
function bind() {
  document.addEventListener('input', e => { const el = e.target.closest && e.target.closest('[data-rq]'); if (el) rcvInput(el); });
  document.addEventListener('change', e => { const el = e.target.closest && e.target.closest('[data-aud]'); if (el) auditSave(el); const sl = e.target.closest && e.target.closest('[data-saud]'); if (sl) shopAudSave(sl); });
  document.addEventListener('focusout', e => { if (e.target.matches && e.target.matches('[data-saud]') && shopAudDirty) { shopAudDirty = false; setTimeout(scheduleRender, 50); } });
  document.addEventListener('focusout', e => { if (e.target.matches && e.target.matches('[data-aud]') && auditDirty) setTimeout(scheduleRender, 50); });
  document.addEventListener('click', e => {
    const el = e.target.closest('[data-action]'); if (el) { e.preventDefault(); handleAction(el); return; }
    const v = e.target.closest('[data-view]'); if (v && v.tagName !== 'A') go(v.dataset.view);
  });
  window.addEventListener('hashchange', () => showView(location.hash.slice(1)));
  $('sync').addEventListener('click', () => FEStore.syncNow());
  $('logoutBtn').addEventListener('click', () => FEAuth.logout());
  $('logoutBtn2').addEventListener('click', () => FEAuth.logout());
  $('addUserBtn').addEventListener('click', () => openUserForm());
  for (const id of ['openingFilter', 'productionFilter', 'shipmentFilter', 'batchFilter', 'allocationFilter', 'productFilter', 'settingFilter', 'batchLive', 'productLive']) $(id).addEventListener('input', scheduleRender);
  $('batchSeg').addEventListener('click', e => { const b = e.target.closest('[data-bmode]'); if (!b) return; batchMode = b.dataset.bmode; scheduleRender(); });
  $('openingForm').addEventListener('submit', saveOpening);
  $('adjustForm').addEventListener('submit', saveAdjust);
  for (const id of ['adDir', 'adPool', 'adDate', 'adProduct', 'adMfg']) $(id).addEventListener('change', () => adjFormSync(id !== 'adDate'));
  for (const id of ['adQty', 'adFrom']) $(id).addEventListener('input', () => adjFormSync(false));
  $('adFrom').addEventListener('change', () => adjFormSync(false));
  $('adjustFilter').addEventListener('input', scheduleRender);
  $('auditFilter').addEventListener('input', scheduleRender);
  $('auditSeg').addEventListener('click', e => { const b = e.target.closest('[data-amode]'); if (!b) return; auditMode = b.dataset.amode; scheduleRender(); });
  for (const id of ['brProduct', 'brDate', 'brListDate', 'brFilter']) $(id).addEventListener('input', scheduleRender);
  $('allocationDate').addEventListener('change', e => { if (isDate(e.target.value)) { allocDate = e.target.value; scheduleRender(); } });
  renderBatchRefs();
  for (const { id } of SHOPS) {
    $('shopForm-' + id).addEventListener('submit', e => saveShop(e, id));
    $('shType-' + id).addEventListener('change', () => shopFormSync(id));
    for (const f of ['shDate-', 'shProduct-']) $(f + id).addEventListener('change', () => shopFormSync(id));
    for (const f of ['shQty-', 'shBatch-']) $(f + id).addEventListener('input', () => shopFormSync(id));
    for (const f of ['shopFilter-', 'shopRecFilter-']) $(f + id).addEventListener('input', scheduleRender);
    $('shopSeg-' + id).addEventListener('click', e => { const b = e.target.closest('[data-smode]'); if (!b) return; shopMode[id] = b.dataset.smode; scheduleRender(); });
    $('stabs-' + id).addEventListener('click', e => { const b = e.target.closest('[data-stab]'); if (b) setShopTab(id, b.dataset.stab); });
    $('ocrFile-' + id).addEventListener('change', e => { const f = e.target.files && e.target.files[0]; if (f) ocrSlip(id, f); });
    $('rcvDate-' + id).addEventListener('change', e => { if (isDate(e.target.value)) { rcvDate[id] = e.target.value; scheduleRender(); } });
    $('saudSeg-' + id).addEventListener('click', e => { const b = e.target.closest('[data-samode]'); if (!b) return; shopAudMode[id] = b.dataset.samode; scheduleRender(); });
    $('saudFilter-' + id).addEventListener('input', scheduleRender);
  }
  $('settingsForm').addEventListener('submit', e => { e.preventDefault(); if (!can('setting')) return; const mw = Number($('semiWarn').value), sh = Number($('defaultShelf').value), k = Number($('stockDays').value), kw = Number($('stockWarn').value); if (!Number.isInteger(mw) || mw < 1 || mw > 365 || !Number.isInteger(sh) || sh < 0 || sh > 36500) { toast('請填寫有效的半成品警示天數（1～365）與保存天數（整數）', true); return; } if (!Number.isInteger(k) || k < 1 || k > 365 || !Number.isInteger(kw) || kw < 0 || kw > 60) { toast('現貨可放天數要是 1～365、現貨提醒天數要是 0～60 的整數', true); return; } act(() => { FEStore.save('settings', { id: 'main', warnDays: data.settings.warnDays, defaultShelf: sh, stockDays: k, stockWarn: kw, semiWarn: mw }); toast(`系統設定已儲存：現貨可放 ${k} 天、剩 ${kw} 天內提醒；半成品剩 ${mw} 天內警示`); }); });
  for (const id of ['oMfg', 'oShelf']) $(id).addEventListener('change', () => autoExpiry('o')); $('oProduct').addEventListener('change', () => productDefaults('o'));
  const bm = $('portalBm'); bm.setAttribute('href', portalBookmarklet());
  bm.addEventListener('click', e => { e.preventDefault(); toast('請把這顆按鈕「拖曳」到瀏覽器的書籤列，再到入口網站的頁面按書籤。'); });
  $('portalFromForm').addEventListener('submit', e => {
    e.preventDefault(); if (!can('setting')) return;
    const v = $('portalFrom').value, sf = $('portalStockFrom').value, px = parsePrefixes($('portalPrefixes').value);
    if ((v && !isDate(v)) || (sf && !isDate(sf))) { toast('請選擇有效的日期', true); return; }
    if (!px.length) { toast('請至少填一個品號開頭，例如 CK', true); return; }
    act(() => { FEStore.save('settings', { ...portalMeta(), id: 'portal', syncFrom: v || '', stockFrom: sf || '', prefixes: px }); toast(`同步設定已儲存：起算日 ${v || '預設（' + (defaultSyncFrom() || '不限') + '）'}，${sf ? `${sf} 起用全現貨模式` : '繼續用半成品模式'}，品號開頭 ${px.join('、')}。已經同步過的日期，下次同步會照新設定重算`); });
  });
  $('importFile').addEventListener('change', async e => {
    const file = e.target.files && e.target.files[0]; e.target.value = ''; if (!file || !isAdmin()) return;
    let incoming; try { incoming = validateImport(JSON.parse(await file.text())); } catch (err) { toast(`匯入失敗：${err.message}`, true, 6000); return; }
    const ok = await modal({ title: '匯入 JSON 備份？', ok: '匯入並取代', danger: true, html: `<p>將以「${esc(file.name)}」取代雲端上所有人共用的資料。</p><ul class="modal-list"><li>產品 ${incoming.products.length} 項</li><li>期初庫存 ${incoming.opening.length} 筆</li><li>生產與出貨 ${incoming.movements.length} 筆</li></ul><p class="modal-note">建議先下載目前資料的備份。</p>` });
    if (!ok) return;
    act(() => { replaceAll(incoming); resetForms(); go('dashboard'); toast('匯入完成，正在上傳雲端；右上角變成「已同步」就完成了', false, 7000); });
  });
}

/* ---------- 啟動 ---------- */
let lastLoaded = false;
FEStore.on((type, payload) => {
  if (type === 'change') { rebuild(); scheduleRender(); }
  else if (type === 'status') { renderSync(); renderBanner(); const l = !!FEStore.status().loaded; if (l !== lastLoaded) { lastLoaded = l; scheduleRender(); } if (l) setTimeout(applyPortalPending, 0); }
  else if (type === 'conflict') toast('有同事同時修改了同一筆資料，已自動合併；同一個欄位以你的修改為準。');
});
FEAuth.on(() => { applyPerms(); scheduleRender(); });
/* ---------- 寬表格：左右捲動條固定在畫面下緣 ----------
   表格比畫面寬時，在表格後面放一條同步的左右捲動條（position: sticky; bottom: 0），
   捲到表格中間也看得到、拖得到，不用先捲到表格最下面。只在有滑鼠的電腦上顯示；手機直接用手指左右滑表格。 */
const HBAR_MQ = window.matchMedia ? window.matchMedia('(pointer: fine)') : null;
let hbarRaf = 0;
function hbarSync(sc) {
  let bar = sc.nextElementSibling;
  if (!bar || !bar.classList.contains('hbar')) {
    bar = document.createElement('div'); bar.className = 'hbar'; bar.hidden = true; bar.setAttribute('aria-hidden', 'true'); bar.appendChild(document.createElement('div')); sc.after(bar);
    bar.addEventListener('scroll', () => { if (sc.scrollLeft !== bar.scrollLeft) sc.scrollLeft = bar.scrollLeft; }, { passive: true });
    sc.addEventListener('scroll', () => { if (bar.scrollLeft !== sc.scrollLeft) bar.scrollLeft = sc.scrollLeft; }, { passive: true });
  }
  const on = (!HBAR_MQ || HBAR_MQ.matches) && sc.scrollWidth > sc.clientWidth + 1;
  if (bar.hidden === on) bar.hidden = !on;
  sc.classList.toggle('has-hbar', on);
  if (on) { const w = sc.scrollWidth + 'px'; if (bar.firstChild.style.width !== w) bar.firstChild.style.width = w; if (bar.scrollLeft !== sc.scrollLeft) bar.scrollLeft = sc.scrollLeft; }
}
const hbarRO = 'ResizeObserver' in window ? new ResizeObserver(() => hbarQueue()) : null;
function hbarQueue() {
  if (hbarRaf) return;
  hbarRaf = setTimeout(() => { hbarRaf = 0; document.querySelectorAll('.table-scroll').forEach(sc => { if (!sc.hbarOn) { sc.hbarOn = true; if (hbarRO) hbarRO.observe(sc); } hbarSync(sc); }); }, 40);
}
function hbarInit() {
  // 表格內容換掉（重新整理、搜尋、切換頁面、打開明細）都重算一次
  new MutationObserver(hbarQueue).observe(document.body, { childList: true, subtree: true });
  window.addEventListener('resize', hbarQueue);
  if (HBAR_MQ && HBAR_MQ.addEventListener) HBAR_MQ.addEventListener('change', hbarQueue);
  hbarQueue();
}

buildShops(); bind(); resetForms(); hbarInit(); showView(location.hash.slice(1) || 'dashboard'); renderSync();
FEAuth.ready.then(() => { applyPerms(); rebuild(); resetForms(); render(); applyPortalPending(); setTimeout(portalAutoSync, 4000); });
// 入口網站 API 自動同步：每分鐘檢查，距離上次同步超過 30 分鐘才讀（見 portalAutoSync）
setInterval(portalAutoSync, 60000);
// 自動更新（2026-12-02 起）：新版的 service worker 接手時自動重新整理一次；開著的分頁每 15 分鐘、切回這個分頁時檢查有沒有新版。
// 開著視窗、游標在輸入框、資料還沒上傳完、正在同步時先等，3 秒後再看（不打斷使用者）。第一次安裝（原本沒有 service worker）不用重新整理。
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  // hadSW：這頁已經有 service worker 接手。第一次安裝（載入時沒有）那次接手不用重新整理，但之後的更新要（2026-12-04 修正：原本整頁都不更新）
  let hadSW = !!navigator.serviceWorker.controller, swReloading = false;
  const swBusy = () => { const a = document.activeElement, st = FEStore.status().state; return !$('modal').hidden || (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) || st === 'pending' || st === 'syncing' || portalApplying || storeOutBusy; };
  const swReload = () => { if (swReloading) return; if (swBusy()) { setTimeout(swReload, 3000); return; } swReloading = true; try { sessionStorage.setItem('fe_updated', '1'); } catch (e) {} location.reload(); };
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadSW) swReload(); else hadSW = true; });
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('service-worker.js', { updateViaCache: 'none' }).then(reg => {
      const check = () => reg.update().catch(() => {});
      setInterval(check, 15 * 60000);
      document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
    }).catch(() => {});
  });
}
// 自動更新後提示一下
try { if (sessionStorage.getItem('fe_updated')) { sessionStorage.removeItem('fe_updated'); setTimeout(() => toast('App 已自動更新到新版'), 1500); } } catch (e) {}
// 跨日（App 開著過午夜）時，「今天」與效期判斷跟著更新
let lastDay = TODAY();
setInterval(() => { const d = TODAY(); if (d !== lastDay) { lastDay = d; resetForms(); scheduleRender(); } }, 60000);
