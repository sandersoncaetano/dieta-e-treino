// Chamado pelo banco (pg_cron) quando um aviso de descanso vence. Envia a notificação para o celular.
import webpush from 'web-push';
import { env, responde, corpo, banco, rota } from './_lib.js';

export default rota(async (req, res) => {
  // Confirmação do celular (diagnóstico): o service worker avisa que recebeu e o que fez com o aviso.
  const q = req.query || {};
  if (q.ack && /^[0-9a-f-]{36}$/.test(q.ack)) {
    await banco('alertas?id=eq.' + q.ack + '&recebido_em=is.null', { method: 'PATCH', body: JSON.stringify({ recebido_em: new Date().toISOString(), exibido: String(q.r || '').slice(0, 20) }), headers: { Prefer: 'return=minimal' } });
    return responde(res, 200, { ok: true });
  }
  // Botão da notificação de água ("+ Copo Stanley"): registra a água sem abrir o app. Vale uma vez por aviso.
  if (q.agua && /^[0-9a-f-]{36}$/.test(q.agua)) {
    const [a] = await banco('alertas?select=id,user_id,tipo,exibido,dispara_em&id=eq.' + q.agua);
    const ml = Math.round(Number(q.ml) || 0);
    if (!a || a.tipo !== 'agua' || String(a.exibido || '').startsWith('bebeu') || Date.now() - Date.parse(a.dispara_em) > 12 * 3600e3 || !(ml > 0 && ml <= 2000)) return responde(res, 200, { ok: false });
    const dia = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
    const [doc] = await banco('docs?select=data&user_id=eq.' + a.user_id + '&colecao=eq.agua&id=eq.' + dia);
    const atual = (doc && doc.data) || { data: dia, registros: [] };
    const novo = { data: dia, registros: (atual.registros || []).concat([{ t: new Date().toISOString(), ml, rec: String(q.nome || 'Notificação').slice(0, 40) }]) };
    await banco('docs?on_conflict=user_id,colecao,id', { method: 'POST', body: JSON.stringify([{ user_id: a.user_id, colecao: 'agua', id: dia, data: novo, atualizado: new Date().toISOString() }]), headers: { Prefer: 'return=minimal,resolution=merge-duplicates' } });
    await banco('alertas?id=eq.' + a.id, { method: 'PATCH', body: JSON.stringify({ exibido: 'bebeu ' + ml }), headers: { Prefer: 'return=minimal' } });
    const tot = novo.registros.reduce((x, r) => x + (r.ml || 0), 0);
    return responde(res, 200, { ok: true, total: tot });
  }
  if (req.headers['x-cron-secret'] !== env('CRON_SECRET')) return responde(res, 403, { erro: 'segredo' });
  const { ids = [] } = await corpo(req);
  if (!ids.length) return responde(res, 200, { enviados: 0 });
  webpush.setVapidDetails('mailto:' + ((process.env.EMAILS_PERMITIDOS || '').split(',')[0].trim() || process.env.VAPID_EMAIL || 'contato@dieta-e-treino.app'), env('VAPID_PUBLIC'), env('VAPID_PRIVATE'));
  const alertas = await banco('alertas?select=id,user_id,titulo,corpo,dispara_em,tipo,dados&id=in.(' + ids.join(',') + ')');
  let enviados = 0;
  for (const a of alertas) {
    const subs = await banco('push_inscricoes?select=endpoint,p256dh,auth&user_id=eq.' + a.user_id);
    const msg = JSON.stringify({ id: a.id, titulo: a.titulo, corpo: a.corpo || '', tipo: a.tipo || 'descanso', dados: a.dados || null, tag: a.tipo || 'descanso', quando: a.dispara_em });
    await Promise.all(subs.map(async (s) => {
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, msg, { TTL: a.tipo === 'agua' ? 1800 : a.tipo === 'lembrete' ? 3600 : 60, urgency: a.tipo === 'descanso' ? 'high' : 'normal' });
        enviados++;
      } catch (e) {
        if (e.statusCode === 404 || e.statusCode === 410) await banco('push_inscricoes?endpoint=eq.' + encodeURIComponent(s.endpoint), { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
        else console.error('push', e.statusCode, e.body);
      }
    }));
  }
  responde(res, 200, { enviados });
});
