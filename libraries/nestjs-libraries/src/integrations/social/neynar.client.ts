import type { NeynarAPIClient } from '@neynar/nodejs-sdk';

let client: NeynarAPIClient;

export function getNeynarClient() {
  if (!client) {
    const { NeynarAPIClient } =
      require('@neynar/nodejs-sdk') as typeof import('@neynar/nodejs-sdk');
    client = new NeynarAPIClient({
      apiKey:
        process.env.NEYNAR_SECRET_KEY || '00000000-000-0000-000-000000000000',
    });
  }
  return client;
}
