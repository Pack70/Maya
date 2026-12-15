import { test } from 'node:test';
import assert from 'node:assert/strict';
import { client, makeAdmin, sql, startApp } from './helpers.js';
import { hmacHex } from '../src/security.js';

const app = await startApp();
const remote = { refunded: 0, disputed: false, calls: [], meta: null };
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const u = new URL(input);
  if (u.hostname === '127.0.0.1') return realFetch(input, init);
  remote.calls.push(`${init.method ?? 'GET'} ${u.pathname}`);
  const json = (d) => new Response(JSON.stringify(d), { status: 200 });
  if (u.pathname === '/v1/checkout/sessions') { remote.meta = new URLSearchParams(init.body).get('subscription_data[metadata][maya_sub]'); return json({ url: 'https://stripe.test/c' }); }
  if (u.pathname === '/v1/invoices/in_1') return json({ id: 'in_1', status: 'paid', amount_paid: 4990, amount_due: 4990, parent: { subscription_details: { subscription: 'sub_1' } }, payments: { data: [{ payment: { payment_intent: 'pi_1' } }] }, status_transitions: { paid_at: Math.floor(Date.now() / 1000) } });
  if (u.pathname === '/v1/subscriptions/sub_1') return json({ id: 'sub_1', metadata: { maya_sub: remote.meta } });
  if (u.pathname === '/v1/payment_intents/pi_1') return json({ latest_charge: { id: 'ch_1', amount_refunded: remote.refunded, disputed: remote.disputed } });
  if (u.pathname === '/v1/invoice_payments') return json({ data: [{ invoice: 'in_1' }] });
  if (u.pathname === '/v1/disputes') return json({ data: [{ status: 'needs_response' }] });
  throw new Error(`chamada inesperada ${u}`);
};
const event = (type, object, age = 0) => {
  const raw = JSON.stringify({ type, data: { object } }), t = Math.floor(Date.now() / 1000) - age;
  return client(app.origin)('/webhooks/stripe', raw, { 'stripe-signature': `t=${t},v1=${hmacHex('whsec_s', `${t}.${raw}`)}` });
};
const admin = client(app.origin), customer = client(app.origin);
await makeAdmin('admin@maya.test', 'senha-admin-1');

await test('segundo gateway usa a mesma assinatura e o mesmo livro financeiro', async () => {
  await admin('/api/login', { email: 'admin@maya.test', password: 'senha-admin-1' });
  await admin('/api/admin/gateway', { id: 'stripe', enabled: true, default: true, methods: ['credit_card'], credentials: { secret_key: 'sk_test', webhook_secret: 'whsec_s' } });
  await customer('/api/register', { name: 'Caio', email: 'caio@x.com', password: 'senha-forte-1' });
  assert.equal((await customer('/api/subscribe', { plan_id: 1 })).data.url, 'https://stripe.test/c');
  assert.equal((await event('invoice.paid', { id: 'in_1' }, 900)).status, 401);   // aviso antigo (replay)
  assert.equal((await event('invoice.paid', { id: 'in_1' })).status, 200);
  assert.equal((await event('invoice.paid', { id: 'in_1' })).status, 200);
  assert.equal(sql('select count(*)||\'/\'||min(status) from payments'), '1/approved');
  assert.equal(sql('select status||\'/\'||provider_id from subscriptions'), 'active/sub_1');
});
await test('contestação é lida do estado atual da cobrança', async () => {
  remote.disputed = true;
  assert.equal((await event('charge.dispute.created', { payment_intent: 'pi_1' })).status, 200);
  assert.equal(sql('select status from payments'), 'charged_back');
});
await test('chat exige assinatura ativa e avisa quando a IA não está configurada', async () => {
  assert.equal((await customer('/api/chat', { message: 'oi' })).status, 503);
  const free = client(app.origin);
  await free('/api/register', { name: 'Duda', email: 'duda@x.com', password: 'senha-forte-1' });
  assert.equal((await free('/api/chat', { message: 'oi' })).status, 402);
});
app.stop();
