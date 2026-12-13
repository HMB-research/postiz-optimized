import { Redis } from 'ioredis';

// Create a mock Redis implementation for testing environments
class MockRedis {
  private data: Map<string, any> = new Map();

  async get(key: string) {
    return this.data.get(key);
  }

  async set(key: string, value: any) {
    this.data.set(key, value);
    return 'OK';
  }

  async del(key: string) {
    this.data.delete(key);
    return 1;
  }

  async rpush(key: string, value: any) {
    this.data.set(key, [...(this.data.get(key) || []), value]);
    return this.data.get(key).length;
  }

  async lrange(key: string, start: number, end: number) {
    const list = this.data.get(key) || [];
    return list.slice(start, end === -1 ? undefined : end + 1);
  }

  async expire() {
    return 1;
  }

  // Add other Redis methods as needed for your tests
}

export const liteCache: import('../lite/cache').LiteCache | undefined =
  process.env.POSTIZ_SCHEDULER === 'dbos'
    ? new (require('../lite/cache').LiteCache)(process.env.DATABASE_URL)
    : undefined;

export const ioRedis = liteCache
  ? (liteCache as unknown as Redis)
  : process.env.REDIS_URL
    ? new Redis(process.env.REDIS_URL, {
        maxRetriesPerRequest: null,
        connectTimeout: 10000,
      })
    : (new MockRedis() as unknown as Redis); // Type cast to Redis to maintain interface compatibility
