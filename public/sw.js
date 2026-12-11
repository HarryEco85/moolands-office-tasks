self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {} } catch (_) { d = { title: 'Office tasks', body: e.data ? e.data.text() : '' } }
  e.waitUntil(self.registration.showNotification(d.title || 'Office tasks', {
    body: d.body || '', icon: '/icon-192.png', badge: '/icon-192.png', tag: d.tag, renotify: true, data: { side: String(d.title || '').startsWith('GW/CCTV') ? 'gw' : 'reactive' }
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const sd = (e.notification.data || {}).side || 'reactive';
    for (const c of all) { if ('focus' in c) { c.postMessage({ side: sd }); return c.focus() } }
    return self.clients.openWindow(sd === 'gw' ? '/?side=gw' : '/');
  })());
});
