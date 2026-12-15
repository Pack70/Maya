import { test } from 'node:test';
import assert from 'node:assert/strict';
import { client, db, makeAdmin, sql, startApp } from './helpers.js';
import { hmacHex } from '../src/security.js';

const app = await startApp();

// Respostas simuladas das APIs dos gateways (apenas nos testes).
const remote = { payments: {}, invoices: {}, preapprovals: {}, calls: [] };
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const u = new URL(input);
  if (u.hostname === '127.0.0.1') return realFetch(input, init);
  remote.calls.push(`${init.method ?? 'GET'} ${u.pathname}`);
  const json = (d) => new Response(JSON.stringify(d), { status: 200 });
  const id = u.pathname.split('/').at(-1);
  if (u.pathname === '/preapproval') { const p = `pre_${Object.keys(remote.preapprovals).length + 1}`; remote.preapprovals[p] = { id: p, status: 'pending' }; return json({ id: p, init_point: 'https://mp.test/checkout' }); }
  if (u.pathname.startsWith('/preapproval/')) { if (init.method === 'PUT') Object.assign(remote.preapprovals[id], JSON.parse(init.body)); return json(remote.preapprovals[id]); }
  if (u.pathname === '/authorized_payments/search') return json({ results: Object.values(remote.invoices).filter((i) => String(i.payment.id) === u.searchParams.get('payment_id') || i.preapproval_id === u.searchParams.get('preapproval_id')) });
  if (u.pathname.startsWith('/authorized_payments/')) return json(remote.invoices[id]);
  if (u.pathname.startsWith('/v1/payments/')) return json(remote.payments[id]);
  throw new Error(`chamada inesperada ${u}`);
};

const admin = client(app.origin), aff = client(app.origin), customer = client(app.origin);
await makeAdmin('admin@maya.test', 'senha-admin-1');
const ok = async (p) => { const r = await p; assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data; };
const overview = () => ok(admin('/api/admin/overview'));
const dash = () => ok(aff('/api/affiliate'));

let n = 0;
const hook = async (topic, id, { secret = 'whsec' } = {}) => {
  const ts = Date.now(), rid = `req${++n}`;
  const v1 = hmacHex(secret, `id:${id};request-id:${rid};ts:${ts};`);
  return client(app.origin)(`/webhooks/mercadopago?data.id=${id}&type=${topic}`, { type: topic, data: { id } }, { 'x-signature': `ts=${ts},v1=${v1}`, 'x-request-id': rid });
};
const charge = (inv, pre, pay, extra = {}) => {
  remote.invoices[inv] = { id: inv, preapproval_id: pre, payment: { id: pay } };
  remote.payments[pay] = { id: pay, status: 'approved', transaction_amount: 49.9, transaction_amount_refunded: 0, date_approved: new Date().toISOString(), ...extra };
};

await test('admin configura o gateway; credenciais ficam cifradas', async () => {
  await ok(admin('/api/login', { email: 'admin@maya.test', password: 'senha-admin-1' }));
  const bad = await admin('/api/admin/gateway', { id: 'mercadopago', enabled: true });
  assert.equal(bad.status, 400);
  await ok(admin('/api/admin/gateway', { id: 'mercadopago', enabled: true, default: true, methods: ['credit_card'], credentials: { access_token: 'TEST-token', webhook_secret: 'whsec' } }));
  assert.ok(!sql("select credentials from gateways where id='mercadopago'").includes('TEST-token'));
  assert.ok(!JSON.stringify(await ok(admin('/api/admin/gateways'))).includes('TEST-token'));
});

await test('afiliado precisa de aprovação e o clique gera indicação', async () => {
  await ok(aff('/api/register', { name: 'Ana', email: 'ana@x.com', password: 'senha-forte-1' }));
  assert.equal((await aff('/api/admin/overview')).status, 403);
  await ok(aff('/api/affiliate/apply', {}));
  assert.equal((await aff('/api/affiliate')).status, 400);
  const [row] = await ok(admin('/api/admin/list?kind=affiliates'));
  await ok(admin('/api/admin/affiliate', { id: row.id, status: 'approved' }));
  const { code } = await dash();
  const r = await customer(`/r/${code}`);
  assert.equal(r.status, 302);
  await ok(customer('/api/register', { name: 'Bia', email: 'bia@x.com', password: 'senha-forte-1' }));
  assert.equal((await dash()).referred, 1);
});

await test('autoindicação é bloqueada', async () => {
  const { code } = await dash();
  const self = client(app.origin);
  await self('/api/register', { name: 'Ana 2', email: 'ana+2@x.com', password: 'senha-forte-1', code });
  assert.equal(sql("select status from referrals r join users u on u.id=r.customer_id where u.email='ana+2@x.com'"), 'blocked');
});

let sub;
await test('checkout cria assinatura pendente, sem comissão nem acesso', async () => {
  assert.equal((await ok(customer('/api/subscribe', { plan_id: 1 }))).url, 'https://mp.test/checkout');
  const me = (await ok(customer('/api/me'))).user;
  sub = me.subscription;
  assert.equal(sub.status, 'pending'); assert.equal(me.access, false);
  assert.equal((await dash()).balance.pending, 0);
});

