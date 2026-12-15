import { fork } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Request, Response } from 'express';

export class LiteWorkerProxy {
  private worker?: ReturnType<LiteWorkerProxy['launch']>;
  private timer?: NodeJS.Timeout;
  private active = 0;

  constructor(
    private readonly idleMs: number,
    private readonly entry = require.resolve('./main')
  ) {}

  private launch() {
    const database = new URL(process.env.DATABASE_URL!);
    database.searchParams.set('connection_limit', '2');
    const directory = mkdtempSync(join(tmpdir(), 'postiz-worker-'));
    const socketPath = join(directory, 'http.sock');
    const child = fork(this.entry, [], {
      env: {
        ...process.env,
        DATABASE_URL: database.href,
        POSTIZ_LITE_WORKER_SOCKET: socketPath,
        POSTIZ_LITE_WORKER_IDLE_SECONDS: '0',
        RUN_CRON: '',
      },
    });
    const ready = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => child.kill('SIGKILL'), 30000);
      child.once('message', (message) => {
        if (message !== 'ready') return;
        clearTimeout(timeout);
        resolve();
      });
      child.once('error', reject);
      child.once('close', () => {
        clearTimeout(timeout);
        if (this.worker?.child === child) this.worker = undefined;
        rmSync(directory, { recursive: true, force: true });
        reject(Error('Optional worker exited'));
      });
    });
    return { child, ready, socketPath };
  }

  isBusy() {
    return this.active > 0;
  }

  close() {
    clearTimeout(this.timer);
    const child = this.worker?.child;
    this.worker = undefined;
    if (!child) return;
    child.kill();
    const timeout = setTimeout(() => child.kill('SIGKILL'), 10000).unref();
    child.once('close', () => clearTimeout(timeout));
  }

  forward = async (req: Request, res: Response) => {
    clearTimeout(this.timer);
    this.active++;
    try {
      const worker = (this.worker ??= this.launch());
      await worker.ready;
      if (res.destroyed) return;
      const headers = { ...req.headers };
      delete headers.connection;
      delete headers['transfer-encoding'];
      delete headers.expect;
      const body =
        req.readableEnded && req.body !== undefined
          ? Buffer.from(JSON.stringify(req.body))
          : undefined;
      if (body) {
        delete headers['content-encoding'];
        headers['content-length'] = String(body.length);
      }
      await new Promise<void>((resolve, reject) => {
        const upstream = request(
          {
            socketPath: worker.socketPath,
            path: req.originalUrl,
            method: req.method,
            headers,
            agent: false,
          },
          (response) => {
            const outgoing = { ...response.headers };
            delete outgoing.connection;
            delete outgoing['transfer-encoding'];
            res.writeHead(response.statusCode!, outgoing);
            pipeline(response, res).then(resolve, reject);
          }
        );
        res.once('close', () => {
          upstream.destroy();
          if (!res.writableFinished) reject(Error('Client disconnected'));
        });
        upstream.once('error', reject);
        if (body || req.readableEnded) upstream.end(body);
        else req.pipe(upstream);
      });
    } catch {
      if (!res.headersSent) res.status(503).end();
      else res.destroy();
    } finally {
      if (--this.active === 0) {
        this.timer = setTimeout(() => this.close(), this.idleMs).unref();
      }
    }
  };
}

export function optionalWorker() {
  if (process.env.POSTIZ_SCHEDULER !== 'dbos') return;
  const seconds = Number(process.env.POSTIZ_LITE_WORKER_IDLE_SECONDS || 0);
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > 86400) {
    throw Error('POSTIZ_LITE_WORKER_IDLE_SECONDS must be 0 to 86400');
  }
  if (seconds) return new LiteWorkerProxy(seconds * 1000);
}
