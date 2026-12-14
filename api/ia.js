// Cálculo por IA (refeições, receitas, avaliação do dia, análise das atividades).
// Recebe { prompt, imagens: [{ tipo, base64 }] } e devolve { resultado } com o JSON pedido no prompt.
import { env, responde, corpo, usuario, banco, rota, chaveDe } from './_lib.js';

export const config = { maxDuration: 300 };

function tipoDe(p) {
  if (p.includes('treinador de corrida')) return 'treinador';
  if (p.includes('calculando uma receita')) return 'receita';
  if (p.includes('fechamento do dia')) return 'dia';
  if (p.includes('Analise a atividade atual')) return 'atividade';
  if (p.includes('Analise a semana')) return 'semana';
  if (p.includes('Feche a semana')) return 'fechamento';
  if (p.includes('estimando uma refeição')) return 'refeicao';
  if (p.includes('laudo de um exame de imagem')) return 'laudo';
  if (p.includes('lendo um laudo de exame')) return 'exame';
  if (p.includes('lendo o rótulo de um suplemento')) return 'rotulo';
  if (p.includes('triando uma sugestão de exercício')) return 'triagem';
  if (p.includes('montando uma ficha de academia') || p.includes('montando uma sessão de pilates')) return 'ficha';
  return 'outro';
}

// Modelo e limite de resposta por tipo de chamada. Sonnet para fotos e para o plano do treinador;
// Haiku (cerca de 1/3 do preço) para o que é só texto e curto.
const SONNET = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';
const HAIKU = process.env.ANTHROPIC_MODEL_LEVE || 'claude-haiku-5-5';
const POR_TIPO = {
  refeicao: { leve: true, max: 1000 },
  receita: { leve: false, max: 2500 },
  dia: { leve: true, max: 900 },
  atividade: { leve: false, max: 1000 },
  semana: { leve: true, max: 500 },
  fechamento: { leve: true, max: 500 },
  treinador: { leve: false, max: 12000 },
  ficha: { leve: false, max: 8000 },
  exame: { leve: false, max: 8000 },
  rotulo: { leve: false, max: 1500 },
  laudo: { leve: false, max: 1500 },
  triagem: { leve: true, max: 600 },
  outro: { leve: false, max: 2000 }
};
function escolhe(tipo, temFoto) {
  const c = POR_TIPO[tipo] || POR_TIPO.outro;
  // Com foto (Sonnet), a resposta descreve vários itens e costuma ser mais longa: limite maior.
  return { modelo: c.leve && !temFoto ? HAIKU : SONNET, max: temFoto ? Math.max(c.max, 3000) : c.max };
}
// Ferramenta única e obrigatória: a resposta chega como objeto JSON já validado pela API.
const FERRAMENTA = { name: 'responder', description: 'Devolve a resposta no formato JSON pedido no texto.', input_schema: { type: 'object', additionalProperties: true } };
// Refeição por trechos: esquema explícito, para a lista vir como lista de verdade.
const ITEM = { type: 'object', properties: { trecho: { type: 'integer' }, nome: { type: 'string' }, quantidade: { type: 'string' }, gramas: { type: 'number' }, kcal: { type: 'number' }, proteina_g: { type: 'number' }, gordura_g: { type: 'number' }, carbo_g: { type: 'number' } }, required: ['trecho', 'nome', 'kcal', 'proteina_g', 'gordura_g'] };
const FERR_ITENS = { name: 'responder', description: 'Devolve os itens calculados da refeição.', input_schema: { type: 'object', properties: { itens: { type: 'array', items: ITEM }, observacao: { type: 'string' } }, required: ['itens'] } };

