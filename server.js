import { createServer } from 'node:http';
import { createApp } from './app.js';
import { supabaseDb } from './db.js';
import { emailKey, hashPassword } from './security.js';

const env = process.env;
const need = (k) => env[k] || (console.error(`Falta a variável de ambiente ${k} (veja o README)`), process.exit(1));
const config = {
  appUrl: (env.APP_URL || env.RENDER_EXTERNAL_URL || 'http://localhost:3000').replace(/\/$/, ''),
  secret: need('APP_SECRET'), aiKey: env.ANTHROPIC_API_KEY, aiModel: env.AI_MODEL || 'claude-haiku-5-5',
  trustProxy: env.TRUST_PROXY === '1' || !!env.RENDER,
};
if (config.secret.length < 32) { console.error('APP_SECRET precisa de 32 caracteres ou mais'); process.exit(1); }
const db = supabaseDb({ url: need('SUPABASE_URL').replace(/\/$/, ''), key: need('SUPABASE_SERVICE_ROLE_KEY') });

// cria o primeiro administrador
if (env.ADMIN_EMAIL && env.ADMIN_PASSWORD) {
  const email = env.ADMIN_EMAIL.toLowerCase();
  const found = await db('user_auth', { email });
  if (!found) await db('user_create', { name: 'Administrador', email, email_key: emailKey(email), pass_hash: hashPassword(env.ADMIN_PASSWORD), role: 'admin' });
}
const app = createApp({ db, config });
const retry = () => app.processInbox().catch((e) => console.error('fila:', e.message));
setInterval(retry, 60000);
retry();
createServer(app).listen(Number(env.PORT) || 3000, () => console.log(`MAYA em ${config.appUrl}`));
