import { api, date, esc, money, stat, table, tag, toast, toCents } from './app.js';

const TABS = [['', 'Visão geral'], ['afiliados', 'Afiliados'], ['indicados', 'Indicados'], ['comissoes', 'Comissões'], ['saques', 'Saques'],
  ['pagamentos', 'Pagamentos'], ['assinaturas', 'Assinaturas'], ['gateways', 'Gateways'], ['planos', 'Planos'], ['campanhas', 'Campanhas'], ['regras', 'Regras'], ['avisos', 'Avisos'], ['auditoria', 'Auditoria']];
let page = 0, lastTab;
const list = (kind) => api(`admin/list?kind=${kind}&page=${page}`);
const pager = (rows) => (page || rows.length === 50) ? `<p class="row" style="margin-top:12px">${page ? '<button class="ghost" data-act="page" data-dir="-1">Anterior</button>' : ''}${rows.length === 50 ? '<button class="ghost" data-act="page" data-dir="1">Próxima</button>' : ''}</p>` : '';
const btn = (act, label, data, cls = 'ghost') => `<button class="${cls}" data-act="${act}" ${Object.entries(data).map(([k, v]) => `data-${k}="${esc(v)}"`).join(' ')}>${label}</button>`;
const paged = async (kind, heads, row) => { const rows = await list(kind); return table(heads, rows.map(row)) + pager(rows); };
const decimal = (n) => String(n).replace('.', ',');
const num = (v) => Number(String(v).replace(',', '.'));
const METHODS = { credit_card: 'Cartão de crédito', account_money: 'Saldo Mercado Pago', pix: 'PIX' };

