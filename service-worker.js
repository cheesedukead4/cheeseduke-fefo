/* 離線快取：網站檔案先走網路，4 秒沒回應或失敗才用快取。雲端資料請求不經過快取。
   修改網站檔案後，把 CACHE 的版本號加 1；新增檔案時也要加進 ASSETS。
   自動更新（2026-12-02 起）：網站檔案向網路要的時候網址後面加「?sw=版本號」，剛部署時 GitHub Pages 才不會給舊檔；
   App 每 15 分鐘檢查有沒有新版，新版接手後自動重新整理（見 app.js 最後的「自動更新」）。 */
var CACHE = 'fe-app-v108';
var NET_TIMEOUT_MS = 4000;
var ASSETS = [
  './', './index.html', './config.js', './manifest.webmanifest',
  './css/app.css',
  './js/auth.js', './js/cloud-store.js', './js/app.js',
  './icons/icon.svg', './icons/icon-192.png', './icons/icon-512.png', './icons/icon-maskable-512.png'
];

// 網站檔案的網路網址加上版本號（同一版都用同一個網址，換版就是新網址，不會拿到舊的）
function busted(u) { var x = new URL(u, self.location.href); x.searchParams.set('sw', CACHE); return x.href; }
var ASSET_PATHS = ASSETS.map(function (u) { return new URL(u, self.location.href).pathname; });

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) {
    return Promise.all(ASSETS.map(function (u) {
      return fetch(new Request(busted(u), { cache: 'reload' })).then(function (res) { if (!res.ok) throw new Error(u + ' ' + res.status); return c.put(u, res); });
    }));
  }).then(function () { return self.skipWaiting(); }));
});

self.addEventListener('activate', function (e) {
  // 只清掉本 App 自己的舊快取（fe-app-…），不動同網域其他網站（採購看板 pb-app-、檔期包材 cms-app-）的快取
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k.indexOf('fe-app-') === 0 && k !== CACHE; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

function cachedFor(req, nav) {
  return caches.open(CACHE).then(function (c) {
    return c.match(req, { ignoreSearch: true }).then(function (hit) {
      if (nav && (!hit || hit.redirected)) return c.match('./');
      return hit;
    });
  });
}

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  var nav = req.mode === 'navigate';
  if (url.search && !nav) return;
  // 網站檔案（ASSETS）向網路要的時候加版本號；頁面本身（navigate）和其他檔案照原本的網址
  var isAsset = !nav && ASSET_PATHS.indexOf(url.pathname) >= 0;
  e.respondWith(cachedFor(req, nav).then(function (hit) {
    var net = fetch(isAsset ? new Request(busted(req.url), { cache: 'no-cache' }) : req, isAsset ? undefined : { cache: 'no-cache' }).then(function (res) {
      if (res && res.ok && !res.redirected && !url.search) {
        var copy = res.clone();
        caches.open(CACHE).then(function (c) { c.put(req, copy); });
      }
      return res;
    });
    if (!hit) return net;
    var slow = new Promise(function (resolve) { setTimeout(function () { resolve(hit); }, NET_TIMEOUT_MS); });
    return Promise.race([net.catch(function () { return hit; }), slow]);
  }));
});
