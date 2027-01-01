import { request } from 'node:http';
import { join } from 'node:path';
import type { Integration } from '@prisma/client';
import type { FacebookDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/facebook.dto';
import type {
  PostDetails,
  PostResponse,
} from './social.integrations.interface';
import { BadBody } from '../social.abstract';

const errors: Record<string, string> = {
  session:
    'Open the Facebook Events worker login and switch to the connected Page.',
  channel: 'The Facebook Events worker is paired with another channel or Page.',
  busy: 'The Facebook Events worker is busy. Try again after the current event.',
  invalid: 'Check the event details, timezone and JPEG or PNG cover.',
  form: 'Facebook could not verify the event form. Check the Page, venue and timezone.',
  unavailable: 'Start the Facebook Events worker for this channel.',
  uncertain:
    'An event may already exist. Check the Facebook Page before retrying.',
};

function failure(code: string) {
  return new BadBody('facebook', '{}', '{}', errors[code] || errors.uncertain);
}

// Only the publishing process can reach the local socket. No Page token,
// credentials, browser state or user-supplied file paths cross this boundary.
export async function publishPageEvent(
  channel: Integration,
  post: PostDetails<FacebookDto>,
  readCover: (path: string) => Promise<Buffer>,
): Promise<PostResponse> {
  const dir = process.env.FACEBOOK_EVENTS_SOCKET_DIR;
  if (
    !dir ||
    !channel?.organizationId ||
    !channel.id ||
    !/^[\w-]+$/.test(channel.id) ||
    !channel.internalId ||
    channel.disabled ||
    channel.deletedAt
  ) {
    throw failure('channel');
  }
  if (!post.message?.trim()) throw failure('invalid');
  const cover = post.media?.[0] && (await readCover(post.media[0].path));
  if (cover && cover.length > 10 * 1024 * 1024) throw failure('invalid');
  const settings = post.settings;
  const body = JSON.stringify({
    organizationId: channel.organizationId,
    integrationId: channel.id,
    pageId: channel.internalId,
    postId: post.id,
    name: settings.event_name,
    start: settings.event_start,
    end: settings.event_end,
    timezone: settings.event_timezone,
    location: settings.event_location,
    ticketUrl: settings.event_ticket_url,
    description: post.message,
    cover: cover?.toString('base64'),
  });
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: join(dir, channel.id + '.sock'),
        method: 'POST',
        path: '/events',
        signal: AbortSignal.timeout(240_000),
        headers: { 'Content-Type': 'application/json' },
        agent: false,
      },
      (res) => {
        let result = '';
        res.setEncoding('utf8');
        res.on('data', (data) => {
          result += data;
          if (result.length > 1024)
            res.destroy(new Error('Invalid worker response'));
        });
        res.on('error', () => reject(failure('uncertain')));
        res.on('end', () => {
          const match = /^https:\/\/www\.facebook\.com\/events\/(\d+)\/$/.exec(
            result,
          );
          if (res.statusCode !== 200 || !match) {
            reject(
              failure(Object.hasOwn(errors, result) ? result : 'uncertain'),
            );
            return;
          }
          resolve({
            id: post.id,
            postId: match[1],
            releaseURL: result,
            status: 'success',
          });
        });
      },
    );
    req.on('error', (err: NodeJS.ErrnoException) => {
      reject(
        failure(
          ['ENOENT', 'ECONNREFUSED', 'EACCES'].includes(err.code)
            ? 'unavailable'
            : 'uncertain',
        ),
      );
    });
    req.end(body);
  });
}
