import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';
import { env } from '../config/env';

/**
 * Encrypts small secrets, such as OAuth refresh tokens, for storage: AES-256-GCM with a fresh random IV each time.
 * The field name is bound in as additional data, so a ciphertext copied into another field fails to decrypt.
 * Stored as `v1:<iv>:<tag>:<ciphertext>` (base64url); the prefix leaves room to change the format or rotate keys.
 * Neither the key nor a plaintext is ever put in an error message or a log.
 */
const VERSION = 'v1';

function key(): Buffer {
  const hex = env.integrationEncryptionKey;
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error('INTEGRATION_ENCRYPTION_KEY is missing or is not 64 hex characters');
  }
  return Buffer.from(hex, 'hex');
}

export const isEncryptionReady = () => !!env.integrationEncryptionKey && /^[0-9a-fA-F]{64}$/.test(env.integrationEncryptionKey);

export function encryptSecret(plaintext: string, field: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  cipher.setAAD(Buffer.from(field));
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return [VERSION, iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), body.toString('base64url')].join(':');
}

/** Throws a plain "cannot be decrypted" error if the key, the field or the stored value is wrong or was altered. */
export function decryptSecret(stored: string, field: string): string {
  try {
    const [version, iv, tag, body] = stored.split(':');
    if (version !== VERSION || !iv || !tag || !body) throw new Error('format');
    const decipher = createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64url'));
    decipher.setAAD(Buffer.from(field));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(body, 'base64url')), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('The saved secret cannot be decrypted');
  }
}
