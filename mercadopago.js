import { hmacHex, sameHex } from '../security.js';

const API = 'https://api.mercadopago.com';
async function mp(creds, path, { method = 'GET', body, idem } = {}) {
  const res = await fetch(API + path, {
    method, signal: AbortSignal.timeout(15000),
    headers: { authorization: `Bearer ${creds.access_token}`, 'content-type': 'application/json', ...(idem && { 'x-idempotency-key': idem }) },
    body: body && JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`mercadopago ${method} ${path}: ${res.status} ${data.message ?? ''}`);
  return data;
}
const cents = (v) => Math.round(Number(v) * 100);
const PAY = { approved: 'approved', rejected: 'rejected', cancelled: 'rejected', refunded: 'refunded', charged_back: 'charged_back', in_mediation: 'charged_back' };

// Estado atual de uma cobrança da assinatura: a fatura (authorized_payment) e o pagamento real.
async function charge(creds, invoice) {
  if (!invoice.payment?.id) return null;
  const pay = await mp(creds, `/v1/payments/${invoice.payment.id}`);
  return payment(pay, { providerId: invoice.preapproval_id });
}
const payment = (pay, ref) => ({
  type: 'payment', ref, providerPaymentId: String(pay.id),
  status: PAY[pay.status] ?? 'pending', amountCents: cents(pay.transaction_amount),
  refundedCents: cents(pay.transaction_amount_refunded ?? 0), paidAt: pay.date_approved ?? undefined,
});
const subscription = (p) => {
  const status = { cancelled: 'canceled', paused: 'suspended' }[p.status];
  return status ? [{ type: 'subscription', ref: { providerId: p.id }, status }] : [];
};

export default {
  name: 'Mercado Pago',
  methods: ['credit_card', 'account_money'],
  fields: ['access_token', 'webhook_secret'],

  async checkout(creds, { sub, email, backUrl }) {
    const data = await mp(creds, '/preapproval', {
      method: 'POST', idem: sub.id,
      body: {
        reason: sub.plan, external_reference: sub.id, payer_email: email, back_url: backUrl, status: 'pending',
        auto_recurring: { frequency: 1, frequency_type: 'months', transaction_amount: sub.price_cents / 100, currency_id: 'BRL' },
      },
    });
    return { providerId: data.id, url: data.init_point };
  },
  cancel: (creds, id) => mp(creds, `/preapproval/${id}`, { method: 'PUT', body: { status: 'cancelled' } }),
  suspend: (creds, id) => mp(creds, `/preapproval/${id}`, { method: 'PUT', body: { status: 'paused' } }),

  verify(creds, { headers, query }) {
    const parts = Object.fromEntries(String(headers['x-signature'] ?? '').split(',').map((s) => s.trim().split('=')));
    if (!creds.webhook_secret || !parts.ts || !parts.v1) return false;
    const id = String(query['data.id'] ?? '').toLowerCase();
    const manifest = (id ? `id:${id};` : '') + (headers['x-request-id'] ? `request-id:${headers['x-request-id']};` : '') + `ts:${parts.ts};`;
    return sameHex(hmacHex(creds.webhook_secret, manifest), parts.v1);
  },

  async events(creds, { query, body }) {
    const topic = body.type ?? query.type ?? query.topic;
    const id = encodeURIComponent(query['data.id'] ?? '');   // o id assinado é o da URL
    if (!id) return [];
    if (topic === 'subscription_preapproval') return subscription(await mp(creds, `/preapproval/${id}`));
    if (topic === 'subscription_authorized_payment') {
      const ev = await charge(creds, await mp(creds, `/authorized_payments/${id}`));
      return ev ? [ev] : [];
    }
    if (topic === 'payment') {   // estornos e contestações chegam aqui
      const pay = await mp(creds, `/v1/payments/${id}`);
      return [payment(pay, { paymentId: String(pay.id) })];
    }
    return [];
  },

  async sync(creds, providerId) {
    const found = await mp(creds, `/authorized_payments/search?preapproval_id=${encodeURIComponent(providerId)}`);
    const events = await Promise.all((found.results ?? []).map((i) => charge(creds, i)));
    return [...events.filter(Boolean), ...subscription(await mp(creds, `/preapproval/${encodeURIComponent(providerId)}`))];
  },
};
