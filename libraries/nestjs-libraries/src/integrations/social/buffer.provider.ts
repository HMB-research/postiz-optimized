import {
  AnalyticsData,
  AuthTokenDetails,
  MediaContent,
  PendingCheckResponse,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { makeSecureId } from '@gitroom/nestjs-libraries/services/make.secure.id';
import {
  BadBody,
  RefreshToken,
  SocialAbstract,
  ValidityMedia,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { setHeartbeatDetails } from '@gitroom/nestjs-libraries/temporal/temporal.heartbeat';
import dayjs from 'dayjs';
import { Integration } from '@prisma/client';
import { timer } from '@gitroom/helpers/utils/timer';
import { hasExtension } from '@gitroom/helpers/utils/has.extension';
import { Rules } from '@gitroom/nestjs-libraries/chat/rules.description.decorator';
import {
  BufferDto,
  QUOTE_INVALID_URL,
} from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/buffer.dto';

const BUFFER_API = 'https://api.buffer.com';

// Stored on the integration at connect, only for a channel on X
const PUBLISHES_TO_X = 'Publishes to X';

const QUOTE_ONLY_X =
  'Quote posts are only available on a Buffer channel that publishes to X. If this channel publishes to X, reconnect it with Update Credentials first';
const QUOTE_NO_COMMENTS =
  'A quote post is published alone, remove the comments to quote a post';
const QUOTE_NO_MEDIA =
  'A quote post cannot have media, remove the pictures or videos to quote a post';

const ACCOUNT_QUERY = `query { account { id organizations { id name } } }`;

const CHANNELS_QUERY = `query($org: OrganizationId!) { channels(input: { organizationId: $org }) { id name displayName service avatar isDisconnected isLocked } }`;

const CREATE_POST_MUTATION = `mutation($input: CreatePostInput!) { createPost(input: $input) { __typename ... on PostActionSuccess { post { id status externalLink error { message } } } ... on MutationError { message } } }`;

const POST_QUERY = `query($id: PostId!) { post(input: { id: $id }) { id status externalLink error { message } } }`;

const CHANNEL_ORG_QUERY = `query($id: ChannelId!) { channel(input: { id: $id }) { id organizationId } }`;

const AGGREGATED_METRICS_QUERY = `query($input: AggregatedPostMetricsInput!) { aggregatedPostMetrics(input: $input) { metrics { type name value unit } metricsUpdatedAt } }`;

const POST_METRICS_QUERY = `query($id: PostId!) { post(input: { id: $id }) { id metrics { type name value unit } metricsUpdatedAt } }`;

type BufferMetric = {
  type: string;
  name?: string;
  value: number;
  unit?: string;
};

type BufferChannel = {
  id: string;
  name: string;
  displayName?: string;
  service: string;
  avatar?: string;
  isDisconnected?: boolean;
  isLocked?: boolean;
};

type BufferPost = {
  id: string;
  status: string;
  externalLink?: string;
  error?: { message?: string } | null;
};

type BufferAsset =
  | { image: { url: string; metadata?: { altText: string } } }
  | { video: { url: string } };

// Travels through the workflow history between postPending and
// checkPostStatus: only the Buffer post id, never the API key.
type BufferPendingData = {
  postId: string;
};

// A Buffer answer that is not a verdict on the request (network error, 5xx,
// a 2xx without GraphQL data): reads retry it, the create never does.
class BufferUnavailable extends Error {}

// Buffer's 429: the create reports it as a rejection, reads keep polling.
class BufferRateLimited extends BadBody {}

// Key lacks an optional scope (e.g. insights:read for analytics): return empty
// analytics without disconnecting the channel.
class BufferInsufficientScope extends Error {}

@Rules(
  [
    'Buffer publishes the post to one channel of a Buffer account, the limits of the platform behind that channel (X, LinkedIn, Bluesky...) apply.',
    'Comments are published as one thread only on a Buffer channel that publishes to X, they are ignored on other Buffer channels.',
    'The thread is sent in one call, so the delays of the comments are ignored.',
    'A quote post (quote_post_url, only on a Buffer channel that publishes to X) must be alone, without comments and without media',
  ].join(' '),
)
export class BufferProvider extends SocialAbstract implements SocialProvider {
  override maxConcurrentJob = 3; // Buffer limits each API key to 150 requests per 15 minutes
  identifier = 'buffer';
  name = 'Buffer';
  toolTip =
    'Publishes through one channel of your Buffer account with a Buffer API key. Type the channel name as shown in Buffer, or leave it empty when the account has a single channel.';
  isBetweenSteps = false;
  scopes = [] as string[];
  editor = 'normal' as const;
  dto = BufferDto;
  // No comment(): a channel on X takes the comments as one thread in the post
  commentsInPost = true;
  analyticsPreviousPeriod = true;

  analyticsDays() {
    return [7, 30, 90];
  }

  // Only a channel on X stores its platform (the "Publishes to X" setting,
  // which changes how characters are counted), so the shortest common limit
  // (X) applies to every channel
  maxLength() {
    return 280;
  }

  async customFields() {
    return [
      {
        key: 'apiKey',
        label: 'Buffer API key',
        validation: `/^.{3,}$/`,
        type: 'password' as const,
      },
      {
        key: 'channel',
        label: 'Channel name in Buffer',
        validation: `/^.*$/`,
        type: 'text' as const,
        optional: true,
        hint: 'The name of the Buffer channel to post to, it can be left empty when the Buffer account has a single channel',
      },
    ];
  }

  async refreshToken(refreshToken: string): Promise<AuthTokenDetails> {
    return {
      refreshToken: '',
      expiresIn: 0,
      accessToken: '',
      id: '',
      name: '',
      picture: '',
      username: '',
    };
  }

  async generateAuthUrl() {
    const state = makeSecureId(6);
    return {
      url: state,
      codeVerifier: makeSecureId(10),
      state,
    };
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    let body: { apiKey?: string; channel?: string };
    try {
      body = JSON.parse(Buffer.from(params.code, 'base64').toString());
    } catch (err) {
      return 'Invalid credentials';
    }

    const apiKey = String(body.apiKey || '').trim();
    if (!apiKey) {
      return 'Invalid credentials';
    }

    let channels: BufferChannel[];
    try {
      channels = await this.loadChannels(apiKey);
    } catch (err) {
      if (err instanceof RefreshToken) {
        return 'Invalid credentials';
      }

      if (err instanceof BadBody && err.message) {
        return err.message;
      }

      return 'Could not reach Buffer, please try again later';
    }

    const typed = this.normalize(body.channel);
    const available = channels
      .map((c) => `${c.displayName || c.name} (${c.service})`)
      .join(', ');

    if (!channels.length) {
      return 'This Buffer account has no channels, please connect one in Buffer first';
    }

    const matches = typed
      ? channels.filter((c) =>
          [c.id, c.name, c.displayName].some(
            (v) => this.normalize(v) === typed,
          ),
        )
      : channels;

    if (!typed && matches.length > 1) {
      return `This Buffer account has more than one channel, please type the name of the channel to connect. Available channels: ${available}`;
    }

    if (!matches.length) {
      return `No Buffer channel matches this name. Available channels: ${available}`;
    }

    if (matches.length > 1) {
      return 'More than one Buffer channel has this name, please type the channel id from its Buffer address instead';
    }

    const [channel] = matches;
    if (channel.isDisconnected || channel.isLocked) {
      return 'This Buffer channel is disconnected or locked, please fix it in Buffer and connect it again';
    }

    return {
      refreshToken: '',
      expiresIn: dayjs().add(100, 'years').unix() - dayjs().unix(),
      accessToken: apiKey,
      id: channel.id,
      name: channel.displayName || channel.name,
      picture: channel.avatar || '',
      username: channel.name,
      ...(channel.service === 'twitter'
        ? {
            additionalSettings: [
              {
                title: PUBLISHES_TO_X,
                description:
                  'This Buffer channel publishes to X: comments are published as one thread, characters are counted like X and quote posts are available',
                type: 'checkbox' as const,
                value: true,
              },
            ],
          }
        : {}),
    };
  }

  // Accepts the parsed additionalSettings or their JSON string
  private publishesToX(additionalSettings: any): boolean {
    let list = additionalSettings;
    if (typeof list === 'string') {
      try {
        list = JSON.parse(list || '[]');
      } catch (err) {
        return false;
      }
    }

    return (
      Array.isArray(list) &&
      !!list.find((p: any) => p?.title === PUBLISHES_TO_X)?.value
    );
  }

  platformIdentifier(additionalSettings: any) {
    return this.publishesToX(additionalSettings) ? 'x' : undefined;
  }

  override async checkValidity(
    posts: Array<ValidityMedia[]>,
    settings: any,
    additionalSettings: any[],
  ): Promise<string | true> {
    if (!settings?.quote_post_url) {
      return true;
    }

    return (
      this.quoteRefusal(
        this.publishesToX(additionalSettings),
        posts.length > 1,
        !!posts[0]?.length,
      ) || true
    );
  }

  // Why a quote post cannot be published, shared by checkValidity and the
  // check before the request
  private quoteRefusal(toX: boolean, hasComments: boolean, hasMedia: boolean) {
    if (!toX) {
      return QUOTE_ONLY_X;
    }

    if (hasComments) {
      return QUOTE_NO_COMMENTS;
    }

    if (hasMedia) {
      return QUOTE_NO_MEDIA;
    }

    return undefined;
  }

  // What the person typed as the channel, compared without case and without
  // the leading "@" of a handle
  private normalize(value?: string | null) {
    return String(value || '')
      .trim()
      .replace(/^@/, '')
      .toLowerCase();
  }

  private async loadChannels(apiKey: string): Promise<BufferChannel[]> {
    const { account } = await this.request<{
      account: { organizations: { id: string }[] };
    }>(apiKey, ACCOUNT_QUERY);

    const organizations = account?.organizations || [];
    if (!organizations.length) {
      throw new BadBody(
        this.identifier,
        '{}',
        '{}' as BodyInit,
        'This Buffer account has no organization',
      );
    }

    // Channels are listed per organization, one request each, only at connect
    const channels: BufferChannel[] = [];
    for (const organization of organizations) {
      const data = await this.request<{ channels: BufferChannel[] }>(
        apiKey,
        CHANNELS_QUERY,
        { org: organization.id },
      );
      channels.push(...(data.channels || []));
    }

    return channels;
  }

  // One GraphQL call. The API key only travels in the header: it is never part
  // of an error, a log line or the workflow history.
  private async request<T>(
    apiKey: string,
    query: string,
    variables: Record<string, unknown> = {},
  ): Promise<T> {
    setHeartbeatDetails(`fetch ${BUFFER_API}`);

    let response: Response;
    try {
      response = await fetch(BUFFER_API, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ query, variables }),
      });
    } catch (err: any) {
      throw new BufferUnavailable(
        err?.cause?.code || err?.message || 'fetch failed',
      );
    }

    const text = await response.text().catch(() => '');
    let json: any = {};
    try {
      json = JSON.parse(text || '{}');
    } catch (err) {
      json = {};
    }

    if (
      response.status === 401 ||
      json?.errors?.[0]?.extensions?.code === 'UNAUTHENTICATED'
    ) {
      throw new RefreshToken(
        this.identifier,
        text,
        '{}' as BodyInit,
        'Buffer rejected the API key, please reconnect the channel',
      );
    }

    if (response.status === 429) {
      throw new BufferRateLimited(
        this.identifier,
        JSON.stringify({ retryAfter: response.headers.get('retry-after') }),
        '{}' as BodyInit,
        'Buffer rate limit reached, please try again later',
      );
    }

    if (response.status >= 500) {
      throw new BufferUnavailable(`Buffer answered ${response.status}`);
    }

    if (
      json?.errors?.some(
        (e: any) => e?.extensions?.code === 'INSUFFICIENT_SCOPE',
      )
    ) {
      throw new BufferInsufficientScope(
        json?.errors?.[0]?.message || 'Insufficient Buffer API scope',
      );
    }

    if (!response.ok || json?.errors?.length) {
      throw new BadBody(
        this.identifier,
        text,
        '{}' as BodyInit,
        `Buffer rejected the request: ${
          json?.errors?.[0]?.message || `status ${response.status}`
        }`,
      );
    }

    // A 2xx means Buffer took the request, without data its outcome is unknown
    if (!json?.data) {
      throw new BufferUnavailable(
        `Buffer answered ${response.status} without data`,
      );
    }

    return json.data as T;
  }

  private assets(media?: MediaContent[]): BufferAsset[] {
    return (media || []).map((m) =>
      hasExtension(m.path, 'mp4')
        ? { video: { url: m.path } }
        : {
            image: {
              url: m.path,
              ...(m.alt ? { metadata: { altText: m.alt } } : {}),
            },
          },
    );
  }

  // The post and its comments (the post activity hands them over together,
  // commentsInPost): a channel on X publishes them as one thread, any other
  // channel publishes the post alone. A quote post is checked before anything
  // is sent: the public API and drafts reach here without validation.
  private async createPost(
    apiKey: string,
    channelId: string,
    postDetails: PostDetails[],
    toX: boolean,
  ): Promise<BufferPost> {
    const [firstPost, ...comments] = postDetails;

    let metadata: Record<string, unknown> | undefined;
    const quote = firstPost.settings?.quote_post_url;
    if (quote) {
      const id = String(quote).match(/\/status\/(\d{1,20})(?:[/?#]|$)/)?.[1];
      const refused = id
        ? this.quoteRefusal(toX, !!comments.length, !!firstPost.media?.length)
        : QUOTE_INVALID_URL;

      if (refused) {
        throw new BadBody(this.identifier, '{}', '{}' as BodyInit, refused);
      }

      metadata = { twitter: { retweet: { id, comment: firstPost.message } } };
    } else if (comments.length && toX) {
      // Buffer takes the post's media from the first item of the thread
      metadata = {
        twitter: {
          thread: postDetails.map((p) => ({
            text: p.message,
            assets: this.assets(p.media),
          })),
        },
      };
    }

    let data: {
      createPost: {
        __typename: string;
        post?: BufferPost;
        message?: string;
      };
    };
    try {
      setHeartbeatDetails('buffer: create post');
      data = await this.request(apiKey, CREATE_POST_MUTATION, {
        input: {
          text: firstPost.message,
          channelId,
          schedulingType: 'automatic',
          mode: 'shareNow',
          assets: this.assets(firstPost.media),
          needsApproval: false,
          ...(metadata ? { metadata } : {}),
        },
      });
    } catch (err) {
      if (err instanceof BadBody || err instanceof RefreshToken) {
        throw err;
      }

      // The create is never repeated: without an answer the post may be live
      throw new BadBody(
        this.identifier,
        JSON.stringify({ message: (err as any)?.message || '' }),
        '{}' as BodyInit,
        'Buffer did not answer the request to publish, please check your Buffer account before posting again to avoid duplicates',
      );
    }

    const result = data?.createPost;
    if (result?.__typename === 'UnauthorizedError') {
      throw new RefreshToken(
        this.identifier,
        JSON.stringify(result),
        '{}' as BodyInit,
        'Buffer rejected the API key, please reconnect the channel',
      );
    }

    if (result?.__typename !== 'PostActionSuccess' || !result.post) {
      throw new BadBody(
        this.identifier,
        JSON.stringify(result || {}),
        '{}' as BodyInit,
        `Buffer rejected the post: ${result?.message || 'Unknown Error'}`,
      );
    }

    return result.post;
  }

  // The verdict of a Buffer post: the final response once Buffer sent it, an
  // error once Buffer failed it, undefined while Buffer is still sending.
  private postVerdict(post: BufferPost): PendingCheckResponse | undefined {
    switch (post.status) {
      case 'sent':
        return {
          status: 'completed',
          postId: post.id,
          releaseURL: post.externalLink || '',
        };
      case 'error':
        throw new BadBody(
          this.identifier,
          JSON.stringify(post),
          '{}' as BodyInit,
          `Buffer could not publish the post: ${
            post.error?.message || 'Unknown Error'
          }`,
        );
      case 'sending':
      case 'scheduled':
        return undefined;
      default:
        throw new BadBody(
          this.identifier,
          JSON.stringify(post),
          '{}' as BodyInit,
          `Buffer kept the post as ${post.status} instead of publishing it, please check your Buffer account`,
        );
    }
  }

  async postPending(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration,
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;
    const post = await this.createPost(
      accessToken,
      integration.internalId,
      postDetails,
      this.publishesToX(integration.additionalSettings),
    );

    const verdict = this.postVerdict(post);
    if (verdict?.status === 'completed') {
      return [
        {
          id: firstPost.id,
          postId: verdict.postId,
          releaseURL: verdict.releaseURL,
          status: 'completed',
        },
      ];
    }

    // Buffer accepted the post and is still sending it (media posts):
    // the workflow polls checkPostStatus until Buffer gives a verdict
    return [
      {
        id: firstPost.id,
        postId: '',
        releaseURL: '',
        status: 'pending',
        pendingData: { postId: post.id } as BufferPendingData,
      },
    ];
  }

  override async checkPostStatus(
    accessToken: string,
    pendingData: BufferPendingData,
    integration: Integration,
  ): Promise<PendingCheckResponse> {
    let post: BufferPost;
    try {
      const data = await this.request<{ post: BufferPost }>(
        accessToken,
        POST_QUERY,
        { id: pendingData.postId },
      );
      post = data.post;
    } catch (err) {
      // A read never changes anything: on a rate limit or an outage keep
      // polling, the workflow bounds the number of checks
      if (
        err instanceof BufferUnavailable ||
        err instanceof BufferRateLimited
      ) {
        return { status: 'pending', pendingData };
      }

      if (err instanceof RefreshToken) {
        throw err;
      }

      // Any other read error is no verdict on the post: a plain Error spends
      // the workflow's error budget and ends as unconfirmed, never as failed
      throw new Error(
        (err as any)?.message || 'Buffer could not read the post',
      );
    }

    if (!post) {
      throw new Error('Buffer did not return the post');
    }

    return this.postVerdict(post) || { status: 'pending', pendingData };
  }

  // Blocking behavior for workflow versions before v1.0.6, which do not
  // resolve a `pending` response: wait for Buffer's verdict inside the activity
  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration,
  ): Promise<PostResponse[]> {
    const [response] = await this.postPending(
      id,
      accessToken,
      postDetails,
      integration,
    );

    if (response.status !== 'pending') {
      return [response];
    }

    // every 3 seconds for about 90 seconds
    for (let check = 0; check < 30; check++) {
      await timer(3000);
      let result: PendingCheckResponse;
      try {
        result = await this.checkPostStatus(
          accessToken,
          response.pendingData,
          integration,
        );
      } catch (err) {
        if (err instanceof BadBody || err instanceof RefreshToken) {
          throw err;
        }

        // the post is already accepted, a failing read must not retry the publish
        break;
      }

      if (result.status === 'completed') {
        return [
          {
            id: response.id,
            postId: result.postId,
            releaseURL: result.releaseURL,
            status: 'completed',
          },
        ];
      }
    }

    throw new BadBody(
      this.identifier,
      JSON.stringify(response.pendingData),
      '{}' as BodyInit,
      'Buffer accepted the post but did not confirm it was published, please check your Buffer account before posting again to avoid duplicates',
    );
  }

  private mapMetrics(
    metrics: BufferMetric[] | null | undefined,
    date: string,
    notDaily: boolean,
  ): AnalyticsData[] {
    if (!Array.isArray(metrics) || !metrics.length) {
      return [];
    }

    return metrics
      .filter((m) => Number.isFinite(Number(m?.value)))
      .map((m) => ({
        label: m.name || m.type,
        percentageChange: 0,
        ...(notDaily ? { notDaily: true } : {}),
        ...(m.unit === 'percentage' ? { average: true } : {}),
        data: [
          {
            total: String(m.value),
            date,
          },
        ],
      }));
  }

  async analytics(
    id: string,
    accessToken: string,
    date: number,
    offset = 0,
  ): Promise<AnalyticsData[]> {
    const days = Math.max(1, Math.min(Number(date) || 7, 365));
    const end = dayjs().subtract(offset, 'day');
    const until = offset ? end : end.endOf('day');
    const since = end.subtract(days, 'day').startOf('day');

    try {
      const { channel } = await this.request<{
        channel?: { id: string; organizationId?: string } | null;
      }>(accessToken, CHANNEL_ORG_QUERY, { id });

      if (!channel?.organizationId) {
        return [];
      }

      const { aggregatedPostMetrics } = await this.request<{
        aggregatedPostMetrics?: {
          metrics?: BufferMetric[] | null;
          metricsUpdatedAt?: string | null;
        } | null;
      }>(accessToken, AGGREGATED_METRICS_QUERY, {
        input: {
          organizationId: channel.organizationId,
          channelIds: [id],
          startDateTime: since.toISOString(),
          endDateTime: until.toISOString(),
        },
      });

      return this.mapMetrics(
        aggregatedPostMetrics?.metrics,
        until.format('YYYY-MM-DD'),
        true,
      );
    } catch (err) {
      if (err instanceof RefreshToken) {
        throw err;
      }
      if (
        err instanceof BufferInsufficientScope ||
        err instanceof BufferUnavailable ||
        err instanceof BufferRateLimited ||
        err instanceof BadBody
      ) {
        return [];
      }
      return [];
    }
  }

  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    fromDate: number,
  ): Promise<AnalyticsData[]> {
    if (!postId) {
      return [];
    }

    try {
      const { post } = await this.request<{
        post?: {
          id: string;
          metrics?: BufferMetric[] | null;
          metricsUpdatedAt?: string | null;
        } | null;
      }>(accessToken, POST_METRICS_QUERY, { id: postId });

      const metricDate = post?.metricsUpdatedAt
        ? dayjs(post.metricsUpdatedAt).format('YYYY-MM-DD')
        : dayjs().format('YYYY-MM-DD');

      return this.mapMetrics(post?.metrics, metricDate, false);
    } catch (err) {
      if (err instanceof RefreshToken) {
        throw err;
      }
      if (
        err instanceof BufferInsufficientScope ||
        err instanceof BufferUnavailable ||
        err instanceof BufferRateLimited ||
        err instanceof BadBody
      ) {
        return [];
      }
      return [];
    }
  }
}