const views = {
  async ''() {
    const o = await api('admin/overview'), max = Math.max(1, ...o.history.map((h) => h.revenue));
    return `<div class="grid">${stat('Faturamento do mês', money(o.revenue), true)}${stat('Receita recorrente (MRR)', money(o.mrr), true)}${stat('Lucro estimado no mês', money(o.profit), true)}
      ${stat('Assinaturas ativas', o.active)}${stat('Novos assinantes', o.new)}${stat('Cancelamentos', o.canceled)}${stat('Receita via afiliados', money(o.affiliate_revenue))}
      ${stat('Comissões do mês', money(o.commissions_month))}${stat('Comissões totais', money(o.commissions_total))}${stat('Comissões pendentes', money(o.commissions_pending))}
      ${stat('Saques pagos', money(o.payouts_paid))}${stat('Saques aguardando', o.payouts_open)}</div>
      <h2>Faturamento nos últimos 6 meses</h2><div class="card bars">${o.history.map((h) => `<div><span>${money(h.revenue)}</span><i style="height:${Math.round((100 * h.revenue) / max)}px"></i>${h.month}</div>`).join('')}</div>
      <p class="muted" style="margin-top:12px">Lucro estimado = faturamento − taxa do gateway − comissões − custo de IA − custos fixos informados em Regras.</p>`;
  },
  afiliados: () => paged('affiliates', ['Nome', 'E-mail', 'Código', 'Status', 'Indicados', 'Disponível', 'Pendente', 'Comissão', ''], (a) => [
    esc(a.name), esc(a.email), a.code, tag(a.status), a.referred, money(a.balance.available), money(a.balance.pending),
    `<form class="row" data-form="rate"><input type="hidden" name="id" value="${a.id}"><input name="rate" style="width:80px;min-width:0;flex:none" inputmode="decimal" placeholder="padrão" value="${a.rate_bps == null ? '' : decimal(a.rate_bps / 100)}" aria-label="Comissão em %">% <button class="ghost">Salvar</button></form>`,
    a.status === 'approved' ? btn('aff', 'Bloquear', { id: a.id, status: 'blocked' }, 'danger') : btn('aff', 'Aprovar', { id: a.id, status: 'approved' }, '') + (a.status === 'pending' ? ' ' + btn('aff', 'Recusar', { id: a.id, status: 'rejected' }) : '')]),
  indicados: () => paged('referrals', ['Cliente', 'E-mail', 'Afiliado', 'Origem', 'Assinatura', 'Indicação', 'Data', ''], (r) => [
    esc(r.customer), esc(r.email), esc(r.affiliate), esc(r.source), r.subscription ? tag(r.subscription) : '—',
    tag(r.status) + (r.block_reason ? ` <span class="muted">${esc(r.block_reason)}</span>` : ''), date(r.created_at),
    btn('referral', r.status === 'active' ? 'Bloquear' : 'Liberar', { id: r.id, status: r.status === 'active' ? 'blocked' : 'active' })]),
  comissoes: () => paged('commissions', ['Data', 'Afiliado', 'Cliente', 'Lançamento', 'Valor', 'Libera em'], (c) => [date(c.created_at), esc(c.affiliate), esc(c.customer ?? '—'), tag(c.type), money(c.amount_cents), date(c.available_at)]),
  saques: () => paged('payouts', ['Data', 'Afiliado', 'Pagar', 'Receber em', 'Status', 'Comprovante', ''], (p) => [
    date(p.created_at), esc(p.affiliate), `<b>${money(p.amount_cents - p.fee_cents)}</b>${p.fee_cents ? ` <span class="muted">taxa ${money(p.fee_cents)}</span>` : ''}`,
    esc(Object.values(p.method.data).join(' · ')), tag(p.status), esc(p.receipt ?? p.note ?? '—'),
    p.status === 'requested' ? btn('payout', 'Aprovar', { id: p.id, status: 'approved' }, '') + ' ' + btn('payout', 'Recusar', { id: p.id, status: 'rejected' }, 'danger')
      : p.status === 'approved' ? btn('payout', 'Registrar pagamento', { id: p.id, status: 'paid' }, '') + ' ' + btn('payout', 'Recusar', { id: p.id, status: 'rejected' }, 'danger') : '']),
  pagamentos: () => paged('payments', ['Criado', 'Cliente', 'Gateway', 'Identificador', 'Valor', 'Estornado', 'Status', 'Pago em'], (p) => [date(p.created_at), esc(p.email), p.gateway, esc(p.provider_id), money(p.amount_cents), money(p.refunded_cents), tag(p.status), date(p.paid_at)]),
  assinaturas: () => paged('subscriptions', ['Cliente', 'Plano', 'Valor', 'Gateway', 'Status', 'Pago até', ''], (s) => [
    esc(s.email), esc(s.plan), money(s.price_cents), s.gateway, tag(s.status), date(s.period_end),
    s.status === 'canceled' ? btn('sub', 'Sincronizar', { id: s.id, action: 'sync' }) : btn('sub', 'Sincronizar', { id: s.id, action: 'sync' }) + ' ' + btn('sub', 'Suspender', { id: s.id, action: 'suspend' }) + ' ' + btn('sub', 'Cancelar', { id: s.id, action: 'cancel' }, 'danger')]),
  async gateways() {
    const rows = await api('admin/gateways');
    return `<p class="muted">As credenciais são cifradas no servidor e nunca voltam para o navegador. Cadastre a URL de webhook no painel de cada provedor.</p><div class="grid wide" style="margin-top:14px">${rows.map((g) => `
      <form class="card" data-form="gateway"><h3>${g.name} ${g.configured ? tag(g.enabled ? 'active' : 'suspended') : tag('pending')}</h3><input type="hidden" name="id" value="${g.id}">
      <label>URL de webhook<input readonly value="${esc(g.webhook)}"></label>
      ${g.fields.map((f) => `<label>${{ access_token: 'Access token', secret_key: 'Chave secreta', webhook_secret: 'Segredo do webhook', client_id: 'Client ID', client_secret: 'Client secret' }[f]}<input type="password" name="c_${f}" autocomplete="new-password" placeholder="${g.configured ? 'configurado (deixe vazio para manter)' : ''}"></label>`).join('')}
      <p class="muted">Meios exibidos ao cliente. O que é cobrado de fato depende do que está habilitado na sua conta do provedor.</p>
      ${g.supported.map((m) => `<label class="check"><input type="checkbox" name="m_${m}" ${g.methods.includes(m) ? 'checked' : ''}>${METHODS[m]}</label>`).join('')}
      <label class="check"><input type="checkbox" name="enabled" ${g.enabled ? 'checked' : ''}>Ativo</label>
      <label class="check"><input type="checkbox" name="default" ${g.default ? 'checked' : ''}>Gateway padrão</label><button>Salvar</button></form>`).join('')}</div>`;
  },
  async planos() {
    const rows = await list('plans');
    const form = (p) => `<form class="card" data-form="plan"><h3>${p.id ? esc(p.name) : 'Novo plano'}</h3><input type="hidden" name="id" value="${p.id ?? ''}">
      <label>Nome<input name="name" required value="${esc(p.name)}"></label><label>Preço mensal (R$)<input name="price" required inputmode="decimal" value="${p.id ? decimal((p.price_cents / 100).toFixed(2)) : ''}"></label>
      <label>Mensagens por mês<input name="monthly_messages" type="number" min="1" required value="${p.monthly_messages ?? ''}"></label>
      <label>ID da oferta de assinatura na Cakto<input name="cakto_offer_id" value="${esc(p.cakto_offer_id)}" placeholder="ex.: a8BcHrY"></label>
      ${p.id ? `<label class="check"><input type="checkbox" name="active" ${p.active ? 'checked' : ''}>À venda</label>` : ''}<button>Salvar</button></form>`;
    return `<p class="muted">Mudar o preço vale para novas assinaturas. Quem já assina continua com o valor contratado no gateway.</p><div class="grid wide" style="margin-top:14px">${rows.map(form).join('')}${form({})}</div>`;
  },
  async campanhas() {
    const rows = await list('campaigns');
    return `<p class="muted">Clientes indicados durante a campanha rendem a comissão dela em todas as mensalidades (ou a do afiliado, se for maior).</p>
      <form class="card" data-form="campaign" style="margin:14px 0"><div class="grid"><label>Nome<input name="name" required></label><label>Comissão (%)<input name="rate" required inputmode="decimal"></label>
      <label>Início<input type="date" name="starts" required></label><label>Fim<input type="date" name="ends" required></label></div><button>Criar campanha</button></form>
      ${table(['Campanha', 'Comissão', 'Início', 'Fim', 'Situação', ''], rows.map((c) => [esc(c.name), `${c.rate_bps / 100}%`, date(c.starts_at), date(c.ends_at), tag(c.active ? 'active' : 'suspended'), btn('campaign', c.active ? 'Desativar' : 'Ativar', { id: c.id, active: !c.active })]))}`;
  },
  async regras() {
    const r = await api('admin/rules');
    const field = (name, label, value) => `<label>${label}<input name="${name}" required inputmode="decimal" value="${value}"></label>`;
    const check = (name, label) => `<label class="check"><input type="checkbox" name="${name}" ${r[name] ? 'checked' : ''}>${label}</label>`;
    return `<form class="card" data-form="rules"><div class="grid wide">
      ${field('default_rate_bps', 'Comissão padrão (%)', decimal(r.default_rate_bps / 100))}
      <label>Atribuição<select name="attribution"><option value="last">Último link clicado</option><option value="first" ${r.attribution === 'first' ? 'selected' : ''}>Primeiro link clicado</option></select></label>
      ${field('cookie_days', 'Validade do cookie (dias)', r.cookie_days)}${field('hold_days', 'Prazo de liberação (dias)', r.hold_days)}${field('grace_days', 'Tolerância de atraso (dias)', r.grace_days)}
      ${field('min_payout_cents', 'Saque mínimo (R$)', decimal(r.min_payout_cents / 100))}${field('payout_days', 'Dias de pagamento do mês', r.payout_days.join(', '))}
      ${field('payout_fee_cents', 'Taxa fixa de saque (R$)', decimal(r.payout_fee_cents / 100))}${field('payout_fee_bps', 'Taxa de saque (%)', decimal(r.payout_fee_bps / 100))}
      ${field('gateway_fee_bps', 'Taxa estimada do gateway (%)', decimal(r.gateway_fee_bps / 100))}${field('fixed_cost_cents', 'Custos fixos por mês (R$)', decimal(r.fixed_cost_cents / 100))}
      ${field('ai_cost_per_message_cents', 'Custo de IA por resposta (centavos)', decimal(r.ai_cost_per_message_cents))}</div>
      ${check('payout_auto_approve', 'Aprovar saques automaticamente')}${check('affiliate_auto_approve', 'Aprovar afiliados automaticamente')}${check('block_same_ip', 'Bloquear indicação vinda do mesmo IP do afiliado')}
      <button>Salvar regras</button></form>`;
  },
  avisos: () => paged('inbox', ['Recebido', 'Gateway', 'Situação', 'Tentativas', 'Erro'], (i) => [new Date(i.created_at).toLocaleString('pt-BR'), i.gateway, tag(i.done_at ? 'approved' : 'pending'), i.attempts, esc(i.error ?? '—')]),
  auditoria: () => paged('audit', ['Quando', 'Quem', 'Ação', 'Detalhes'], (a) => [new Date(a.created_at).toLocaleString('pt-BR'), esc(a.actor), esc(a.action), esc(JSON.stringify(a.data))]),
};

