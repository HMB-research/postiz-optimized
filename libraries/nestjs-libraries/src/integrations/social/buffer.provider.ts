import {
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
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { setHeartbeatDetails } from '@gitroom/nestjs-libraries/temporal/temporal.heartbeat';
import dayjs from 'dayjs';
import { Integration } from '@prisma/client';
import { timer } from '@gitroom/helpers/utils/timer';
import { hasExtension } from '@gitroom/helpers/utils/has.extension';
import { Rules } from '@gitroom/nestjs-libraries/chat/rules.description.decorator';

const BUFFER_API = 'https://api.buffer.com';

const ACCOUNT_QUERY = `query { account { id organizations { id name } } }`;

const CHANNELS_QUERY = `query($org: OrganizationId!) { channels(input: { organizationId: $org }) { id name displayName service avatar isDisconnected isLocked } }`;

const CREATE_POST_MUTATION = `mutation($input: CreatePostInput!) { createPost(input: $input) { __typename ... on PostActionSuccess { post { id status externalLink error { message } } } ... on MutationError { message } } }`;

const POST_QUERY = `query($id: PostId!) { post(input: { id: $id }) { id status externalLink error { message } } }`;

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

@Rules(
  'Buffer publishes the post to one channel of a Buffer account, the limits of the platform behind that channel (X, LinkedIn, Bluesky...) apply',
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

  // The integration's stored data does not hold the Buffer channel service
  // here, so the shortest common limit (X) applies to every channel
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
    };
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

  // The editor sends a single item (comments: false), so only the first is
  // published
  private async createPost(
    apiKey: string,
    channelId: string,
    postDetails: PostDetails[],
  ): Promise<BufferPost> {
    const [firstPost] = postDetails;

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
}
