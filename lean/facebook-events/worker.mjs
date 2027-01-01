import { createServer } from 'node:http';
import { connect } from 'node:net';
import { once } from 'node:events';
import { lstat, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { openEventForm, publishEvent } from './form.mjs';

const eventURL = /^https:\/\/www\.facebook\.com\/events\/\d+\/$/;
const maxBody = 15 * 1024 * 1024;
const failure = (reason) => Object.assign(new Error(reason), { reason });

export function settings(env) {
  const {
    FACEBOOK_EVENTS_HOME: home,
    FACEBOOK_EVENTS_SOCKET_DIR: dir,
    FACEBOOK_EVENTS_CHANNEL_ID: integrationId,
    FACEBOOK_EVENTS_PAGE_ID: pageId,
    FACEBOOK_EVENTS_PAGE_NAME: pageName,
    FACEBOOK_EVENTS_ORG_ID: organizationId,
  } = env;
  if (
    !home ||
    !dir ||
    !isAbsolute(home) ||
    !isAbsolute(dir) ||
    !integrationId ||
    !/^[\w-]+$/.test(integrationId) ||
    !/^\d+$/.test(pageId) ||
    !pageName?.trim() ||
    !organizationId
  ) {
    throw Error(
      'Set the Facebook Events directories, organization, channel, Page ID and Page name.',
    );
  }
  return {
    dir,
    integrationId,
    pageId,
    organizationId,
    pageName,
    state: join(home, integrationId),
    socket: join(dir, integrationId + '.sock'),
  };
}

async function checkPage(context, pageId) {
  // Facebook stores the active Page separately from the signed-in person.
  // Never accept the personal profile or export the browser's cookie jar.
  const cookies = await context.cookies('https://www.facebook.com/');
  if (!cookies.some((c) => c.name === 'i_user' && c.value === pageId)) {
    throw failure('session');
  }
}

async function browser(config, timezone, headless) {
  const { chromium } = await import('playwright');
  return chromium.launchPersistentContext(join(config.state, 'profile'), {
    headless,
    locale: 'en-US',
    timezoneId: timezone,
    chromiumSandbox: true,
    channel: 'chromium',
    acceptDownloads: false,
  });
}

async function login(config) {
  const context = await browser(config, undefined, false);
  const input = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const page = context.pages()[0] || (await context.newPage());
    await page.goto('https://www.facebook.com/');
    await input.question(
      'Sign in, switch to ' + config.pageName + ', then press Enter here. ',
    );
    await checkPage(context, config.pageId);

  } finally {
    input.close();
    await context.close();
  }
  // Confirm the profile survives a restart and the same Page hosts events.
  const saved = await browser(config, undefined, true);
  try {
    await checkPage(saved, config.pageId);
    await openEventForm(saved.pages()[0] || await saved.newPage(), config.pageName);
    console.log('Saved Page session verified. Start the worker to accept scheduled events.');
  } finally {
    await saved.close();
  }
}

function eventCover(data) {
  if (typeof data !== 'string') throw failure('invalid');
  const buffer = Buffer.from(data, 'base64');
  if (buffer.length > 10 * 1024 * 1024) throw failure('invalid');
  if (buffer.subarray(0, 3).toString('hex') === 'ffd8ff') {
    return { name: 'cover.jpg', mimeType: 'image/jpeg', buffer };
  }
  if (buffer.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') {
    return { name: 'cover.png', mimeType: 'image/png', buffer };
  }
  throw failure('invalid');
}

