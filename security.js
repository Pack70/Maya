import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export const sha = (v) => createHash('sha256').update(String(v)).digest('hex');
export const token = () => randomBytes(32).toString('base64url');
export const hmacHex = (secret, data) => createHmac('sha256', secret).update(data).digest('hex');
export const sameHex = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};
export const hashPassword = (pw) => { const salt = randomBytes(16); return `${salt.toString('hex')}:${scryptSync(pw, salt, 64).toString('hex')}`; };
export const checkPassword = (pw, stored) => {
  const [salt, hash] = stored.split(':');
  return sameHex(scryptSync(pw, Buffer.from(salt, 'hex'), 64).toString('hex'), hash);
};
const keyOf = (secret) => createHash('sha256').update(secret).digest();
export function encrypt(secret, obj) {
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', keyOf(secret), iv);
  const data = Buffer.concat([c.update(JSON.stringify(obj)), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), data]).toString('base64');
}
export function decrypt(secret, text) {
  const b = Buffer.from(text, 'base64'), d = createDecipheriv('aes-256-gcm', keyOf(secret), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]));
}
// E-mail "canônico" para detectar autoindicação (ignora +etiqueta e pontos do Gmail).
export function emailKey(email) {
  let [u, d] = email.toLowerCase().split('@');
  u = u.split('+')[0];
  if (d === 'gmail.com' || d === 'googlemail.com') { u = u.replaceAll('.', ''); d = 'gmail.com'; }
  return `${u}@${d}`;
}
