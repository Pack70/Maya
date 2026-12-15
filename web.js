import { adminPage, adminActions, adminForms } from './admin.js';

export const $ = (s, el = document) => el.querySelector(s);
export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export const money = (c) => (Number(c ?? 0) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
export const date = (d) => (d ? new Date(String(d).length === 10 ? `${d}T12:00:00` : d).toLocaleDateString('pt-BR') : '—');
export const toCents = (v) => Math.round(Number(String(v).trim().replace(/\./g, '').replace(',', '.')) * 100);
const NAMES = { pending: 'pendente', active: 'ativa', past_due: 'em atraso', suspended: 'suspensa', canceled: 'cancelada', approved: 'aprovado', rejected: 'recusado',
  refunded: 'estornado', charged_back: 'contestado', requested: 'solicitado', paid: 'pago', blocked: 'bloqueado', commission: 'comissão', reversal: 'reversão',
  restore: 'restituição', payout: 'saque', payout_return: 'saque devolvido' };
export const tag = (s) => `<span class="tag ${['active', 'approved', 'paid', 'commission'].includes(s) ? 'good' : ['pending', 'requested', 'past_due'].includes(s) ? 'warn' : ['rejected', 'blocked', 'charged_back', 'reversal'].includes(s) ? 'bad' : ''}">${esc(NAMES[s] ?? s)}</span>`;
export const stat = (label, value, hi) => `<div class="card stat ${hi ? 'hi' : ''}"><span>${label}</span><b class="big">${value}</b></div>`;
export const table = (heads, rows, empty = 'Nada por aqui ainda.') => rows.length
  ? `<div class="scroll"><table><tr>${heads.map((h) => `<th>${h}</th>`).join('')}</tr>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</table></div>`
  : `<div class="card muted">${empty}</div>`;

export async function api(path, body) {
  const res = await fetch(`/api/${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Não foi possível concluir.');
  return data;
}
let toastTimer;
export function toast(msg, bad) {
  const t = $('#toast'); t.textContent = msg; t.className = `show ${bad ? 'bad' : ''}`;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.className = ''), 4500);
}

let state = {};
const METHODS = { credit_card: 'cartão de crédito', account_money: 'saldo Mercado Pago', pix: 'PIX' };
const GATEWAY_NAMES = { cakto: 'Cakto', mercadopago: 'Mercado Pago', stripe: 'Stripe' };
const plans = () => `<div class="grid wide">${state.plans.map((p) => `
  <form class="card" data-form="subscribe"><h3>${esc(p.name)}</h3><div><b class="big price">${money(p.price_cents)}</b> <span class="muted">por mês</span></div>
  <p class="muted">${p.monthly_messages.toLocaleString('pt-BR')} mensagens com a assistente. Cancele quando quiser.</p>
  <input type="hidden" name="plan_id" value="${p.id}">
  ${state.gateways.length > 1 ? `<label>Pagar com<select name="gateway">${state.gateways.map((g) => `<option value="${g.id}">${GATEWAY_NAMES[g.id]}${g.methods.length ? ` (${g.methods.map((m) => METHODS[m]).join(', ')})` : ''}</option>`).join('')}</select></label>` : ''}
  <button ${state.user && !state.gateways.length ? 'disabled' : ''}>${state.user ? (state.gateways.length ? 'Assinar' : 'Pagamentos em breve') : 'Criar conta para assinar'}</button></form>`).join('')}</div>`;

const authForm = (signup) => `<div class="narrow"><h1>${signup ? 'Criar conta' : 'Entrar'}</h1>
  <form class="card" data-form="${signup ? 'register' : 'login'}">
  ${signup ? '<label>Nome<input name="name" required autocomplete="name"></label>' : ''}
  <label>E-mail<input name="email" type="email" required autocomplete="email"></label>
  <label>Senha<input name="password" type="password" required minlength="8" autocomplete="${signup ? 'new-password' : 'current-password'}"></label>
  ${signup ? '<label>Código de indicação (opcional)<input name="code" maxlength="16"></label>' : ''}
  <button>${signup ? 'Criar conta' : 'Entrar'}</button></form>
  <p class="muted" style="margin-top:12px">${signup ? 'Já tem conta? <a href="#/entrar">Entrar</a>' : 'Novo por aqui? <a href="#/criar">Criar conta</a>'}</p></div>`;

const pages = {
  '': () => `<h1>Sua assistente de IA,<br>pronta quando você precisar.</h1><p class="muted">Escreva, planeje e tire dúvidas conversando com a MAYA.</p><h2>Planos</h2>${plans()}`,
  entrar: () => authForm(false),
  criar: () => authForm(true),

  async chat() {
    if (!state.user.access) return `<h1>Conversar</h1><p class="muted">Assine um plano para liberar a assistente. Se você acabou de pagar, a confirmação pode levar alguns instantes.</p><h2>Planos</h2>${plans()}`;
    const c = await api('chat');
    return `<div class="row" style="justify-content:space-between"><h1>Conversar</h1><span class="muted">${c.used} de ${c.limit} mensagens no mês</span></div>
      <div class="chat" id="log">${c.history.map((m) => `<div class="msg ${m.role}">${esc(m.content)}</div>`).join('') || '<p class="muted">Pergunte qualquer coisa para começar.</p>'}</div>
      <form data-form="chat" class="row"><input name="message" required maxlength="4000" placeholder="Escreva sua mensagem" autocomplete="off" aria-label="Mensagem"><button>Enviar</button></form>`;
  },

  assinatura() {
    const s = state.user.subscription;
    const live = s && ['active', 'past_due', 'suspended'].includes(s.status);
    return `<h1>Assinatura</h1>${s ? `<div class="card"><h3>${esc(s.plan)} · ${money(s.price_cents)}/mês ${tag(s.status)}</h3>
      <p class="muted">${s.status === 'pending' ? 'Aguardando a confirmação do pagamento pelo gateway.' : `Acesso pago até ${date(s.period_end)}.`}</p>
      ${s.status !== 'canceled' ? '<p style="margin-top:12px"><button class="danger" data-act="cancel">Cancelar assinatura</button></p>' : ''}</div>` : '<p class="muted">Você ainda não assina a MAYA.</p>'}
      ${live ? '' : `<h2>Planos</h2>${plans()}`}`;
  },

  async afiliado() {
    const a = state.user.affiliate;
    if (!a) return `<h1>Indique a MAYA e receba todo mês</h1><p class="muted">Você ganha uma porcentagem de cada mensalidade paga por quem assinar pelo seu link.</p><p style="margin-top:16px"><button data-act="apply">Quero ser afiliado</button></p>`;
    if (a.status !== 'approved') return `<h1>Afiliados</h1><div class="card">${{ pending: 'Seu cadastro está em análise.', rejected: 'Seu cadastro não foi aprovado.', blocked: 'Seu cadastro está bloqueado. Fale com o suporte.' }[a.status]}</div>`;
    const d = await api('affiliate'), b = d.balance, m = d.method?.data ?? {};
    return `<h1>Painel do afiliado</h1><p class="muted">Comissão de ${d.rate_bps / 100}% sobre cada mensalidade paga.</p>
      <div class="card row" style="margin-top:14px"><input readonly id="link" value="${esc(d.link)}" aria-label="Seu link"><button data-act="copy">Copiar link</button><span class="muted">Código ${esc(d.code)}</span></div>
      <h2>Carteira</h2><div class="grid">${stat('Disponível', money(b.available), true)}${stat(`Pendente (libera em ${d.hold_days} dias)`, money(b.pending))}${stat('Total já recebido', money(b.received))}${stat('Próximo pagamento', date(d.next_payment))}</div>
      <h2>Resultados</h2><div class="grid">${stat('Cliques', d.clicks)}${stat('Pessoas indicadas', d.referred)}${stat('Assinantes ativos', d.active)}${stat('Vendas pagas', d.sales)}${stat('Conversão em assinantes', `${String(d.conversion).replace('.', ',')}%`)}${stat('Comissões acumuladas', money(b.earned))}</div>
      <h2>Saque</h2><div class="grid wide">
      <form class="card" data-form="method"><h3>Como receber</h3><label>Forma<select name="type" data-change="method"><option value="pix">PIX</option><option value="bank" ${d.method?.type === 'bank' ? 'selected' : ''}>Transferência bancária</option></select></label>
        <label data-only="pix">Chave PIX<input name="key" value="${esc(m.key)}"></label>
        ${[['bank', 'Banco'], ['agency', 'Agência'], ['account', 'Conta'], ['document', 'CPF/CNPJ']].map(([n, l]) => `<label data-only="bank">${l}<input name="${n}" value="${esc(m[n])}"></label>`).join('')}
        <label>Nome do titular<input name="holder" required value="${esc(m.holder)}"></label><button>Salvar</button></form>
      <form class="card" data-form="payout"><h3>Solicitar saque</h3><p class="muted">Mínimo de ${money(d.min_payout_cents)}${d.fee_cents || d.fee_bps ? `. Taxa: ${money(d.fee_cents)} + ${d.fee_bps / 100}%` : ''}.</p>
        <input type="hidden" name="request_key" value="${crypto.randomUUID()}"><label>Valor (R$)<input name="amount" required inputmode="decimal" placeholder="0,00"></label>
        <button ${b.available >= d.min_payout_cents && d.method ? '' : 'disabled'}>Solicitar</button></form></div>
      <h2>Saques e pagamentos</h2>${table(['Pedido', 'Valor', 'Taxa', 'Status', 'Pago em', 'Comprovante'], d.payouts.map((p) => [date(p.created_at), money(p.amount_cents), money(p.fee_cents), tag(p.status), date(p.paid_at), esc(p.receipt ?? p.note ?? '—')]))}
      <h2>Extrato</h2>${table(['Data', 'Lançamento', 'Valor', 'Libera em'], d.ledger.map((l) => [date(l.created_at), tag(l.type), money(l.amount_cents), date(l.available_at)]))}`;
  },
};

const forms = {
  async register(v) { await api('register', v); location.hash = '#/assinatura'; },
  async login(v) { await api('login', v); location.hash = '#/'; },
  async subscribe(v) { if (!state.user) return void (location.hash = '#/criar'); location.href = (await api('subscribe', v)).url; },
  async chat(v, form) {
    const log = $('#log'); log.insertAdjacentHTML('beforeend', `<div class="msg user">${esc(v.message)}</div>`); form.reset();
    try { const { answer } = await api('chat', v); log.insertAdjacentHTML('beforeend', `<div class="msg">${esc(answer)}</div>`); }
    catch (e) { log.lastElementChild.remove(); form.elements.message.value = v.message; throw e; }
    return 'keep';
  },
  async method(v) { await api('affiliate/method', v); toast('Dados salvos'); },
  async payout(v) { await api('affiliate/payout', { amount_cents: toCents(v.amount), request_key: v.request_key }); toast('Saque solicitado'); },
  ...adminForms,
};
const actions = {
  async logout() { await api('logout', {}); location.hash = '#/'; },
  async cancel() { if (!confirm('Cancelar a assinatura? O acesso continua até o fim do período pago.')) return 'keep'; await api('subscription/cancel', {}); toast('Assinatura cancelada'); },
  async apply() { await api('affiliate/apply', {}); },
  async copy() { await navigator.clipboard.writeText($('#link').value); toast('Link copiado'); return 'keep'; },
  ...adminActions,
};

function toggleMethod() {
  const sel = $('[data-change=method]'); if (!sel) return;
  document.querySelectorAll('[data-only]').forEach((l) => (l.hidden = l.dataset.only !== sel.value));
}

let turn = 0;
export async function render() {
  const mine = ++turn;
  try {
    const me = await api('me'); state = me;
    const [page = '', sub] = location.hash.replace(/^#\/?/, '').split('/');
    const u = me.user;
    const links = [['', 'Planos'], ...(u ? [['chat', 'Conversar'], ['assinatura', 'Assinatura'], ['afiliado', 'Afiliados'], ...(u.role === 'admin' ? [['admin', 'Administração']] : [])] : [['entrar', 'Entrar'], ['criar', 'Criar conta']])];
    $('#nav').innerHTML = links.map(([h, l]) => `<a href="#/${h}" ${h === page ? 'aria-current="page"' : ''}>${l}</a>`).join('') + (u ? '<button data-act="logout">Sair</button>' : '');
    let html;
    if (['chat', 'assinatura', 'afiliado', 'admin'].includes(page) && !u) html = authForm(false);
    else if (page === 'admin') html = u.role === 'admin' ? await adminPage(sub) : '<p>Acesso restrito.</p>';
    else html = await (pages[page] ?? pages[''])();
    if (mine !== turn) return;
    $('#main').innerHTML = html; toggleMethod();
    const log = $('#log'); if (log) log.lastElementChild?.scrollIntoView({ block: 'nearest' });
  } catch (e) { $('#main').innerHTML = `<div class="card">${esc(e.message)}</div>`; }
}

document.addEventListener('submit', async (ev) => {
  const form = ev.target.closest('[data-form]'); if (!form) return;
  ev.preventDefault();
  const button = ev.submitter ?? $('button', form); if (button) button.disabled = true;
  try { if (await forms[form.dataset.form](Object.fromEntries(new FormData(form)), form) !== 'keep') await render(); }
  catch (e) { toast(e.message, true); }
  finally { if (button) button.disabled = false; }
});
document.addEventListener('click', async (ev) => {
  const el = ev.target.closest('[data-act]'); if (!el) return;
  try { if (await actions[el.dataset.act](el.dataset) !== 'keep') await render(); } catch (e) { toast(e.message, true); }
});
document.addEventListener('change', (ev) => { if (ev.target.dataset.change === 'method') toggleMethod(); });
addEventListener('hashchange', render);
render();
