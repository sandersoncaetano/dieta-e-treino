// Recebe os dados do Health Connect (app "Health Connect Webhook" no Android) e
// mostra ao app a chave para configurar o envio.
//  GET  (com login)            → { url, chave, ultimoEnvio }
//  POST (com login) {novo:true} → gera chave nova
//  POST com cabeçalho x-api-key → recebe o JSON do Health Connect Webhook
import crypto from 'node:crypto';
import { env, responde, corpo, usuario, banco, rota } from './_lib.js';

const FUSO = 'America/Sao_Paulo';
const IGNORA = new Set(['timestamp', 'app_version', 'timezone', 'deleted']);
const enc = encodeURIComponent;

function diaLocal(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return null;
  return new Intl.DateTimeFormat('en-CA', { timeZone: FUSO, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
function horaLocal(iso) {
  return new Intl.DateTimeFormat('pt-BR', { timeZone: FUSO, hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
}
function tempoDe(r) { return r.time || r.start_time || r.session_end_time || r.end_time || null; }

async function chaveDe(uid, nova) {
  if (!nova) {
    const r = await banco('saude_tokens?select=token,ultimo_envio&user_id=eq.' + uid);
    if (r && r[0]) return r[0];
  }
  const token = crypto.randomBytes(24).toString('base64url');
  const r = await banco('saude_tokens?on_conflict=user_id', { method: 'POST', body: JSON.stringify({ user_id: uid, token, criado: new Date().toISOString(), ultimo_envio: null }) });
  return r[0];
}

async function docs(uid, colecao, ids) {
  if (!ids.length) return {};
  const r = await banco('docs?select=id,data&user_id=eq.' + uid + '&colecao=eq.' + colecao + '&id=in.(' + ids.map((i) => '"' + i + '"').join(',') + ')');
  const m = {}; (r || []).forEach((d) => { m[d.id] = d.data; }); return m;
}
async function grava(uid, colecao, mapa) {
  const linhas = Object.keys(mapa).map((id) => ({ user_id: uid, colecao, id, data: mapa[id], atualizado: new Date().toISOString() }));
  if (linhas.length) await banco('docs?on_conflict=user_id,colecao,id', { method: 'POST', body: JSON.stringify(linhas), headers: { Prefer: 'return=minimal,resolution=merge-duplicates' } });
}

async function recebe(uid, p) {
  // 1) Guarda tudo como veio, para usos futuros.
  const linhas = [];
  for (const tipo of Object.keys(p)) {
    if (IGNORA.has(tipo) || !Array.isArray(p[tipo])) continue;
    for (const r of p[tipo]) {
      const t = tempoDe(r);
      const rid = (r.metadata && r.metadata.id) || (t ? t : crypto.createHash('sha1').update(JSON.stringify(r)).digest('hex'));
      linhas.push({ user_id: uid, tipo, rid: String(rid), tempo: t, valor: r, origem: r.metadata && r.metadata.data_origin || null, recebido: new Date().toISOString() });
    }
  }
  for (let i = 0; i < linhas.length; i += 500) {
    await banco('saude_registros?on_conflict=user_id,tipo,rid', { method: 'POST', body: JSON.stringify(linhas.slice(i, i + 500)), headers: { Prefer: 'return=minimal,resolution=merge-duplicates' } });
  }
  for (const d of (Array.isArray(p.deleted) ? p.deleted : [])) {
    if (d && d.type && d.id) await banco('saude_registros?user_id=eq.' + uid + '&tipo=eq.' + enc(d.type) + '&rid=eq.' + enc(d.id), { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
  }

  const janela = (dia) => {
    const ini = new Date(dia + 'T00:00:00-03:00'), fim = new Date(ini.getTime() + 864e5);
    return '&tempo=gte.' + enc(ini.toISOString()) + '&tempo=lt.' + enc(fim.toISOString());
  };
  // 2) Composição corporal por dia (último valor do dia de cada medida).
  const CAMPOS = {
    weight: ['peso_kg', (r) => r.kilograms],
    body_fat: ['gordura_pct', (r) => r.percentage],
    lean_body_mass: ['massa_magra_kg', (r) => r.kilograms],
    bone_mass: ['massa_ossea_kg', (r) => r.kilograms],
    body_water_mass: ['agua_kg', (r) => r.kilograms],
    basal_metabolic_rate: ['tmb_kcal', (r) => r.watts != null ? Math.round(r.watts * 20.65) : null]
  };
  // Dias afetados por este envio; o valor de cada dia é recalculado com tudo o que já está guardado,
  // dando preferência à balança (Zepp) sobre outras fontes, como o Google Fit.
  const diasAfet = new Set();
  for (const tipo of Object.keys(CAMPOS)) for (const r of (p[tipo] || [])) { const t = tempoDe(r), d = t && diaLocal(t); if (d) diasAfet.add(d); }
  const prio = (o) => /huami|zepp|amazfit/i.test(o || '') ? 2 : 1;
  const comp = {};
  for (const dia of diasAfet) {
    const regs = await banco('saude_registros?select=tipo,tempo,valor,origem&user_id=eq.' + uid + '&tipo=in.(' + Object.keys(CAMPOS).join(',') + ')' + janela(dia));
    const c = { _k: {} };
    for (const x of (regs || [])) {
      const [campo, fn] = CAMPOS[x.tipo], v = fn(x.valor);
      if (v == null || isNaN(v)) continue;
      const chave = [prio(x.origem), new Date(x.tempo).getTime()], ant = c._k[campo];
      if (!ant || chave[0] > ant[0] || (chave[0] === ant[0] && chave[1] > ant[1])) {
        c._k[campo] = chave; c[campo] = Math.round(v * 100) / 100;
        if (x.tipo === 'weight') c.hora = horaLocal(x.tempo);
      }
    }
    delete c._k;
    if (Object.keys(c).length) comp[dia] = c;
  }
  const dias = Object.keys(comp);
  if (dias.length) {
    const atual = await docs(uid, 'composicao', dias), pesos = await docs(uid, 'peso', dias);
    const novos = {}, novosPeso = {};
    for (const dia of dias) {
      const c = comp[dia];
      novos[dia] = Object.assign({}, atual[dia] || {}, c, { data: dia, origem: 'health-connect', atualizado: new Date().toISOString() });
      // Peso do dia: preenche se não houver um digitado à mão.
      if (c.peso_kg && (!pesos[dia] || pesos[dia].origem === 'health-connect')) {
        novosPeso[dia] = { data: dia, kg: c.peso_kg, origem: 'health-connect', atualizado: new Date().toISOString() };
      }
    }
    await grava(uid, 'composicao', novos);
    await grava(uid, 'peso', novosPeso);
  }

  // 3) Resumo do dia: FC de repouso, sono e passos.
  const resumo = {};
  const pega = (dia) => resumo[dia] || (resumo[dia] = {});
  for (const r of (p.resting_heart_rate || [])) {
    const t = tempoDe(r), dia = t && diaLocal(t); if (!dia || r.bpm == null) continue;
    const x = pega(dia); if (!x._fc || t > x._fc) { x._fc = t; x.fc_repouso = r.bpm; }
  }
  const diasSono = new Set(), diasPassos = new Set();
  for (const r of (p.sleep || [])) { const d = r.session_end_time && diaLocal(r.session_end_time); if (d) { diasSono.add(d); pega(d); } }
  for (const r of (p.steps || [])) { const d = r.start_time && diaLocal(r.start_time); if (d) { diasPassos.add(d); pega(d); } }
  for (const dia of diasPassos) {
    const r = await banco('saude_registros?select=valor&user_id=eq.' + uid + '&tipo=eq.steps' + janela(dia));
    pega(dia).passos = (r || []).reduce((s, x) => s + (Number(x.valor.count) || 0), 0);
  }
  for (const dia of diasSono) {
    const r = await banco('saude_registros?select=valor&user_id=eq.' + uid + '&tipo=eq.sleep' + janela(dia));
    let seg = 0;
    for (const x of (r || [])) {
      const st = x.valor.stages || [];
      // Soma só o tempo dormindo (sem os trechos acordado), quando há fases.
      const dormindo = st.filter((s) => !/AWAKE|OUT_OF_BED|UNKNOWN/i.test(String(s.stage)) && s.end_time);
      seg += dormindo.length ? dormindo.reduce((a, s) => a + (new Date(s.end_time) - new Date(s.start_time)) / 1000, 0) : (Number(x.valor.duration_seconds) || 0);
    }
    pega(dia).sono_min = Math.round(seg / 60);
  }
  const diasR = Object.keys(resumo);
  if (diasR.length) {
    const atual = await docs(uid, 'saude_dia', diasR), novos = {};
    for (const dia of diasR) {
      const x = resumo[dia]; delete x._fc;
      novos[dia] = Object.assign({}, atual[dia] || {}, x, { data: dia, atualizado: new Date().toISOString() });
    }
    await grava(uid, 'saude_dia', novos);
  }
  // 4) Atividades do relógio (corrida, caminhada, bike) viram registros de cardio, para quem não usa o Strava.
  // A mesma atividade costuma chegar de duas fontes (o relógio e o Google Fit): fica a do relógio.
  let ativ = 0;
  const prioEx = (o) => /google\.android\.apps\.fitness/i.test(o || '') ? 1 : 2;
  const minimo = (t) => t === 'caminhada' ? 600 : 300;
  // Caminhadas que o Google Fit detecta sozinho (ir à cozinha, ao carro) não entram: só as de verdade, com 20 min e 1 km.
  const valeGoogle = (x) => !(x.tipo === 'caminhada' && prioEx(x.metadata && x.metadata.data_origin) === 1) || (Number(x.duration_seconds) >= 1200 && Number(x.distance_m) >= 1000);
  const sessoes = (p.exercise || []).filter((x) => ['corrida', 'caminhada', 'bike'].includes(x.tipo) && x.start_time && x.end_time && Number(x.duration_seconds) >= minimo(x.tipo) && valeGoogle(x));
  if (sessoes.length) {
    const st = await banco('strava_tokens?select=user_id&user_id=eq.' + uid);
    if (!(st && st[0])) {
      const dias = [...new Set(sessoes.map((x) => diaLocal(x.start_time)))];
      const exist = await banco('docs?select=id,data&user_id=eq.' + uid + '&colecao=eq.cardio&id=like.hc_*&data->>data=in.(' + dias.map((d) => '"' + d + '"').join(',') + ')');
      const lista = (exist || []).map((d) => ({ id: d.id, ini: new Date(d.data.ini_iso || 0).getTime(), fim: new Date(d.data.fim_iso || 0).getTime(), prio: d.data.prio || 1, seg: d.data.segundos || 0, doc: d.data, velho: true }));
      // Apagadas pela pessoa no app: não voltam, nem pela outra fonte (bloqueiam o mesmo horário).
      const ign = await banco('docs?select=id,data&user_id=eq.' + uid + '&colecao=eq.hc_ignorar&data->>data=in.(' + dias.map((d) => '"' + d + '"').join(',') + ')');
      const ignorados = new Set((ign || []).map((d) => d.id));
      (ign || []).forEach((d) => { if (d.data.ini_iso && d.data.fim_iso) lista.push({ id: d.id, ini: new Date(d.data.ini_iso).getTime(), fim: new Date(d.data.fim_iso).getTime(), prio: 99, seg: 1e9, ignorado: true }); });
      const sobrepoe = (a, b) => Math.min(a.fim, b.fim) - Math.max(a.ini, b.ini) > 0.5 * Math.min(a.fim - a.ini, b.fim - b.ini);
      const grava1 = {}, apaga = new Set();
      for (const x of sessoes) {
        const c = { id: 'hc_' + String((x.metadata && x.metadata.id) || x.start_time).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60), ini: new Date(x.start_time).getTime(), fim: new Date(x.end_time).getTime(), prio: prioEx(x.metadata && x.metadata.data_origin), seg: Number(x.duration_seconds), x };
        if (ignorados.has(c.id)) continue;
        const rival = lista.find((o) => o.id !== c.id && !apaga.has(o.id) && sobrepoe(o, c));
        if (rival) {
          if (rival.prio > c.prio || (rival.prio === c.prio && rival.seg >= c.seg)) continue;
          if (rival.ignorado) continue;
          apaga.add(rival.id); delete grava1[rival.id];
        }
        const ant = lista.find((o) => o.id === c.id);
        if (ant && ant.doc && ant.doc.origem !== 'health-connect') continue;
        const kcal = Number(x.kcal_ativa) || Number(x.kcal_total) || null;
        grava1[c.id] = Object.assign({}, ant && ant.doc ? ant.doc : {}, {
          tipo: x.tipo, data: diaLocal(x.start_time), inicio: horaLocal(x.start_time), ini_iso: x.start_time, fim_iso: x.end_time, prio: c.prio,
          distancia_km: x.distance_m ? Math.round(Number(x.distance_m) / 10) / 100 : 0, segundos: Math.round(c.seg),
          fc_media: x.fc_media ? Math.round(Number(x.fc_media)) : null, fc_max: x.fc_max ? Math.round(Number(x.fc_max)) : null,
          kcal_relogio: kcal ? Math.round(kcal) : null, nota: String(x.title || '').slice(0, 120) || (ant && ant.doc && ant.doc.nota) || '',
          origem: 'health-connect', atualizado: new Date().toISOString()
        });
        if (!ant) lista.push(c);
      }
      for (const id of apaga) await banco('docs?user_id=eq.' + uid + '&colecao=eq.cardio&id=eq.' + enc(id), { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
      await grava(uid, 'cardio', grava1); ativ = Object.keys(grava1).length;
    }
  }
  return { registros: linhas.length, composicao: dias.length, dias: diasR.length, atividades: ativ };
}

// Mesmas metas e contas da tela do Peleja (metaDia, protMeta e aguaMeta em public/index.html).
const REC_PADRAO = [{ id: 'copo', nome: 'Copo de cozinha', ml: 350 }, { id: 'termica', nome: 'Garrafa térmica', ml: 700 }];
async function resumoWidget(uid) {
  const dia = diaLocal(new Date().toISOString()), q = 'docs?user_id=eq.' + uid + '&colecao=eq.';
  const [ref, cfgD, aguaD, pesoD, compD, stD, caD, trD, loD] = await Promise.all([
    banco(q + 'refeicoes&select=data&data->>data=eq.' + dia), docs(uid, 'perfil', ['config']), docs(uid, 'agua', [dia, '_lembrete', '_recipientes']),
    banco(q + 'peso&select=data&id=lte.' + dia + '&order=id.desc&limit=1'), banco(q + 'composicao&select=id,data&id=lte.' + dia + '&order=id.desc&limit=15'),
    banco(q + 'strava&select=id&data->>data=eq.' + dia + '&limit=1'), banco(q + 'cardio&select=id&data->>data=eq.' + dia + '&limit=1'),
    banco(q + 'treinos&select=id&data->>data=eq.' + dia + '&limit=1'), banco(q + 'lombar&select=id&id=eq.' + dia + '&limit=1')
  ]);
  const cfg = cfgD.config || {}, kc = { util: 2000, fds: 2800, ...(cfg.kcal || {}) }, pr = { min: 160, ...(cfg.prot || {}) };
  const sem = new Date(dia + 'T12:00:00Z').getUTCDay(), soma = (c) => Math.round((ref || []).reduce((a, r) => a + (Number(r.data[c]) || 0), 0));
  const lim60 = new Date(Date.parse(dia + 'T12:00:00Z') - 60 * 864e5).toISOString().slice(0, 10);
  const mm = (compD || []).find((c) => c.id >= lim60 && typeof c.data.massa_magra_kg === 'number');
  const peso = Number(pesoD && pesoD[0] && pesoD[0].data.kg) || Number(cfg.pesoBase) || 80;
  const ativ = [stD, caD, trD, loD].some((x) => x && x.length);
  const recs = aguaD._recipientes && Array.isArray(aguaD._recipientes.itens) && aguaD._recipientes.itens.length ? aguaD._recipientes.itens : REC_PADRAO;
  const ids = (aguaD._lembrete && aguaD._lembrete.botoes) || [], esc = ids.map((i) => recs.find((r) => r.id === i)).filter(Boolean);
  const botoes = esc.concat(recs.filter((r) => !esc.includes(r))).slice(0, 2).map((r) => ({ nome: r.nome, ml: r.ml }));
  return {
    dia, kcal: soma('kcal'), metaKcal: Number(sem === 0 || sem === 6 ? kc.fds : kc.util), prot: soma('proteina_g'),
    metaProt: Math.max(Number(pr.min), mm ? Math.round(mm.data.massa_magra_kg * 2.3 / 5) * 5 : 0),
    agua: ((aguaD[dia] && aguaD[dia].registros) || []).reduce((a, x) => a + (Number(x.ml) || 0), 0),
    metaAgua: Math.max(2500, Math.min(4500, Math.round(35 * peso / 100) * 100)) + (ativ ? 500 : 0),
    refeicoes: (ref || []).length, parcial: (ref || []).some((r) => r.data.origem === 'parcial'), botoes
  };
}

export default rota(async (req, res) => {
  const chave = req.headers['x-api-key'];
  if (req.method === 'POST' && chave) {
    const r = await banco('saude_tokens?select=user_id&token=eq.' + enc(String(chave)));
    if (!r || !r[0]) return responde(res, 401, { erro: 'Chave inválida' });
    const uid = r[0].user_id;
    const p = await corpo(req);
    // MedStack (app de remédios): guarda itens, horários e doses num único documento.
    if (p && p.medstack) {
      const m = p.medstack, lim = (v, n) => Array.isArray(v) ? v.slice(0, n) : [];
      await grava(uid, 'medstack', { atual: { itens: lim(m.itens, 300), horarios: lim(m.horarios, 1000), doses: lim(m.doses, 5000), enviado: m.enviado || null, recebido: new Date().toISOString() } });
      await banco('saude_tokens?user_id=eq.' + uid, { method: 'PATCH', body: JSON.stringify({ ultimo_envio: new Date().toISOString() }), headers: { Prefer: 'return=minimal' } });
      return responde(res, 200, { ok: true, itens: lim(m.itens, 300).length });
    }
    // Widget da tela inicial (dentro do MedStack): resumo do dia e registro de água.
    if (p && p.widget) {
      if (p.widget.acao === 'agua') {
        const ml = Math.round(Number(p.widget.ml)), wid = String(p.widget.id || '').slice(0, 40), dia = diaLocal(new Date().toISOString());
        if (!(ml > 0 && ml <= 2000) || !wid) return responde(res, 400, { erro: 'Quantidade inválida' });
        const at = (await docs(uid, 'agua', [dia]))[dia] || { data: dia, registros: [] }, regs = Array.isArray(at.registros) ? at.registros : [];
        // O mesmo toque reenviado não conta duas vezes.
        if (!regs.some((r) => r.wid === wid)) await grava(uid, 'agua', { [dia]: { ...at, data: dia, registros: regs.concat([{ t: new Date().toISOString(), ml, rec: String(p.widget.rec || 'Widget').slice(0, 60), wid }]) } });
      }
      return responde(res, 200, await resumoWidget(uid));
    }
    const resultado = await recebe(uid, p);
    await banco('saude_tokens?user_id=eq.' + uid, { method: 'PATCH', body: JSON.stringify({ ultimo_envio: new Date().toISOString() }), headers: { Prefer: 'return=minimal' } });
    return responde(res, 200, { ok: true, ...resultado });
  }
  const u = await usuario(req);
  const nova = req.method === 'POST' && (await corpo(req)).novo === true;
  const t = await chaveDe(u.id, nova);
  responde(res, 200, { url: env('APP_URL').replace(/\/$/, '') + '/api/saude', chave: t.token, ultimoEnvio: t.ultimo_envio || null });
});
