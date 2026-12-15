// Testes rodam num Postgres de verdade (via psql). Só as APIs externas dos gateways são substituídas.
import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createApp } from '../src/app.js';
import { UserError } from '../src/db.js';
import { emailKey, hashPassword } from '../src/security.js';

const base = process.env.TEST_PG_URL || 'postgres://postgres@127.0.0.1:5499/postgres';
const name = `maya_test_${process.pid}`;
const url = Object.assign(new URL(base), { pathname: `/${name}` }).href;
const psql = (conn, args) => execFileSync('psql', [conn, '-q', '-v', 'ON_ERROR_STOP=1', ...args], { encoding: 'utf8' });

export const sql = (q) => psql(url, ['-tAc', q]).trim();
export const db = (fn, p = {}) => new Promise((resolve, reject) => {
  const lit = `'${JSON.stringify(p).replaceAll("'", "''")}'::jsonb`;
  const child = execFile('psql', [url, '-qtA', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose'], (err, out, stderr) => {
    if (!err) return resolve(out.trim() ? JSON.parse(out.trim()) : null);
    const m = stderr.match(/ERROR: +P0001: (.*)/);
    reject(m ? new UserError(m[1]) : new Error(stderr));
  });
  child.stdin.end(`select to_jsonb(${fn}(${fn === 'rules' ? '' : lit}))`);
});

export async function startApp() {
  psql(base, ['-c', `create database ${name}`]);
  psql(url, ['-f', new URL('../db/schema.sql', import.meta.url).pathname]);
  const config = { appUrl: 'http://maya.test', secret: 'x'.repeat(40), aiKey: '', aiModel: 'test', trustProxy: true };
  const server = createServer(createApp({ db, config }));
  await new Promise((r) => server.listen(0, r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const stop = () => { server.close(); psql(base, ['-c', `drop database ${name} with (force)`]); };
  return { origin, config, server, stop };
}

let nextIp = 1;
export function client(origin) {
  const jar = {}, ip = `10.0.0.${nextIp++}`;
  return async function call(path, body, headers = {}) {
    const res = await fetch(origin + path, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'manual',
      headers: { 'x-forwarded-for': ip, cookie: Object.entries(jar).map((c) => c.join('=')).join('; '), ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    for (const c of res.headers.getSetCookie()) { const [k, v] = c.split(';')[0].split('='); jar[k] = v; }
    const text = await res.text();
    return { status: res.status, data: text && res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text };
  };
}
export const makeAdmin = (email, password) => db('user_create', { name: 'Admin', email, email_key: emailKey(email), pass_hash: hashPassword(password), role: 'admin' });
