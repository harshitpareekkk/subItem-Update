import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

const VERSION = 'v1';

export function parseEncryptionKey(raw) {
  if (!raw) return null;
  const value = String(raw).trim();
  const candidates = [];
  if (/^[0-9a-fA-F]{64}$/.test(value)) candidates.push(Buffer.from(value, 'hex'));
  candidates.push(Buffer.from(value, 'base64'));
  candidates.push(Buffer.from(value, 'base64url'));
  const key = candidates.find((buffer) => buffer.length === 32);
  if (!key) {
    throw new Error('TOKEN_ENCRYPTION_KEY must be 32 random bytes, encoded as base64 or hex.');
  }
  return key;
}

// Derives an independent sub-key per purpose, so the state key and the token key never coincide.
export function deriveKey(masterKey, purpose) {
  return Buffer.from(hkdfSync('sha256', masterKey, Buffer.alloc(0), `subitem-automations:${purpose}`, 32));
}

export function seal(key, plaintext) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString('base64url'), tag.toString('base64url'), encrypted.toString('base64url')].join('.');
}

export function unseal(key, sealed) {
  const parts = String(sealed || '').split('.');
  if (parts.length !== 4 || parts[0] !== VERSION) throw new Error('Unsupported sealed value');
  const [, iv, tag, encrypted] = parts;
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(encrypted, 'base64url')), decipher.final()]).toString('utf8');
}

export function randomToken(bytes = 32) {
  return randomBytes(bytes).toString('base64url');
}

export function createPkcePair() {
  const codeVerifier = randomToken(32);
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

// Reads JWT claims without verifying the signature. Only for tokens received directly from
// monday over TLS (expiry and ids); never use this to authenticate an incoming request.
export function decodeJwtClaims(token) {
  try {
    const payload = String(token || '').split('.')[1];
    if (!payload) return null;
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return claims && typeof claims === 'object' ? claims : null;
  } catch {
    return null;
  }
}

export function safeEqual(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
