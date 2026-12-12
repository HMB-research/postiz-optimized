import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'node:crypto';

export class HistoryCipher {
  private readonly key: Buffer;
  constructor(secret: string, domain = 'postiz-queue-v1:') {
    if (!secret) throw new Error('Queue history needs a persistent JWT_SECRET');
    this.key = createHash('sha256').update(domain).update(secret).digest();
  }

  // Activity results can contain decrypted provider tokens. Never persist them
  // as plain text in a checkpoint. Bind each entry to its run and position.
  encode(run: string, index: number, entry: unknown) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(run + ':' + index));
    const data = cipher.update(JSON.stringify(entry));
    return Buffer.concat([
      iv,
      data,
      cipher.final(),
      cipher.getAuthTag(),
    ]).toString('base64');
  }
  decode(run: string, index: number, value: string) {
    const data = Buffer.from(value, 'base64');
    const cipher = createDecipheriv(
      'aes-256-gcm',
      this.key,
      data.subarray(0, 12)
    );
    cipher.setAAD(Buffer.from(run + ':' + index));
    cipher.setAuthTag(data.subarray(-16));
    return JSON.parse(
      Buffer.concat([
        cipher.update(data.subarray(12, -16)),
        cipher.final(),
      ]).toString()
    );
  }
}