// Às vezes o modelo devolve listas e objetos da ferramenta como texto JSON: converte de volta.
function desembrulha(o) {
  if (!o || typeof o !== 'object') return o;
  console.log('ia resposta', Object.keys(o).map((k) => k + ':' + (Array.isArray(o[k]) ? 'lista' : typeof o[k])).join(' '));
  for (const k of Object.keys(o)) {
    const v = o[k];
    if (typeof v !== 'string') continue;
    const i = v.search(/[\[{]/), fim = Math.max(v.lastIndexOf(']'), v.lastIndexOf('}'));
    if (i < 0 || fim <= i || i > 20) continue;
    const trecho = v.slice(i, fim + 1);
    try { o[k] = JSON.parse(trecho); } catch (e) {
      try { o[k] = JSON.parse(trecho.replace(/'/g, '"')); } catch (e2) { console.error('ia campo em texto', k, v.slice(0, 300)); }
    }
  }
  return o;
}

function extraiJson(txt) {
  const t = String(txt || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try { return JSON.parse(t); } catch (e) {}
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a >= 0 && b > a) return JSON.parse(t.slice(a, b + 1));
  throw Object.assign(new Error('A IA não devolveu JSON'), { status: 502, code: 'formato' });
}

export default rota(async (req, res) => {
  if (req.method !== 'POST') return responde(res, 405, { erro: 'Use POST' });
  const u = await usuario(req);
  const pedido = await corpo(req);
  // Caso resolvido no próprio app, sem IA: só registra para a tela Uso da IA mostrar a economia.
  if (pedido.local) {
    const t = String(pedido.local);
    if (!['dia', 'atividade', 'refeicao', 'treinador', 'semana', 'fechamento'].includes(t)) return responde(res, 400, { erro: 'Tipo inválido' });
    await banco('uso_ia', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ user_id: u.id, tipo: t, modelo: 'local', entrada: 0, saida: 0, imagens: 0 }) });
    return responde(res, 200, { ok: true });
  }
  const { prompt, imagens = [] } = pedido;
  if (!prompt || String(prompt).length > 60000) return responde(res, 400, { erro: 'Prompt inválido' });
  if (imagens.length > 4) return responde(res, 400, { erro: 'Imagens demais' });

  const conteudo = [
    ...imagens.map((i) => i.tipo === 'application/pdf'
      ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: i.base64 } }
      : { type: 'image', source: { type: 'base64', media_type: i.tipo || 'image/jpeg', data: i.base64 } }),
    { type: 'text', text: prompt + '\n\nEntregue a resposta chamando a ferramenta responder com o objeto JSON pedido, sem escrever nada antes nem fora dela. Dentro dos textos, use aspas simples em vez de aspas duplas.' }
  ];
  const tipo = tipoDe(String(prompt)), esc = escolhe(tipo, imagens.length > 0);
  // Cada pessoa usa a própria chave; a do servidor é só do administrador.
  const ch = await chaveDe(u);
  if (!ch) return responde(res, 402, { erro: 'Cadastre sua chave de IA em Configurações para usar a IA.', code: 'sem_chave' });

  const chama = async (msgs) => {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': ch.chave,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      body: JSON.stringify({ model: esc.modelo, max_tokens: esc.max, messages: msgs, tools: [/Trechos do relato/.test(String(prompt)) ? FERR_ITENS : FERRAMENTA], tool_choice: /haiku/i.test(esc.modelo) ? { type: 'tool', name: 'responder' } : { type: 'auto' } })
    });
    const j = await r.json();
    if (!r.ok) {
      console.error('Anthropic', r.status, JSON.stringify(j).slice(0, 500));
      throw Object.assign(new Error((j.error && j.error.message) || 'Falha na IA'), { status: 502, code: 'ia' });
    }
    const modelo = j.model || esc.modelo;
    try {
      await banco('uso_ia', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ user_id: u.id, tipo, modelo, entrada: (j.usage && j.usage.input_tokens) || 0, saida: (j.usage && j.usage.output_tokens) || 0, imagens: imagens.length }) });
    } catch (e) { /* registro de uso não pode derrubar o cálculo */ }
    const ferr = (j.content || []).filter((c) => c.type === 'tool_use')[0];
    const texto = (j.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
    if (!ferr && !texto) console.error('Anthropic sem resposta', JSON.stringify(j).slice(0, 500));
    return { objeto: ferr && ferr.input && typeof ferr.input === 'object' && Object.keys(ferr.input).length ? ferr.input : null, texto, uso: j.usage, parou: j.stop_reason };
  };
  const msgs = [{ role: 'user', content: conteudo }];
  let r1 = await chama(msgs), resultado;
  if (r1.parou === 'max_tokens') console.error('Resposta cortada no limite', tipo, esc.max);
  if (r1.objeto) return responde(res, 200, { resultado: desembrulha(r1.objeto), uso: r1.uso });
  try { resultado = extraiJson(r1.texto); } catch (e) {
    // Sem objeto válido (resposta cortada ou fora do formato): pede uma vez uma versão mais enxuta.
    console.error('Resposta sem JSON', tipo, r1.parou, e.message);
    const r2 = await chama(msgs.concat([
      { role: 'assistant', content: r1.texto || 'Vou responder.' },
      { role: 'user', content: 'A resposta não veio completa. Responda de novo, mais enxuta, chamando a ferramenta responder com o objeto JSON pedido.' }
    ]));
    if (r2.objeto) return responde(res, 200, { resultado: desembrulha(r2.objeto), uso: r2.uso });
    resultado = extraiJson(r2.texto); r1 = r2;
  }
  responde(res, 200, { resultado, uso: r1.uso });
});
