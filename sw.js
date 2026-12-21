/* Offline support for the game.
   - The page itself and small files: network first, so updates arrive
     whenever there is internet; the saved copy is used when offline.
   - Everything the page asks to save ("save-all" message) goes into one
     cache. A file already saved is downloaded again only when the server
     says it changed (ETag / Last-Modified, checked with a HEAD request).
   - Audio and video ask for byte ranges; when offline they are cut from
     the saved file and answered with 206. */
var CACHE = 'mishak-offline-v1';

self.addEventListener('install', function(){ self.skipWaiting(); });
self.addEventListener('activate', function(e){
  e.waitUntil(caches.keys().then(function(keys){
    return Promise.all(keys.filter(function(k){ return k !== CACHE; }).map(function(k){ return caches.delete(k); }));
  }).then(function(){ return self.clients.claim(); }));
});

function stamp(res){
  return res ? (res.headers.get('etag') || '') + '|' + (res.headers.get('last-modified') || '') : '';
}

function rangeFrom(cached, rangeHeader){
  return cached.blob().then(function(blob){
    var m = /bytes=(\d*)-(\d*)/.exec(rangeHeader || '');
    var size = blob.size;
    var start = m && m[1] ? parseInt(m[1], 10) : 0;
    var end = m && m[2] ? parseInt(m[2], 10) : size - 1;
    if(m && !m[1] && m[2]){ start = Math.max(0, size - parseInt(m[2], 10)); end = size - 1; }
    end = Math.min(end, size - 1);
    if(start >= size) return new Response(null, {status:416, headers:{'Content-Range':'bytes */' + size}});
    return new Response(blob.slice(start, end + 1), {
      status:206, statusText:'Partial Content',
      headers:{
        'Content-Type': cached.headers.get('Content-Type') || blob.type || 'application/octet-stream',
        'Content-Range':'bytes ' + start + '-' + end + '/' + size,
        'Content-Length': String(end - start + 1),
        'Accept-Ranges':'bytes'
      }
    });
  });
}

self.addEventListener('fetch', function(e){
  var req = e.request;
  if(req.method !== 'GET') return;
  var url = new URL(req.url);
  if(url.origin !== self.location.origin) return;
  var key = url.origin + url.pathname;
  var range = req.headers.get('range');
  if(range){
    /* media: the saved copy first (instant, works offline), else network */
    e.respondWith(caches.open(CACHE).then(function(c){ return c.match(key); }).then(function(cached){
      return cached ? rangeFrom(cached, range) : fetch(req);
    }));
    return;
  }
  e.respondWith(fetch(req).then(function(res){
    if(res.ok && res.status === 200 && (req.mode === 'navigate' || /\.(html|webmanifest|css|woff2)$/.test(url.pathname) || url.pathname.endsWith('/'))){
      var copy = res.clone();
      caches.open(CACHE).then(function(c){ c.put(req.mode === 'navigate' ? self.registration.scope : key, copy); });
    }
    return res;
  }).catch(function(){
    return caches.open(CACHE).then(function(c){
      return c.match(req.mode === 'navigate' ? self.registration.scope : key, {ignoreSearch:true}).then(function(hit){
        return hit || c.match(key, {ignoreSearch:true});
      });
    }).then(function(hit){ return hit || Response.error(); });
  }));
});

/* save every file the game needs, reporting progress to the page */
var saving = null;
self.addEventListener('message', function(e){
  var d = e.data || {};
  if(d.type !== 'save-all') return;
  var src = e.source;
  if(!saving) saving = saveAll(d.urls || [], function(msg){ notify(msg); }).then(function(r){ saving = null; return r; }, function(err){ saving = null; throw err; });
  function notify(msg){
    self.clients.matchAll({includeUncontrolled:true}).then(function(list){ list.forEach(function(cl){ cl.postMessage(msg); }); });
  }
  e.waitUntil(saving.catch(function(){}));
});

function saveAll(urls, notify){
  return caches.open(CACHE).then(function(cache){
    var done = 0, failed = 0, total = urls.length, i = 0;
    function one(u){
      var abs = new URL(u, self.registration.scope);
      var key = abs.origin + abs.pathname;
      return cache.match(key).then(function(cached){
        if(!cached) return fetch(abs.href, {cache:'no-cache'}).then(function(res){ if(!res.ok) throw 0; return cache.put(key, res); });
        return fetch(abs.href, {method:'HEAD', cache:'no-cache'}).then(function(head){
          if(head.ok && stamp(head) !== stamp(cached) && stamp(head) !== '|'){
            return fetch(abs.href, {cache:'no-cache'}).then(function(res){ if(!res.ok) throw 0; return cache.put(key, res); });
          }
        }, function(){ /* offline: keep the saved copy */ });
      }).then(function(){ done++; }, function(){ failed++; })
        .then(function(){ notify({type:'save-progress', done:done, failed:failed, total:total}); });
    }
    function worker(){
      if(i >= urls.length) return Promise.resolve();
      return one(urls[i++]).then(worker);
    }
    return Promise.all([worker(), worker(), worker()]).then(function(){
      notify({type:'save-done', done:done, failed:failed, total:total});
      return {done:done, failed:failed};
    });
  });
}
