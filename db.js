// Acesso ao Supabase: cada operação é uma função do banco, chamada com a chave service_role (só no servidor).
export class UserError extends Error { constructor(m, status = 400) { super(m); this.status = status; } }

export function supabaseDb({ url, key }) {
  return async (fn, p = {}) => {
    const res = await fetch(`${url}/rest/v1/rpc/${fn}`, {
      method: 'POST',
      headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ p }), signal: AbortSignal.timeout(15000),
    });
    const body = await res.json().catch(() => null);
    if (res.ok) return body;
    if (body?.code === 'P0001') throw new UserError(body.message);
    throw new Error(`banco: ${fn} ${res.status} ${body?.message ?? ''}`);
  };
}
