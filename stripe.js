import { hmacHex, sameHex } from '../security.js';

const API = 'https://api.stripe.com/v1';
async function st(creds, path, { method = 'GET', form, idem } = {}) {
  const res = await fetch(API + path, {
    method, signal: AbortSignal.timeout(15000),
    headers: {
      authorization: `Bearer ${creds.secret_key}`, 'stripe-version': '2025-03-31.basil',
      ...(form && { 'content-type': 'application/x-www-form-urlencoded' }), ...(idem && { 'idempotency-key': idem }),
    },
    body: form && new URLSearchParams(form).toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`stripe ${method} ${path}: ${res.status} ${data.error?.message ?? ''}`);
  return data;
}
const subOf = (inv) => inv.parent?.subscription_details?.subscription ?? inv.subscription;

// Lê a fatura e a cobrança no estado atual (estorno/contestação incluídos).
async function invoiceEvents(creds, invoiceId, failed = false) {
  const inv = await st(creds, `/invoices/${invoiceId}?expand[]=payments`);
  const providerId = subOf(inv);
  if (!providerId) return [];
  const sub = await st(creds, `/subscriptions/${providerId}`);
  const paid = inv.status === 'paid';
  let refunded = 0, status = paid ? 'approved' : failed ? 'rejected' : 'pending';
  const pi = inv.payments?.data?.map((p) => p.payment?.payment_intent).find(Boolean);
  if (paid && pi) {
    const intent = await st(creds, `/payment_intents/${pi.id ?? pi}?expand[]=latest_charge`);
    const ch = intent.latest_charge;
    refunded = ch?.amount_refunded ?? 0;
    if (ch?.disputed) {
      const disputes = await st(creds, `/disputes?charge=${ch.id}`);
      if (disputes.data?.some((d) => !['won', 'warning_closed'].includes(d.status))) status = 'charged_back';
    }
  }
  const amount = paid ? inv.amount_paid : inv.amount_due;
  if (!amount) return [];
  return [{
    type: 'payment', ref: { id: sub.metadata?.maya_sub, providerId }, providerPaymentId: inv.id, status,
    amountCents: amount, refundedCents: refunded,
    paidAt: inv.status_transitions?.paid_at ? new Date(inv.status_transitions.paid_at * 1000).toISOString() : undefined,
  }];
}
async function invoiceOfIntent(creds, pi) {
  if (!pi) return [];
  const found = await st(creds, `/invoice_payments?payment[type]=payment_intent&payment[payment_intent]=${pi}`);
  const inv = found.data?.[0]?.invoice;
  return inv ? invoiceEvents(creds, inv.id ?? inv) : [];
}

export default {
  name: 'Stripe (cartão de crédito)',
  methods: ['credit_card'],
  fields: ['secret_key', 'webhook_secret'],

  async checkout(creds, { sub, email, backUrl }) {
    const s = await st(creds, '/checkout/sessions', {
      method: 'POST', idem: sub.id,
      form: {
        mode: 'subscription', customer_email: email, client_reference_id: sub.id,
        'payment_method_types[0]': 'card', success_url: backUrl, cancel_url: backUrl,
        'line_items[0][quantity]': '1', 'line_items[0][price_data][currency]': 'brl',
        'line_items[0][price_data][unit_amount]': String(sub.price_cents),
        'line_items[0][price_data][recurring][interval]': 'month',
        'line_items[0][price_data][product_data][name]': sub.plan,
        'subscription_data[metadata][maya_sub]': sub.id,
      },
    });
    return { url: s.url };   // o id da assinatura chega no primeiro webhook
  },
  cancel: (creds, id) => st(creds, `/subscriptions/${id}`, { method: 'DELETE' }),
  suspend: (creds, id) => st(creds, `/subscriptions/${id}`, { method: 'POST', form: { 'pause_collection[behavior]': 'void' } }),

  verify(creds, { headers, raw }) {
    const items = String(headers['stripe-signature'] ?? '').split(',').map((s) => s.split('='));
    const t = items.find(([k]) => k === 't')?.[1];
    if (!creds.webhook_secret || !t || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
    const expected = hmacHex(creds.webhook_secret, `${t}.${raw}`);
    return items.some(([k, v]) => k === 'v1' && sameHex(expected, v));
  },

  async events(creds, { body }) {
    const o = body.data?.object ?? {};
    switch (body.type) {
      case 'invoice.paid': return invoiceEvents(creds, o.id);
      case 'invoice.payment_failed': return invoiceEvents(creds, o.id, true);
      case 'charge.refunded':
      case 'charge.dispute.created':
      case 'charge.dispute.closed': return invoiceOfIntent(creds, o.payment_intent);
      case 'customer.subscription.deleted':
        return [{ type: 'subscription', ref: { id: o.metadata?.maya_sub, providerId: o.id }, status: 'canceled' }];
      default: return [];
    }
  },

  async sync(creds, providerId) {
    const list = await st(creds, `/invoices?subscription=${providerId}&limit=24`);
    return (await Promise.all(list.data.map((i) => invoiceEvents(creds, i.id)))).flat();
  },
};
