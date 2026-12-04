import { createCipheriv, createDecipheriv, generateKeySync, randomBytes } from 'node:crypto';
import { deserialize, serialize } from 'node:v8';

const ENVELOPE_VERSION = 1;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = 1 + NONCE_BYTES + TAG_BYTES;

/** Authenticated envelopes for process-local asynchronous state. */
export class QueueCipher<T> {
  readonly #key = generateKeySync('aes', { length: 256 });

  seal(value: T, context: string): Buffer {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.#key, nonce);
    cipher.setAAD(Buffer.from(context));
    const plaintext = serialize(value);
    try {
      const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      return Buffer.concat([Buffer.from([ENVELOPE_VERSION]), nonce, cipher.getAuthTag(), ciphertext]);
    } finally {
      plaintext.fill(0);
    }
  }

  open(envelope: Buffer, context: string): T {
    if (envelope.length <= HEADER_BYTES || envelope[0] !== ENVELOPE_VERSION) {
      throw new Error('Invalid queue envelope.');
    }
    const nonce = envelope.subarray(1, 1 + NONCE_BYTES);
    const cipher = createDecipheriv('aes-256-gcm', this.#key, nonce);
    cipher.setAAD(Buffer.from(context));
    cipher.setAuthTag(envelope.subarray(1 + NONCE_BYTES, HEADER_BYTES));
    const plaintext = cipher.update(envelope.subarray(HEADER_BYTES));
    try {
      cipher.final();
    } catch (error) {
      plaintext.fill(0);
      throw error;
    }
    return deserialize(plaintext) as T;
  }
}
