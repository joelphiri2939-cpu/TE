// TeachMate 3.0 - Service Worker
// Strategy: cache-first for the app shell, network-only for Firebase/Firestore
// so live data is never served stale. Bump CACHE_VERSION on every deploy so
// old caches get cleaned up and users get the new build.

const CACHE_VERSION = 'teachmate-v18';
const CACHE_NAME = `${CACHE_VERSION}-shell`;

// Add every file that makes up the app shell. Keep this list in sync with
// your actual file names on Render.
const APP_SHELL = [
  './',
  './manifest.json',
  './ui/theme.css',
  './ui/home.js',
  './ui/features.css',
  './ui/modals.css',
  './ui/screens.css',
  './ui/features.js',
  './ui/vendor/react.production.min.js',
  './ui/vendor/react-dom.production.min.js',
  './ui/vendor/htm.js',
  './homework/homework.js',
  './homework/homework.css',
  './homework/diagram_editor.js',
  './homework/diagram_server.js',
  './homework/authoring.js',
  './homework/data.js',
  './homework/authoring.css',
  './homework/math/tm-math.js',
  './homework/Paper/paper-viewer.js',
  './homework/Paper/paper-viewer.css',
  './homework/Paper/Vendor/pdf.min.js',
  './homework/Paper/Vendor/pdf.worker.min.js',
  './homework/math/tm-math.css',
  './homework/math/Vendor/katex.min.js',
  './homework/math/Vendor/katex.min.css',
  './homework/math/Vendor/fonts/KaTeX_AMS-Regular.woff2',
  './homework/math/Vendor/fonts/KaTeX_Caligraphic-Bold.woff2',
  './homework/math/Vendor/fonts/KaTeX_Caligraphic-Regular.woff2',
  './homework/math/Vendor/fonts/KaTeX_Fraktur-Bold.woff2',
  './homework/math/Vendor/fonts/KaTeX_Fraktur-Regular.woff2',
  './homework/math/Vendor/fonts/KaTeX_Main-Bold.woff2',
  './homework/math/Vendor/fonts/KaTeX_Main-BoldItalic.woff2',
  './homework/math/Vendor/fonts/KaTeX_Main-Italic.woff2',
  './homework/math/Vendor/fonts/KaTeX_Main-Regular.woff2',
  './homework/math/Vendor/fonts/KaTeX_Math-BoldItalic.woff2',
  './homework/math/Vendor/fonts/KaTeX_Math-Italic.woff2',
  './homework/math/Vendor/fonts/KaTeX_SansSerif-Bold.woff2',
  './homework/math/Vendor/fonts/KaTeX_SansSerif-Italic.woff2',
  './homework/math/Vendor/fonts/KaTeX_SansSerif-Regular.woff2',
  './homework/math/Vendor/fonts/KaTeX_Script-Regular.woff2',
  './homework/math/Vendor/fonts/KaTeX_Size1-Regular.woff2',
  './homework/math/Vendor/fonts/KaTeX_Size2-Regular.woff2',
  './homework/math/Vendor/fonts/KaTeX_Size3-Regular.woff2',
  './homework/math/Vendor/fonts/KaTeX_Size4-Regular.woff2',
  './homework/math/Vendor/fonts/KaTeX_Typewriter-Regular.woff2',
  // Rename your main HTML file to index.html on deploy, or update this
  // path to match your actual entry file name.
  // './TeachMate3_0-PREMIUM-5.html',
  './icons/icon-512.png',
  './auth-bg.jpg',
  './auth-bg-blur.jpg'
];

// Domains that must ALWAYS go to the network - never cached, never
// intercepted. This is what keeps Firestore/Firebase data live and
// prevents the multi-teacher stale-state bugs you've been chasing.
const NETWORK_ONLY_HOSTS = [
  'firestore.googleapis.com',
  'firebaseio.com',
  'firebaseinstallations.googleapis.com',
  'identitytoolkit.googleapis.com',
  'securetoken.googleapis.com',
  'googleapis.com',
  'gstatic.com',
  'onrender.com'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .catch((err) => console.error('[SW] App shell cache failed:', err))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key.startsWith('teachmate-') && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const { request } = event;

  // Only handle GET requests - POST/PUT/etc (writes) always go straight
  // to the network untouched.
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Never intercept Firebase/Firestore/backend calls - these must always
  // be live, never cached.
  if (NETWORK_ONLY_HOSTS.some((host) => url.hostname.includes(host))) {
    return; // let the browser handle it normally
  }

  // Pages and our own UI code: NETWORK-FIRST so a new deploy shows up on the
  // very next open. Falls back to the saved copy when offline.
  const isOwn = url.origin === self.location.origin;
  const isPage = request.mode === 'navigate' || request.destination === 'document';
  const isUi = isOwn && (url.pathname.includes('/ui/') || /\.(html|js|css)$/.test(url.pathname));
  if (isPage || isUi) {
    event.respondWith(
      fetch(request, { cache: 'no-cache' })
        .then((response) => {
          if (response && response.status === 200 && response.type === 'basic') {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() => caches.match(request).then((c) => c || caches.match('./')))
    );
    return;
  }

  // Cache-first for the app shell and static assets, with a network
  // fallback that refreshes the cache when online.
  event.respondWith(
    caches.match(request).then((cached) => {
      const networkFetch = fetch(request)
        .then((response) => {
          if (response && response.status === 200 && response.type === 'basic') {
            const responseClone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, responseClone));
          }
          return response;
        })
        .catch(() => cached); // offline: fall back to cache if network fails

      // Serve cached immediately if we have it, refresh in background;
      // otherwise wait on the network.
      return cached || networkFetch;
    })
  );
});