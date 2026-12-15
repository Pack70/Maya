import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { UserError } from './db.js';
import { GATEWAYS } from './gateways/index.js';
import { checkPassword, decrypt, emailKey, encrypt, hashPassword, sha, token } from './security.js';

const TYPES = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', svg: 'image/svg+xml' };
const FILES = new Set(['index.html', 'app.js', 'admin.js', 'style.css']);

export function createApp({ db, config }) {
  const secure = config.appUrl.startsWith('https:');
  const hits = new Map();
  const limit = (key, max, ms = 60000) => {
    const now = Date.now(), h = hits.get(key);
    if (hits.size > 20000) hits.clear();
    if (!h || h.until < now) return void hits.set(key, { n: 1, until: now + ms });
    if (++h.n > max) throw new UserError('Muitas tentativas. Aguarde um instante.', 429);
  };
  const cookie = (name, value, days) => `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${days * 86400}${secure ? '; Secure' : ''}`;
  const creds = (encrypted) => decrypt(config.secret, encrypted);
  const str = (v, label, max = 200) => {
    if (typeof v !== 'string' || !v.trim() || v.length > max) throw new UserError(`Preencha: ${label}`);
    return v.trim();
  };

  // Aplica no banco os eventos já normalizados por um gateway.
  async function applyEvents(gateway, events) {
    for (const e of events) {
      let sub = /^[0-9a-f-]{36}$/.test(e.ref.id ?? '') ? await db('sub_get', { id: e.ref.id }) : null;
      if (!sub && e.ref.providerId) sub = await db('sub_get', { gateway, provider_id: e.ref.providerId });
      if (!sub && e.ref.paymentId) sub = await db('sub_get', { gateway, payment_id: e.ref.paymentId });
      if (!sub || sub.gateway !== gateway) continue;    // cobrança que não é da MAYA
      // uma assinatura só se vincula a uma cobrança recorrente, e da oferta certa
      if (e.ref.providerId && sub.provider_id && e.ref.providerId !== sub.provider_id) continue;
      if (sub.offer_id && !sub.provider_id && e.offerId && e.offerId !== sub.offer_id) { console.error('oferta diferente do plano', sub.id); continue; }
      if (e.ref.providerId && (e.type === 'subscription' ? sub.provider_id : e.status === 'approved')) await db('sub_link', { id: sub.id, provider_id: e.ref.providerId });
      if (e.type === 'subscription') await db('sub_status', { id: sub.id, status: e.status });
      else {
        await db('payment_apply', {
          subscription_id: sub.id, gateway, provider_id: e.providerPaymentId, status: e.status,
          amount_cents: e.amountCents, refunded_cents: e.refundedCents, paid_at: e.paidAt ?? null,
        });
        // checkout antigo pago depois do cancelamento: encerra no gateway para não cobrar de novo
        const id = e.ref.providerId ?? sub.provider_id;
        if (sub.status === 'canceled' && e.status === 'approved' && id) {
          await GATEWAYS[gateway].cancel(creds(sub.credentials), id).catch((err) => console.error('cancelamento tardio:', err.message));
        }
      }
    }
  }

  async function processInbox() {
    for (const item of await db('inbox_take')) {
      let error = null;
      try {
        const conf = await db('gateway_get', { id: item.gateway });
        await applyEvents(item.gateway, await GATEWAYS[item.gateway].events(creds(conf.credentials), { query: {}, body: item.payload }));
      } catch (e) { error = e.message.slice(0, 300); console.error('aviso', item.id, error); }
      await db('inbox_done', { id: item.id, error });
    }
  }

  async function changeSub(sub, status, actor) {
    const g = GATEWAYS[sub.gateway];
    if (sub.status === 'canceled') return;
    if (sub.provider_id && (status === 'canceled' || status === 'suspended')) {
      await (status === 'canceled' ? g.cancel : g.suspend)(creds(sub.credentials), sub.provider_id);
    } else if (!sub.provider_id && sub.status !== 'pending') {
      throw new UserError('Assinatura ainda sem vínculo com o gateway');
    }
    await db('sub_status', { id: sub.id, status, actor });
  }

  // ───── rotas: [método, caminho, nível, função] ─────
  const routes = [];
  const on = (method, path, level, fn) => routes.push({ method, path, level, fn });

  on('GET', '/api/me', 'open', async ({ user }) => ({ user, ...(await db('public_info')) }));

  on('POST', '/api/register', 'open', async ({ body, ip, cookies, setCookie }) => {
    limit(`reg:${ip}`, 8, 3600000);
    const email = str(body.email, 'e-mail').toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new UserError('E-mail inválido');
    if (str(body.password, 'senha').length < 8) throw new UserError('A senha precisa de 8 caracteres ou mais');
    const u = await db('user_create', {
      name: str(body.name, 'nome', 80), email, email_key: emailKey(email), pass_hash: hashPassword(body.password),
      visitor: cookies.maya_vid ?? null, ip_hash: sha(config.secret + ip),
      click_id: /^[0-9a-f-]{36}$/.test(cookies.maya_ref ?? '') ? cookies.maya_ref : null,
      code: String(body.code ?? '').slice(0, 16),
    });
    await startSession(u.id, setCookie);
    return { ok: true };
  });

  async function startSession(userId, setCookie) {
    const t = token();
    await db('session_create', { token_hash: sha(t), user_id: userId });
    setCookie(cookie('maya_sid', t, 30));
  }

  on('POST', '/api/login', 'open', async ({ body, ip, setCookie }) => {
    limit(`login:${ip}`, 10);
    const email = str(body.email, 'e-mail').toLowerCase();
    limit(`login:${email}`, 8);
    const u = await db('user_auth', { email });
    if (!u || !checkPassword(str(body.password, 'senha'), u.pass_hash)) throw new UserError('E-mail ou senha incorretos', 401);
    await startSession(u.id, setCookie);
    return { ok: true };
  });
  on('POST', '/api/logout', 'open', async ({ cookies, setCookie }) => {
    await db('session_delete', { token_hash: sha(cookies.maya_sid ?? '') });
    setCookie(cookie('maya_sid', '', 0));
    return { ok: true };
  });

  on('POST', '/api/subscribe', 'user', async ({ user, body }) => {
    limit(`sub:${user.id}`, 5);
    // encerra um checkout anterior não pago antes de abrir outro
    if (user.subscription?.status === 'pending') await changeSub(await db('sub_get', { id: user.subscription.id }), 'canceled', user.id);
    const sub = await db('sub_create', { user_id: user.id, plan_id: Number(body.plan_id), gateway: body.gateway ?? null });
    const out = await GATEWAYS[sub.gateway].checkout(creds(sub.credentials), {
      sub, email: user.email, name: user.name, backUrl: `${config.appUrl}/#/assinatura`,
    });
    if (out.providerId) await db('sub_link', { id: sub.id, provider_id: out.providerId });
    return { url: out.url };
  });
  on('POST', '/api/subscription/cancel', 'user', async ({ user }) => {
    if (!user.subscription) throw new UserError('Você não tem assinatura');
    await changeSub(await db('sub_get', { id: user.subscription.id }), 'canceled', user.id);
    return { ok: true };
  });

  on('POST', '/api/chat', 'user', async ({ user, body }) => {
    limit(`chat:${user.id}`, 15);
    const question = str(body.message, 'mensagem', 4000);
    const ctx = await db('chat_context', { user_id: user.id });
    if (!ctx.access) throw new UserError('Assine um plano para conversar com a MAYA', 402);
    if (ctx.used >= ctx.limit) throw new UserError('Você usou todas as mensagens do mês', 429);
    if (!config.aiKey) throw new UserError('O assistente ainda não foi configurado pelo administrador', 503);
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', signal: AbortSignal.timeout(60000),
      headers: { 'x-api-key': config.aiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: config.aiModel, max_tokens: 1024,
        system: 'Você é a MAYA, uma assistente de IA prestativa. Responda em português do Brasil, com clareza e objetividade.',
        messages: [...ctx.history, { role: 'user', content: question }],
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`ia: ${res.status} ${data.error?.message ?? ''}`);
    const answer = data.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n') || '…';
    await db('chat_save', { user_id: user.id, question, answer });
    return { answer };
  });
  on('GET', '/api/chat', 'user', async ({ user }) => db('chat_context', { user_id: user.id }));

  on('POST', '/api/affiliate/apply', 'user', async ({ user }) => db('affiliate_apply', { user_id: user.id }));
  on('GET', '/api/affiliate', 'user', async ({ user }) => {
    const d = await db('affiliate_dashboard', { user_id: user.id });
    return { ...d, link: `${config.appUrl}/r/${d.code}` };
  });
  on('POST', '/api/affiliate/method', 'user', async ({ user, body }) => {
    const data = body.type === 'pix'
      ? { key: str(body.key, 'chave PIX', 140), holder: str(body.holder, 'titular', 100) }
      : body.type === 'bank'
        ? { bank: str(body.bank, 'banco', 60), agency: str(body.agency, 'agência', 12), account: str(body.account, 'conta', 20), holder: str(body.holder, 'titular', 100), document: str(body.document, 'CPF/CNPJ', 20) }
        : null;
    if (!data) throw new UserError('Escolha PIX ou transferência');
    await db('payout_method_set', { user_id: user.id, type: body.type, data });
    return { ok: true };
  });
  on('POST', '/api/affiliate/payout', 'user', async ({ user, body }) => db('payout_request', {
    user_id: user.id, amount_cents: Math.trunc(Number(body.amount_cents)), request_key: str(body.request_key, 'chave', 60),
  }));

  // ───── administrador ─────
  on('GET', '/api/admin/overview', 'admin', async () => db('admin_overview'));
  on('GET', '/api/admin/list', 'admin', async ({ query }) => db('admin_list', { kind: query.kind, page: Number(query.page) || 0 }));
  on('GET', '/api/admin/rules', 'admin', async () => db('admin_rules'));
  on('GET', '/api/admin/gateways', 'admin', async () => (await db('admin_list', { kind: 'gateways' })).map((g) => ({
    ...g, name: GATEWAYS[g.id].name, fields: GATEWAYS[g.id].fields, supported: GATEWAYS[g.id].methods,
    webhook: `${config.appUrl}/webhooks/${g.id}`,
  })));
  const admin = (path, fn) => on('POST', `/api/admin/${path}`, 'admin', async (ctx) => (await fn(ctx.body, ctx.user.id)) ?? { ok: true });
  admin('affiliate', (b, actor) => db('admin_affiliate', { ...b, actor }).then(() => null));
  admin('referral', (b, actor) => db('admin_referral', { ...b, actor }).then(() => null));
  admin('payout', (b, actor) => db('admin_payout', { ...b, actor }).then(() => null));
  admin('plan', (b, actor) => db('admin_plan', { ...b, actor }).then(() => null));
  admin('campaign', (b, actor) => db('admin_campaign', { ...b, actor }).then(() => null));
  admin('rules', (b, actor) => {
    const r = b.rules ?? {};
    const ints = { default_rate_bps: [0, 9000], cookie_days: [1, 365], hold_days: [0, 180], grace_days: [0, 30], min_payout_cents: [100, 1e8],
      payout_fee_cents: [0, 1e6], payout_fee_bps: [0, 5000], gateway_fee_bps: [0, 3000], fixed_cost_cents: [0, 1e10], ai_cost_per_message_cents: [0, 10000] };
    for (const [k, v] of Object.entries(r)) {
      if (ints[k]) { if (!(typeof v === 'number' && v >= ints[k][0] && v <= ints[k][1])) throw new UserError(`Valor inválido: ${k}`); }
      else if (k === 'attribution') { if (!['first', 'last'].includes(v)) throw new UserError('Atribuição inválida'); }
      else if (k === 'payout_days') { if (!Array.isArray(v) || !v.length || !v.every((d) => Number.isInteger(d) && d >= 1 && d <= 28)) throw new UserError('Dias de pagamento: use números de 1 a 28'); }
      else if (['payout_auto_approve', 'affiliate_auto_approve', 'block_same_ip'].includes(k)) { if (typeof v !== 'boolean') throw new UserError(`Valor inválido: ${k}`); }
      else throw new UserError(`Regra desconhecida: ${k}`);
    }
    return db('admin_rules', { rules: r, actor });
  });
  admin('gateway', async (b, actor) => {
    const g = GATEWAYS[b.id];
    if (!g) throw new UserError('Gateway desconhecido');
    const values = Object.fromEntries(g.fields.map((f) => [f, String(b.credentials?.[f] ?? '').trim()]));
    const filled = Object.values(values).filter(Boolean).length;
    if (filled && filled < g.fields.length) throw new UserError('Preencha todas as credenciais, ou nenhuma para manter as atuais');
    const current = await db('gateway_get', { id: b.id });
    if ((b.enabled || b.default) && !filled && !current.credentials) throw new UserError('Configure as credenciais antes de ativar');
    await db('admin_gateway', {
      id: b.id, actor, enabled: !!b.enabled, default: !!b.default,
      methods: (b.methods ?? []).filter((m) => g.methods.includes(m)), credentials: filled ? encrypt(config.secret, values) : null,
    });
  });
  admin('subscription', async (b, actor) => {
    const sub = await db('sub_get', { id: b.id });
    if (!sub) throw new UserError('Assinatura não encontrada');
    if (b.action === 'sync') {
      if (!sub.provider_id) throw new UserError('Ainda não há vínculo com o gateway');
      await applyEvents(sub.gateway, await GATEWAYS[sub.gateway].sync(creds(sub.credentials), sub.provider_id));
    } else if (b.action === 'cancel') await changeSub(sub, 'canceled', actor);
    else if (b.action === 'suspend') await changeSub(sub, 'suspended', actor);
    else throw new UserError('Ação desconhecida');
  });

  async function webhook(id, req, res, url, raw) {
    const g = GATEWAYS[id];
    const conf = g && (await db('gateway_get', { id }));
    if (!conf?.credentials) return send(res, 404, { error: 'não configurado' });
    const c = creds(conf.credentials), query = Object.fromEntries(url.searchParams);
    if (!g.verify(c, { headers: req.headers, query, raw })) return send(res, 401, { error: 'assinatura inválida' });
    if (g.ackFirst) {
      const { secret, ...payload } = JSON.parse(raw);   // o segredo que vem no corpo não é guardado
      await db('inbox_add', { gateway: id, payload });
      send(res, 200, { ok: true });
      return void processInbox().catch((e) => console.error('fila:', e.message));
    }
    // Qualquer falha devolve 500 para o gateway reenviar; reaplicar é seguro.
    await applyEvents(id, await g.events(c, { query, body: JSON.parse(raw || '{}') }));
    return send(res, 200, { ok: true });
  }

  const send = (res, status, data, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
    res.end(JSON.stringify(data));
  };
  const readBody = async (req) => {
    let size = 0; const chunks = [];
    for await (const c of req) {
      if ((size += c.length) > 262144) throw new UserError('Requisição grande demais', 413);
      chunks.push(c);
    }
    return Buffer.concat(chunks).toString('utf8');
  };

  handle.processInbox = processInbox;
  return handle;

  async function handle(req, res) {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('referrer-policy', 'strict-origin-when-cross-origin');
    res.setHeader('content-security-policy', "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; frame-ancestors 'none'");
    try {
      const url = new URL(req.url, config.appUrl);
      const cookies = Object.fromEntries((req.headers.cookie ?? '').split(';').map((c) => c.trim().split('=')).filter((c) => c[1]));
      // o último valor de x-forwarded-for é o que o proxy da hospedagem acrescentou
      const ip = (config.trustProxy && req.headers['x-forwarded-for']?.split(',').at(-1).trim()) || req.socket.remoteAddress || '';
      const jar = []; const setCookie = (c) => { jar.push(c); res.setHeader('set-cookie', jar); };

      const hook = url.pathname.match(/^\/webhooks\/([a-z]+)$/);
      if (hook && req.method === 'POST') return await webhook(hook[1], req, res, url, await readBody(req));

      const ref = url.pathname.match(/^\/r\/([A-Za-z0-9]{4,16})$/);
      if (ref && req.method === 'GET') {
        limit(`click:${ip}`, 30);
        const visitor = cookies.maya_vid ?? randomUUID();
        const c = await db('click_record', {
          code: ref[1], visitor, ip_hash: sha(config.secret + ip),
          source: (url.searchParams.get('utm_source') || req.headers.referer || 'direto').slice(0, 200),
        });
        if (c) {
          setCookie(cookie('maya_vid', visitor, 365));
          if (c.attribution === 'last' || !cookies.maya_ref) setCookie(cookie('maya_ref', c.click_id, c.cookie_days));
        }
        res.writeHead(302, { location: '/' });
        return res.end();
      }

      if (url.pathname.startsWith('/api/')) {
        const route = routes.find((r) => r.method === req.method && r.path === url.pathname);
        if (!route) return send(res, 404, { error: 'não encontrado' });
        let body = {};
        if (req.method === 'POST') {
          // exigir JSON e mesma origem impede envios forjados a partir de outros sites
          if (!req.headers['content-type']?.startsWith('application/json') || (req.headers.origin && req.headers.origin !== new URL(config.appUrl).origin))
            throw new UserError('Origem não permitida', 403);
          body = JSON.parse((await readBody(req)) || '{}') ?? {};
        }
        const user = cookies.maya_sid ? await db('me', { token_hash: sha(cookies.maya_sid) }) : null;
        if (route.level !== 'open' && !user) throw new UserError('Entre na sua conta', 401);
        if (route.level === 'admin' && user.role !== 'admin') throw new UserError('Acesso restrito', 403);
        if (route.path === '/api/me' && !cookies.maya_vid) setCookie(cookie('maya_vid', randomUUID(), 365));
        return send(res, 200, await route.fn({ req, body, user, ip, cookies, setCookie, query: Object.fromEntries(url.searchParams) }));
      }

      const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      if (!FILES.has(name)) return send(res, 404, { error: 'não encontrado' });
      res.writeHead(200, { 'content-type': TYPES[name.split('.').pop()] });
      res.end(await readFile(new URL(`../public/${name}`, import.meta.url)));
    } catch (err) {
      if (err instanceof UserError) return send(res, err.status, { error: err.message });
      if (err instanceof SyntaxError) return send(res, 400, { error: 'JSON inválido' });
      console.error(new Date().toISOString(), req.method, req.url.split('?')[0], err.message);
      if (!res.headersSent) send(res, 500, { error: 'Algo falhou do nosso lado. Tente novamente.' });
    }
  }
}
