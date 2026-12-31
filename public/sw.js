// Service worker: guarda a página e os arquivos estáticos para abrir rápido e com sinal fraco.
// Dados e IA sempre vão para a rede.
const CACHE = 'peleja-v106';
const BASE = ['/', '/index.html', '/plataforma.js', '/manifest.webmanifest', '/icons/app-192.png', '/icons/app-512.png', '/icons/badge-96.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(BASE)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.pathname.startsWith('/api/') || url.hostname.endsWith('supabase.co')) return;
  // Rede primeiro, cópia guardada como reserva.
  e.respondWith(
    fetch(e.request).then((r) => {
      if (r.ok && (url.origin === location.origin || url.hostname === 'cdn.jsdelivr.net' || url.hostname.includes('fonts.g'))) {
        const copia = r.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copia));
      }
      return r;
    }).catch(() => caches.match(e.request).then((r) => r || caches.match('/index.html')))
  );
});

// Aviso de descanso vindo do servidor, mesmo com o app em segundo plano.
// Pergunta à página aberta se ela tocou o alerta. Página congelada (tela bloqueada, segundo plano) não
// responde a tempo: aí a notificação aparece mesmo assim. Antes, uma página "visível" mas parada
// fazia o aviso sumir sem som.
function paginaTocou(c) {
  return new Promise((ok) => {
    try {
      const ch = new MessageChannel(); const t = setTimeout(() => ok(false), 1500);
      ch.port1.onmessage = (m) => { clearTimeout(t); ok(!!(m.data && m.data.tocou)); };
      c.postMessage({ tipo: 'alerta' }, [ch.port2]);
    } catch (x) { ok(false); }
  });
}
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (x) { d = { titulo: 'Descanso acabou' }; }
  // Lembrete de água: notificação com botões para registrar sem abrir o app.
  if (d.tipo === 'agua') {
    const recs = ((d.dados && d.dados.recs) || []).slice(0, 2);
    e.waitUntil(self.registration.getNotifications({ tag: 'agua' }).then((ns) => { ns.forEach((n) => n.close()); }).then(() => self.registration.showNotification(d.titulo || 'Hora de beber água', {
      body: d.corpo || '', tag: 'agua', renotify: true, icon: '/icons/app-192.png', badge: '/icons/badge-96.png', timestamp: Date.now(),
      data: { id: d.id, recs },
      actions: recs.map((r, i) => ({ action: 'agua' + i, title: '+ ' + r.nome + ' (' + r.ml + ' ml)' }))
    })).then(() => fetch('/api/push-enviar?ack=' + d.id + '&r=notificacao').catch(() => {})));
    return;
  }
  // Lembretes de horário fixo (pressão, pesagem): abrem a tela certa ao tocar.
  if (d.tipo === 'lembrete') {
    const tag = 'lemb-' + ((d.dados && d.dados.chave) || 'x');
    e.waitUntil(self.registration.showNotification(d.titulo || 'Lembrete', {
      body: d.corpo || '', tag, renotify: true, icon: '/icons/app-192.png', badge: '/icons/badge-96.png', timestamp: Date.now(),
      data: { id: d.id, url: (d.dados && d.dados.url) || '/' }
    }).then(() => fetch('/api/push-enviar?ack=' + d.id + '&r=notificacao').catch(() => {})));
    return;
  }
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((cs) => {
    const vis = cs.filter((c) => c.visibilityState === 'visible');
    const ack = (r) => d.id ? fetch('/api/push-enviar?ack=' + d.id + '&r=' + r).catch(() => {}) : null;
    return Promise.all(vis.map(paginaTocou)).then((r) => {
      if (r.some(Boolean)) return ack('pagina');
      // Cada aviso é uma notificação nova (tag única): o Android costuma silenciar a atualização de uma
      // notificação que ainda está na barra. As antigas de descanso são fechadas.
      return self.registration.getNotifications().then((ns) => {
        ns.forEach((n) => { if (String(n.tag || '').indexOf('descanso') === 0) n.close(); });
        return self.registration.showNotification(d.titulo || 'Descanso acabou', {
          body: d.corpo || 'Hora da próxima série.',
          tag: 'descanso-' + Date.now(),
          renotify: true,
          requireInteraction: false,
          silent: false,
          vibrate: [900, 150, 900, 150, 900],
          icon: '/icons/app-192.png',
          badge: '/icons/badge-96.png',
          timestamp: Date.now()
        }).then(() => ack('notificacao'), () => ack('erro'));
      });
    });
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const nd = e.notification.data || {};
  if (e.action && e.action.indexOf('agua') === 0 && nd.id) {
    const r = (nd.recs || [])[Number(e.action.slice(4))];
    if (r) {
      e.waitUntil(fetch('/api/push-enviar?agua=' + nd.id + '&ml=' + r.ml + '&nome=' + encodeURIComponent(r.nome)).then((x) => x.json()).then((j) => {
        if (j && j.ok) return self.registration.showNotification('💧 +' + r.ml + ' ml registrados', { body: 'Hoje: ' + (j.total / 1000).toFixed(1).replace('.', ',') + ' L', tag: 'agua-ok', silent: true, icon: '/icons/app-192.png', badge: '/icons/badge-96.png' })
          .then(() => new Promise((ok) => setTimeout(ok, 4000))).then(() => self.registration.getNotifications({ tag: 'agua-ok' })).then((ns) => ns.forEach((n) => n.close()));
      }).catch(() => {}));
      return;
    }
  }
  if (nd.url && String(e.notification.tag).indexOf('lemb-') === 0) {
    e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((cs) => { const c = cs[0]; if (c) { c.navigate && c.navigate(nd.url); return c.focus(); } return self.clients.openWindow(nd.url); }));
    return;
  }
  if (nd.id && !e.action && String(e.notification.tag) === 'agua') {
    e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((cs) => { const c = cs[0]; if (c) { c.navigate && c.navigate('/#refeicoes'); return c.focus(); } return self.clients.openWindow('/#refeicoes'); }));
    return;
  }
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((cs) => {
    const c = cs[0];
    return c ? c.focus() : self.clients.openWindow('/#academia');
  }));
});
