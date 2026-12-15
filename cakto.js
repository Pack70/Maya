// Cakto: a oferta de assinatura é criada no painel da Cakto e o ID dela é informado em cada plano da MAYA.
import { createHash } from 'node:crypto';
import { UserError } from '../db.js';
import { hmacHex, sameHex } from '../security.js';

const API = 'https://api.cakto.com.br/public_api';
const tokens = new Map();
async function accessToken(creds) {
  const key = createHash('sha256').update(`${creds.client_id}:${creds.client_secret}`).digest('hex');
  const cached = tokens.get(key);
  if (cached && cached.until > Date.now()) return cached.token;
  const res = await fetch(`${API}/token/`, {
    method: 'POST', signal: AbortSignal.timeout(10000), headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: creds.client_id, client_secret: creds.client_secret }).toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) throw new Error(`cakto: autenticação falhou (${res.status})`);
  tokens.set(key, { token: data.access_token, until: Date.now() + (data.expires_in - 300) * 1000 });
  return data.access_token;
}
async function ck(creds, path, method = 'GET') {
  const res = await fetch(API + path, {
    method, signal: AbortSignal.timeout(10000), headers: { authorization: `Bearer ${await accessToken(creds)}` },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`cakto ${method} ${path}: ${res.status} ${data.detail ?? ''}`);
  return data;
}
const enc = encodeURIComponent;
const idOf = (v) => (v && typeof v === 'object' ? v.id : v) || undefined;
const cents = (v) => Math.round(Number(v ?? 0) * 100);
const STATUS = { paid: 'approved', refund_requested: 'approved', refunded: 'refunded', chargedback: 'charged_back',
  prechargeback: 'charged_back', in_protest: 'charged_back', MED: 'charged_back', refused: 'rejected' };
const SUB_STATUS = { canceled: 'canceled', expired: 'canceled', inactive: 'canceled', paused: 'suspended', late: 'past_due' };

// Sempre relê o pedido e a assinatura na API: o corpo do aviso serve só para saber o que consultar.
async function orderEvents(creds, orderId, callback) {
  const o = await ck(creds, `/orders/${enc(orderId)}/`);
  const providerId = idOf(o.subscription);
  const ref = { id: o.sck || callback || undefined, providerId };
  const events = [];
  const amount = cents(o.baseAmount) - cents(o.discount);   // sem juros de parcelamento pagos pelo cliente
  if (amount > 0) events.push({
    type: 'payment', ref, providerPaymentId: String(o.id), status: STATUS[o.status] ?? 'pending',
    amountCents: amount, refundedCents: 0, paidAt: o.paidAt ?? undefined, offerId: idOf(o.offer),
  });
  if (providerId) {
    const s = await ck(creds, `/subscriptions/${enc(providerId)}/`);
    if (SUB_STATUS[s.status]) events.push({ type: 'subscription', ref, status: SUB_STATUS[s.status] });
  }
  return events;
}

export default {
  name: 'Cakto',
  methods: ['credit_card', 'pix'],
  fields: ['client_id', 'client_secret', 'webhook_secret'],
  ackFirst: true,   // a Cakto não reenvia após resposta de erro: guardamos o aviso e processamos depois

  async checkout(creds, { sub, email, name }) {
    const offer = await ck(creds, `/offers/${enc(sub.offer_id)}/`);
    if (offer.type !== 'subscription' || cents(offer.price) !== sub.price_cents) {
      console.error('cakto: a oferta do plano precisa ser de assinatura e ter o mesmo preço', sub.offer_id);
      throw new UserError('Plano indisponível no momento. Avise o suporte.', 503);
    }
    const url = new URL(`https://pay.cakto.com.br/${enc(sub.offer_id)}`);
    url.search = new URLSearchParams({ email, confirmEmail: email, name: name ?? '', sck: sub.id, callback: sub.id }).toString();
    return { url: url.href };   // o id da assinatura chega no primeiro pedido pago
  },
  cancel: (creds, id) => ck(creds, `/subscriptions/${enc(id)}/cancel/`, 'POST'),
  suspend: (creds, id) => ck(creds, `/subscriptions/${enc(id)}/pause/`, 'POST'),

  verify(creds, { headers, raw }) {
    const t = headers['x-cakto-timestamp'];
    if (!creds.webhook_secret || !t || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
    return sameHex(`v1=${hmacHex(creds.webhook_secret, `${t}.${raw}`)}`, headers['x-cakto-signature'] ?? '');
  },

  async events(creds, { body }) {
    const items = (Array.isArray(body.data) ? body.data : [body.data]).filter((d) => d?.id);
    const out = [];
    for (const d of items) out.push(...await orderEvents(creds, d.id, d.callback));
    return out;
  },

  async sync(creds, providerId) {
    const s = await ck(creds, `/subscriptions/${enc(providerId)}/`);
    const out = [];
    for (const o of (s.orders ?? []).slice(-24)) out.push(...await orderEvents(creds, idOf(o)));
    return out;
  },
};
