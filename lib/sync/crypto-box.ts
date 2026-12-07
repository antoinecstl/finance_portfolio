import 'server-only';

// Chiffrement des clés API des plateformes (AES-256-GCM). La clé maître vient
// de CONNECTIONS_ENCRYPTION_KEY (32 octets en base64 ou hexadécimal).
// Format stocké : « v1.<iv>.<tag>.<données> » en base64url.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

function masterKey(): Buffer {
  const raw = process.env.CONNECTIONS_ENCRYPTION_KEY?.trim();
  if (!raw) throw new Error('CONNECTIONS_ENCRYPTION_KEY manquante');
  const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  if (key.length !== 32) throw new Error('CONNECTIONS_ENCRYPTION_KEY doit faire 32 octets');
  return key;
}

export function isEncryptionConfigured(): boolean {
  try {
    masterKey();
    return true;
  } catch {
    return false;
  }
}

/** `context` (identifiant de la connexion) est lié au chiffré : un chiffré recopié sur une autre connexion ne se déchiffre pas. */
export function sealSecret(value: Record<string, string>, context: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', masterKey(), iv);
  cipher.setAAD(Buffer.from(context));
  const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), data.toString('base64url')].join('.');
}

export function openSecret(sealed: string, context: string): Record<string, string> {
  const [version, iv, tag, data] = sealed.split('.');
  if (version !== 'v1' || !iv || !tag || !data) throw new Error('secret illisible');
  const decipher = createDecipheriv('aes-256-gcm', masterKey(), Buffer.from(iv, 'base64url'));
  decipher.setAAD(Buffer.from(context));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  const plain = Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8');
  return JSON.parse(plain) as Record<string, string>;
}