export async function adminPage(tab = '') {
  if (tab !== lastTab) { page = 0; lastTab = tab; }
  const body = await (views[tab] ?? views[''])();
  return `<h1>Administração</h1><div class="tabs">${TABS.map(([h, l]) => `<a href="#/admin/${h}" ${h === tab ? 'aria-current="page"' : ''}>${l}</a>`).join('')}</div>${body}`;
}

export const adminActions = {
  async page({ dir }) { page += Number(dir); },
  async aff({ id, status }) { await api('admin/affiliate', { id, status }); },
  async referral({ id, status }) { await api('admin/referral', { id, status }); },
  async campaign({ id, active }) { await api('admin/campaign', { id, active: active === 'true' }); },
  async sub({ id, action }) {
    if (action !== 'sync' && !confirm(action === 'cancel' ? 'Cancelar esta assinatura no gateway?' : 'Suspender a cobrança e o acesso?')) return 'keep';
    await api('admin/subscription', { id, action }); toast('Feito');
  },
  async payout({ id, status }) {
    const body = { id, status };
    if (status === 'paid') body.receipt = prompt('Faça o PIX ou a transferência e informe o identificador do comprovante:');
    if (status === 'rejected') body.note = prompt('Motivo da recusa:');
    if (body.receipt === null || body.note === null) return 'keep';
    await api('admin/payout', body);
  },
};