// Each Postiz post gets one durable claim immediately before clicking Create.
// An interrupted submission must be reconciled by a person, never retried blind.
export function makePublisher(
  config,
  launch = browser,
  publish = publishEvent,
) {
  let busy = false;
  return async (job, disconnected = () => false) => {
    if (
      !job ||
      job.integrationId !== config.integrationId ||
      job.organizationId !== config.organizationId ||
      job.pageId !== config.pageId
    ) {
      throw failure('channel');
    }
    if (busy) throw failure('busy');
    if (
      !job.postId ||
      typeof job.postId !== 'string' ||
      typeof job.timezone !== 'string' ||
      (job.ticketUrl && !/^https:\/\//i.test(job.ticketUrl))
    )
      throw failure('invalid');
    const key = createHash('sha256').update(job.postId).digest('hex');
    const claim = join(config.state, key + '.result');
    let context,
      timer,
      claimed = false;
    busy = true;
    try {
      const prior = await readFile(claim, 'utf8').catch((err) => {
        if (err.code !== 'ENOENT') throw failure('uncertain');
      });
      if (prior !== undefined) {
        if (eventURL.test(prior)) return prior;
        throw failure('uncertain');
      }
      const event = {
        ...job,
        pageName: config.pageName,
        cover: job.cover === undefined ? undefined : eventCover(job.cover),
      };
      context = await launch(config, job.timezone, true);
      timer = setTimeout(() => context.close().catch(() => {}), 180_000);
      await checkPage(context, config.pageId);
      const page = context.pages()[0] || (await context.newPage());
      const url = await publish(page, event, async () => {
        await checkPage(context, config.pageId);
        if (disconnected()) throw failure('unavailable');
        await writeFile(claim, 'pending', {
          flag: 'wx',
          mode: 0o600,
          flush: true,
        });
        claimed = true;
      });
      if (!claimed || !eventURL.test(url)) throw failure('uncertain');
      await writeFile(claim + '.tmp', url, { mode: 0o600, flush: true });
      await rename(claim + '.tmp', claim);
      return url;
    } catch (error) {
      if (claimed || error.code === 'EEXIST') throw failure('uncertain');
      if (error.reason) throw error;
      if (
        error.code === 'FB_AUTH_REQUIRED' ||
        error.code === 'FB_HOST_MISMATCH'
      )
        throw failure('session');
      if (error.code === 'FB_INVALID_INPUT') throw failure('invalid');
      // Keep Playwright traces, form values and session data out of Postiz.
      console.error(
        'Facebook event stopped before submission:',
        error.code || 'browser error',
      );
      throw failure('form');
    } finally {
      clearTimeout(timer);
      await context?.close().catch(() => {});
      busy = false;
    }
  };
}

export function workerServer(publish) {
  return createServer(async (req, res) => {
    if (
      req.method !== 'POST' ||
      req.url !== '/events' ||
      req.headers['content-type'] !== 'application/json'
    ) {
      res.writeHead(400).end('invalid');
      return;
    }
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > maxBody) return res.writeHead(413).end('invalid');
        chunks.push(chunk);
      }
      const job = JSON.parse(Buffer.concat(chunks).toString());
      res.end(await publish(job, () => res.destroyed));
    } catch (error) {
      res.writeHead(422).end(error.reason || 'invalid');
    }
  });
}

// A hard crash can leave a stale socket. Never remove a running worker's
// listener, a symlink, or a different inode that appeared during the probe.
export async function listen(server, path) {
  const old = await lstat(path).catch((err) => {
    if (err.code !== 'ENOENT') throw err;
  });
  if (old?.isSocket() && old.uid === process.getuid()) {
    const probe = connect(path);
    try {
      await once(probe, 'connect');
      throw Error('A worker is already serving this channel');
    } catch (error) {
      if (error.code !== 'ECONNREFUSED' || (await lstat(path)).ino !== old.ino) throw error;
      await unlink(path);
    } finally {
      probe.destroy();
    }
  }
  server.listen(path);
  await once(server, 'listening');
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.umask(0o077);
  const config = settings(process.env);
  for (const dir of [config.state, config.dir]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const info = await stat(dir);
    if (info.uid !== process.getuid() || info.mode & 0o077) {
      throw Error(
        'Worker state and socket directories must be private to this user (0700).',
      );
    }
  }
  if (process.argv[2] === 'login') await login(config);
  else if (process.argv[2] === 'serve') {
    const server = workerServer(makePublisher(config));
    await listen(server, config.socket);
    console.log('Facebook Events worker ready.');
    for (const signal of ['SIGTERM', 'SIGINT'])
      process.once(signal, () => server.close());
  } else throw Error('Expected login or serve');
}
