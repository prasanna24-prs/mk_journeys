import { createDecipheriv, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { bookingReference, csvCell, encryptAadhaar, hashToken, newOpaqueToken, safePublicUrl } from '../src/utils.js';

describe('backend utility functions', () => {
  it('creates opaque tokens and stable SHA-256 token hashes', () => {
    const token = newOpaqueToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(hashToken(token)).toMatch(/^[a-f0-9]{64}$/);
    expect(hashToken(token)).toBe(hashToken(token));
  });

  it('creates booking references without embedding passenger data', () => {
    expect(bookingReference()).toMatch(/^MK-[A-F0-9]{12}$/);
  });

  it('escapes CSV cells and neutralizes spreadsheet formulas', () => {
    expect(csvCell('=HYPERLINK("https://example.test")')).toBe('"\'=HYPERLINK(""https://example.test"")"');
    expect(csvCell('name, with comma')).toBe('"name, with comma"');
  });

  it('encrypts Aadhaar values with authenticated, randomized ciphertext', () => {
    const key = randomBytes(32);
    const value = '123456789012';
    const encrypted = encryptAadhaar(value, key);
    expect(encrypted).not.toContain(value);
    expect(encryptAadhaar(value, key)).not.toBe(encrypted);

    const [, encodedIv, encodedTag, encodedCiphertext] = encrypted.split(':');
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(encodedIv, 'base64url'));
    decipher.setAuthTag(Buffer.from(encodedTag, 'base64url'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(encodedCiphertext, 'base64url')),
      decipher.final()
    ]).toString('utf8');
    expect(decrypted).toBe(value);
  });

  it('builds relative URLs using the configured public application origin', () => {
    expect(safePublicUrl('/api/tickets/verify/token')).toBe('http://localhost:5173/api/tickets/verify/token');
  });
});