await test('webhook com assinatura errada é recusado', async () => {
  charge('inv1', sub.provider_id, 1001);
  assert.equal((await hook('subscription_authorized_payment', 'inv1', { secret: 'outra' })).status, 401);
  assert.equal(sql('select count(*) from payments'), '0');
});

await test('pagamento aprovado gera R$ 14,97 uma única vez, mesmo repetido e em paralelo', async () => {
  const all = await Promise.all([1, 2, 3, 4].map(() => hook('subscription_authorized_payment', 'inv1')));
  for (const r of all) assert.ok([200, 500].includes(r.status));
  await ok(hook('subscription_authorized_payment', 'inv1'));
  assert.equal(sql('select count(*) from payments'), '1');
  const d = await dash();
  assert.deepEqual([d.balance.pending, d.balance.available, d.active, d.sales, d.conversion], [1497, 0, 1, 1, 100]);
  assert.equal((await ok(customer('/api/me'))).user.access, true);
});

await test('renovação gera nova comissão', async () => {
  charge('inv2', sub.provider_id, 1002);
  await ok(hook('subscription_authorized_payment', 'inv2'));
  assert.equal((await dash()).balance.pending, 2994);
});

await test('comissão pendente não pode ser sacada', async () => {
  await ok(aff('/api/affiliate/method', { type: 'pix', key: 'ana@x.com', holder: 'Ana' }));
  await ok(admin('/api/admin/rules', { rules: { min_payout_cents: 1000 } }));
  const r = await aff('/api/affiliate/payout', { amount_cents: 1497, request_key: 'k0' });
  assert.equal(r.status, 400); assert.match(r.data.error, /insuficiente/);
});

await test('estorno parcial e total revertem na proporção, sem repetir', async () => {
  Object.assign(remote.payments[1002], { transaction_amount_refunded: 24.95 });
  await ok(hook('payment', '1002')); await ok(hook('payment', '1002'));
  assert.equal((await dash()).balance.pending, 1497 + 749);
  Object.assign(remote.payments[1002], { status: 'refunded', transaction_amount_refunded: 49.9 });
  await ok(hook('payment', '1002'));
  assert.equal((await dash()).balance.pending, 1497);
});

await test('a razão não pode ser alterada nem apagada', () => {
  assert.throws(() => sql('update ledger set amount_cents=999999'), /imutável/);
  assert.throws(() => sql('delete from ledger'), /imutável/);
});

await test('saque: liberado após o prazo, sem gasto duplo, com estados controlados', async () => {
  // prazo zero só para novas cobranças
  await ok(admin('/api/admin/rules', { rules: { hold_days: 0, payout_fee_cents: 100 } }));
  charge('inv3', sub.provider_id, 1003);
  await ok(hook('subscription_authorized_payment', 'inv3'));
  assert.equal((await dash()).balance.available, 1497);
  const results = await Promise.all(['a', 'b', 'c'].map((k) => aff('/api/affiliate/payout', { amount_cents: 1497, request_key: k })));
  assert.equal(results.filter((r) => r.status === 200).length, 1);
  const [po] = await ok(admin('/api/admin/list?kind=payouts'));
  assert.equal(po.fee_cents, 100);
  assert.equal((await admin('/api/admin/payout', { id: po.id, status: 'paid', receipt: 'x' })).status, 400);
  await ok(admin('/api/admin/payout', { id: po.id, status: 'approved' }));
  assert.equal((await admin('/api/admin/payout', { id: po.id, status: 'paid' })).status, 400);
  await ok(admin('/api/admin/payout', { id: po.id, status: 'paid', receipt: 'E123' }));
  const d = await dash();
  assert.deepEqual([d.balance.available, d.balance.received], [0, 1397]);
});

await test('contestação depois do saque deixa saldo negativo; recusa devolve o valor', async () => {
  Object.assign(remote.payments[1003], { status: 'charged_back' });
  await ok(hook('payment', '1003'));
  assert.equal((await dash()).balance.available, -1497);
  Object.assign(remote.payments[1003], { status: 'approved' });   // contestação vencida
  await ok(hook('payment', '1003'));
  assert.equal((await dash()).balance.available, 0);
});

await test('recusa marca atraso; cancelamento encerra no gateway e mantém o período pago', async () => {
  charge('inv4', sub.provider_id, 1004, { status: 'rejected' });
  await ok(hook('subscription_authorized_payment', 'inv4'));
  assert.equal((await ok(customer('/api/me'))).user.subscription.status, 'past_due');
  await ok(customer('/api/subscription/cancel', {}));
  assert.equal(remote.preapprovals[sub.provider_id].status, 'cancelled');
  const me = (await ok(customer('/api/me'))).user;
  assert.equal(me.subscription.status, 'canceled'); assert.equal(me.access, true);
});

await test('proteções de origem, métricas e listas', async () => {
  assert.equal((await admin('/api/admin/rules', { rules: {} }, { origin: 'https://mal.test' })).status, 403);
  const o = await overview();
  assert.equal(o.revenue, 9980); assert.equal(o.commissions_month, 2994); assert.equal(o.active, 0); assert.equal(o.new, 1); assert.equal(o.canceled, 1);
  for (const kind of ['referrals', 'commissions', 'payments', 'subscriptions', 'plans', 'campaigns', 'audit']) await ok(admin(`/api/admin/list?kind=${kind}`));
  assert.equal((await client(app.origin)('/api/admin/overview')).status, 401);
});
app.stop();
