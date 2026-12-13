const CACHE_NAME = 'streampulse-shell-v2.3.0';
const SHELL_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './manifest.webmanifest',
  './security.js',
  './state.js',
  './app.js',
  './audio-engine.js',
  './video-engine.js',
  './radar.js',
  './hype.js',
  './alerts.js',
  './room.js',
  './ui.js',
  './connectors/twitch.js',
  './connectors/kick.js',
  './connectors/youtube.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;

  const url = new URL(event.request.url);
  // Solo cachear recursos propios del mismo origen; nunca Worker ni terceros
  if (url.origin !== self.location.origin) return;
  if (url.pathname.endsWith('.m3u8') || url.pathname.endsWith('.ts')) return;

  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res && res.ok && res.type === 'basic') {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return res;
      })
      .catch(() => caches.match(event.request))
  );
});