export const adminForms = {
  async rate(v) { await api('admin/affiliate', { id: v.id, rate_bps: v.rate.trim() ? Math.round(num(v.rate) * 100) : null }); toast('Comissão salva'); },
  async gateway(v) {
    const pick = (prefix) => Object.entries(v).filter(([k]) => k.startsWith(prefix)).map(([k, value]) => [k.slice(2), value]);
    await api('admin/gateway', { id: v.id, enabled: !!v.enabled, default: !!v.default, methods: pick('m_').map(([k]) => k), credentials: Object.fromEntries(pick('c_')) });
    toast('Gateway salvo');
  },
  async plan(v) { await api('admin/plan', { id: v.id || null, name: v.name, price_cents: toCents(v.price), monthly_messages: Number(v.monthly_messages), cakto_offer_id: v.cakto_offer_id.trim(), active: !!v.active }); toast('Plano salvo'); },
  async campaign(v) { await api('admin/campaign', { name: v.name, rate_bps: Math.round(num(v.rate) * 100), starts_at: `${v.starts}T00:00:00-03:00`, ends_at: `${v.ends}T23:59:59-03:00` }); toast('Campanha criada'); },
  async rules(v) {
    const cents = ['min_payout_cents', 'payout_fee_cents', 'fixed_cost_cents'], pct = ['default_rate_bps', 'payout_fee_bps', 'gateway_fee_bps'], bools = ['payout_auto_approve', 'affiliate_auto_approve', 'block_same_ip'];
    const rules = { attribution: v.attribution, payout_days: v.payout_days.split(/[,\s]+/).filter(Boolean).map(Number) };
    for (const k of ['cookie_days', 'hold_days', 'grace_days', 'ai_cost_per_message_cents']) rules[k] = num(v[k]);
    for (const k of cents) rules[k] = toCents(v[k]);
    for (const k of pct) rules[k] = Math.round(num(v[k]) * 100);
    for (const k of bools) rules[k] = !!v[k];
    await api('admin/rules', { rules }); toast('Regras salvas');
  },
};
