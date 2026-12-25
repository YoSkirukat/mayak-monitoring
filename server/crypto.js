import crypto from 'node:crypto';

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function hashToken(token) {
  return sha256(String(token));
}

export function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function deriveKey(secret) {
  return crypto.createHash('sha256').update(`mayak-secret:${secret}`).digest();
}

export function encryptSecret(plainText, secret) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(secret), iv);
  cipher.setAAD(Buffer.from('mayak-agent-token-v1'));
  const ciphertext = Buffer.concat([cipher.update(String(plainText), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ['v1', iv.toString('base64url'), tag.toString('base64url'), ciphertext.toString('base64url')].join('.');
}

export function decryptSecret(payload, secret) {
  const parts = String(payload || '').split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('Некорректный формат зашифрованного секрета');
  const iv = Buffer.from(parts[1], 'base64url');
  const tag = Buffer.from(parts[2], 'base64url');
  const ciphertext = Buffer.from(parts[3], 'base64url');
  const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey(secret), iv);
  decipher.setAAD(Buffer.from('mayak-agent-token-v1'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

function adminDigest(username, password) {
  return crypto.scryptSync(`${username}\0${password}`, 'mayak-admin-v1', 32);
}

export function makePasswordVerifier(username, password) {
  const expected = adminDigest(username, password);
  return (candidateUser, candidatePassword) => {
    if (typeof candidateUser !== 'string' || typeof candidatePassword !== 'string') return false;
    const actual = adminDigest(candidateUser, candidatePassword);
    return crypto.timingSafeEqual(actual, expected);
  };
}

