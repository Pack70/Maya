import { test } from 'node:test';
import assert from 'node:assert/strict';
import { client, db, makeAdmin, sql, startApp } from './helpers.js';
import { hmacHex } from '../src/security.js';

const app = await startApp();
const orders = {}, subs = {}, calls = [];
let down = false;
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const u = new URL(input);
  if (u.hostname === '127.0.0.1') return realFetch(input, init);
  const path = u.pathname.replace('/public_api', ''), id = path.split('/')[2];
  calls.push(`${init.method ?? 'GET'} ${path}`);
  const json = (d, status = 200) => new Response(JSON.stringify(d), { status });
  if (path === '/token/') return json({ access_token: 'tk', expires_in: 36000 });
  if (down) return json({}, 500);
  if (path.startsWith('/offers/')) return json({ id, type: 'subscription', price: 49.9 });
  if (path.startsWith('/orders/')) return json(orders[id]);
  if (path.startsWith('/subscriptions/')) { if (path.endsWith('/cancel/')) subs[id].status = 'canceled'; return json(subs[id]); }
  throw new Error(`chamada inesperada ${u}`);
};
const admin = client(app.origin), aff = client(app.origin), customer = client(app.origin);
await makeAdmin('admin@maya.test', 'senha-admin-1');
const hook = async (orderId, secret = 'seg') => {
  const raw = JSON.stringify({ secret: 'seg', event: 'purchase_approved', data: { id: orderId } }), t = Math.floor(Date.now() / 1000);
  const r = await client(app.origin)('/webhooks/cakto', raw, { 'x-cakto-timestamp': String(t), 'x-cakto-signature': `v1=${hmacHex(secret, `${t}.${raw}`)}` });
  await settle();
  return r;
};
// a fila é processada depois da resposta
async function settle() {
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (sql('select count(*) from inbox where done_at is null and error is null') === '0') return;
  }
  throw new Error('fila não terminou');
}
const order = (id, sck, extra = {}) => (orders[id] = { id, status: 'paid', subscription: 'cs1', sck, offer: { id: 'of1' }, baseAmount: '49.90', discount: '0.00', paidAt: new Date().toISOString(), ...extra });
let sck;

await test('Cakto é o padrão e o checkout usa a oferta do plano', async () => {
  await admin('/api/login', { email: 'admin@maya.test', password: 'senha-admin-1' });
  assert.equal((await admin('/api/admin/gateway', { id: 'cakto', enabled: true, default: true, methods: ['credit_card'], credentials: { client_id: 'c', client_secret: 's', webhook_secret: 'seg' } })).status, 200);
  await aff('/api/register', { name: 'Ana', email: 'ana@x.com', password: 'senha-forte-1' });
  await aff('/api/affiliate/apply', {});
  await admin('/api/admin/affiliate', { id: sql('select id from affiliates'), status: 'approved' });
  await customer('/api/register', { name: 'Bia', email: 'bia@x.com', password: 'senha-forte-1', code: sql('select code from affiliates') });
  assert.equal((await customer('/api/subscribe', { plan_id: 1 })).status, 400);   // plano sem oferta
  await admin('/api/admin/plan', { id: 1, name: 'MAYA Pro', price_cents: 4990, monthly_messages: 1000, cakto_offer_id: 'of1', active: true });
  const url = new URL((await customer('/api/subscribe', { plan_id: 1 })).data.url);
  sck = url.searchParams.get('sck');
  assert.equal(url.origin + url.pathname, 'https://pay.cakto.com.br/of1');
  assert.equal(url.searchParams.get('email'), 'bia@x.com');
});
await test('oferta mais barata não libera o plano; assinatura errada é recusada', async () => {
  subs.cs1 = { id: 'cs1', status: 'active', orders: ['o1'] };
  order('o0', sck, { offer: { id: 'barata' }, baseAmount: '1.00' });
  assert.equal((await hook('o0')).status, 200);
  assert.equal((await hook('o0', 'errado')).status, 401);
  assert.equal(sql('select count(*) from payments'), '0');
});
await test('falha na API da Cakto fica na fila e é reprocessada', async () => {
  order('o1', sck); down = true;
  assert.equal((await hook('o1')).status, 200);
  assert.equal(sql('select count(*) from inbox where done_at is null'), '1');
  assert.ok(!sql('select string_agg(payload::text, \'\') from inbox').includes('secret'));
  down = false; sql('update inbox set next_at=now() where done_at is null');
  await app.server.listeners('request')[0].processInbox();
  assert.equal(sql("select status||'/'||provider_id from subscriptions where status='active'"), 'active/cs1');
  assert.equal(sql('select sum(amount_cents) from ledger'), '1497');
});
await test('renovação sem sck, repetição e estorno', async () => {
  order('o2', null); await hook('o2'); await hook('o2');
  assert.equal(sql('select sum(amount_cents) from ledger'), '2994');
  orders.o2.status = 'refunded'; await hook('o2');
  assert.equal(sql('select sum(amount_cents) from ledger'), '1497');
});
await test('cancelamento é enviado à Cakto', async () => {
  assert.equal((await customer('/api/subscription/cancel', {})).status, 200);
  assert.ok(calls.includes('POST /subscriptions/cs1/cancel/'));
});
app.stop();
