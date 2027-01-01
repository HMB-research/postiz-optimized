import 'reflect-metadata';

import { Injectable } from '@nestjs/common';
import { SocialProvider } from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { SocialAbstract } from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { AutomationActionParams } from '@gitroom/nestjs-libraries/integrations/automation.decorator';

type Provider = SocialAbstract & SocialProvider;

// Queue registration and ID lookups must not initialize every provider SDK.
// Resolve each concrete class once, including its decorators and prototype.
function lazyProvider(
  identifier: string,
  maxConcurrentJob: number,
  factory: () => Provider
): Provider {
  let instance: Provider;
  const load = () => (instance ??= factory());
  return new Proxy({ identifier, maxConcurrentJob } as Provider, {
    get(target, key) {
      if (key === 'identifier' || key === 'maxConcurrentJob')
        return target[key];
      const provider = load();
      const value = Reflect.get(provider, key);
      return typeof value === 'function' && key !== 'constructor' && key !== 'dto'
        ? value.bind(provider)
        : value;
    },
    has(target, key) {
      return key in target || key in load();
    },
    set(_target, key, value) {
      return Reflect.set(load(), key, value);
    },
  });
}

export const socialIntegrationList: Provider[] = [
  lazyProvider(
    'x',
    10,
    () =>
      new (
        require('./social/x.provider') as typeof import('./social/x.provider')
      ).XProvider()
  ),
  lazyProvider(
    'linkedin',
    8,
    () =>
      new (
        require('./social/linkedin.provider') as typeof import('./social/linkedin.provider')
      ).LinkedinProvider()
  ),
  lazyProvider(
    'linkedin-page',
    2,
    () =>
      new (
        require('./social/linkedin.page.provider') as typeof import('./social/linkedin.page.provider')
      ).LinkedinPageProvider()
  ),
  lazyProvider(
    'reddit',
    1,
    () =>
      new (
        require('./social/reddit.provider') as typeof import('./social/reddit.provider')
      ).RedditProvider()
  ),
  lazyProvider(
    'instagram',
    400,
    () =>
      new (
        require('./social/instagram.provider') as typeof import('./social/instagram.provider')
      ).InstagramProvider()
  ),
  lazyProvider(
    'instagram-standalone',
    200,
    () =>
      new (
        require('./social/instagram.standalone.provider') as typeof import('./social/instagram.standalone.provider')
      ).InstagramStandaloneProvider()
  ),
  lazyProvider(
    'facebook',
    500,
    () =>
      new (
        require('./social/facebook.provider') as typeof import('./social/facebook.provider')
      ).FacebookProvider()
  ),
  lazyProvider(
    'threads',
    20,
    () =>
      new (
        require('./social/threads.provider') as typeof import('./social/threads.provider')
      ).ThreadsProvider()
  ),
  lazyProvider(
    'youtube',
    200,
    () =>
      new (
        require('./social/youtube.provider') as typeof import('./social/youtube.provider')
      ).YoutubeProvider()
  ),
  lazyProvider(
    'gmb',
    3,
    () =>
      new (
        require('./social/gmb.provider') as typeof import('./social/gmb.provider')
      ).GmbProvider()
  ),
  lazyProvider(
    'tiktok',
    10000,
    () =>
      new (
        require('./social/tiktok.provider') as typeof import('./social/tiktok.provider')
      ).TiktokProvider()
  ),
  lazyProvider(
    'tiktok-business',
    10000,
    () =>
      new (
        require('./social/tiktok.business.provider') as typeof import('./social/tiktok.business.provider')
      ).TiktokBusinessProvider()
  ),
  lazyProvider(
    'pinterest',
    10,
    () =>
      new (
        require('./social/pinterest.provider') as typeof import('./social/pinterest.provider')
      ).PinterestProvider()
  ),
  lazyProvider(
    'dribbble',
    3,
    () =>
      new (
        require('./social/dribbble.provider') as typeof import('./social/dribbble.provider')
      ).DribbbleProvider()
  ),
  lazyProvider(
    'discord',
    5,
    () =>
      new (
        require('./social/discord.provider') as typeof import('./social/discord.provider')
      ).DiscordProvider()
  ),
  lazyProvider(
    'slack',
    10,
    () =>
      new (
        require('./social/slack.provider') as typeof import('./social/slack.provider')
      ).SlackProvider()
  ),
  lazyProvider(
    'kick',
    3,
    () =>
      new (
        require('./social/kick.provider') as typeof import('./social/kick.provider')
      ).KickProvider()
  ),
  lazyProvider(
    'twitch',
    5,
    () =>
      new (
        require('./social/twitch.provider') as typeof import('./social/twitch.provider')
      ).TwitchProvider()
  ),
  lazyProvider(
    'mastodon',
    10,
    () =>
      new (
        require('./social/mastodon.provider') as typeof import('./social/mastodon.provider')
      ).MastodonProvider()
  ),
  lazyProvider(
    'bluesky',
    6,
    () =>
      new (
        require('./social/bluesky.provider') as typeof import('./social/bluesky.provider')
      ).BlueskyProvider()
  ),
  lazyProvider(
    'lemmy',
    3,
    () =>
      new (
        require('./social/lemmy.provider') as typeof import('./social/lemmy.provider')
      ).LemmyProvider()
  ),
  lazyProvider(
    'wrapcast',
    3,
    () =>
      new (
        require('./social/farcaster.provider') as typeof import('./social/farcaster.provider')
      ).FarcasterProvider()
  ),
  lazyProvider(
    'telegram',
    3,
    () =>
      new (
        require('./social/telegram.provider') as typeof import('./social/telegram.provider')
      ).TelegramProvider()
  ),
  lazyProvider(
    'nostr',
    5,
    () =>
      new (
        require('./social/nostr.provider') as typeof import('./social/nostr.provider')
      ).NostrProvider()
  ),
  lazyProvider(
    'vk',
    5,
    () =>
      new (
        require('./social/vk.provider') as typeof import('./social/vk.provider')
      ).VkProvider()
  ),
  lazyProvider(
    'medium',
    3,
    () =>
      new (
        require('./social/medium.provider') as typeof import('./social/medium.provider')
      ).MediumProvider()
  ),
  lazyProvider(
    'devto',
    3,
    () =>
      new (
        require('./social/dev.to.provider') as typeof import('./social/dev.to.provider')
      ).DevToProvider()
  ),
  lazyProvider(
    'hashnode',
    3,
    () =>
      new (
        require('./social/hashnode.provider') as typeof import('./social/hashnode.provider')
      ).HashnodeProvider()
  ),
  lazyProvider(
    'wordpress',
    8,
    () =>
      new (
        require('./social/wordpress.provider') as typeof import('./social/wordpress.provider')
      ).WordpressProvider()
  ),
  lazyProvider(
    'listmonk',
    100,
    () =>
      new (
        require('./social/listmonk.provider') as typeof import('./social/listmonk.provider')
      ).ListmonkProvider()
  ),
  lazyProvider(
    'moltbook',
    100,
    () =>
      new (
        require('./social/moltbook.provider') as typeof import('./social/moltbook.provider')
      ).MoltbookProvider()
  ),
  lazyProvider(
    'whop',
    3,
    () =>
      new (
        require('./social/whop.provider') as typeof import('./social/whop.provider')
      ).WhopProvider()
  ),
  lazyProvider(
    'skool',
    1,
    () =>
      new (
        require('./social/skool.provider') as typeof import('./social/skool.provider')
      ).SkoolProvider()
  ),
  lazyProvider(
    'mewe',
    1,
    () =>
      new (
        require('./social/mewe.provider') as typeof import('./social/mewe.provider')
      ).MeweProvider()
  ),
  lazyProvider(
    'tumblr',
    3,
    () =>
      new (
        require('./social/tumblr.provider') as typeof import('./social/tumblr.provider')
      ).TumblrProvider()
  ),
  lazyProvider(
    'buffer',
    3,
    () =>
      new (
        require('./social/buffer.provider') as typeof import('./social/buffer.provider')
      ).BufferProvider()
  ),
];

// A platform and the providers of its channels, LinkedIn: linkedin and
// linkedin-page
export interface SocialPlatform {
  identifier: string;
  name: string;
  providers: string[];
}

@Injectable()
export class IntegrationManager {
  // Both are env-driven so cloud and self-hosted instances can differ:
  // HIDDEN_PROVIDERS ("tiktok,x") hides providers from the add-channel screen,
  // MIGRATE_PROVIDERS ("tiktok:tiktok-business") routes a reconnect of the old
  // provider through the new provider's OAuth and migrates the channel in
  // place, keeping its id, scheduled posts and settings.
  isHiddenProvider(identifier: string) {
    return (process.env.HIDDEN_PROVIDERS || '')
      .split(',')
      .map((p) => p.trim())
      .includes(identifier);
  }

  // Note: a target provider that implements `reConnect` is not supported - the
  // connect callback would run reConnect with the old app-scoped id before the
  // migration is attempted.
  getMigrationTarget(identifier: string): string | undefined {
    const [, target] =
      (process.env.MIGRATE_PROVIDERS || '')
        .split(',')
        .map((p) => p.trim().split(':'))
        .find(([from, to]) => from === identifier && !!to) || [];

    return target &&
      target !== identifier &&
      this.getAllowedSocialsIntegrations().includes(target)
      ? target
      : undefined;
  }

  // Reverse lookup of MIGRATE_PROVIDERS: the providers whose channels a fresh
  // connect of `identifier` should adopt instead of creating a duplicate.
  getMigrationSources(identifier: string): string[] {
    return (process.env.MIGRATE_PROVIDERS || '')
      .split(',')
      .map((p) => p.trim().split(':'))
      .filter(
        ([from, to]) =>
          to === identifier &&
          !!from &&
          from !== identifier &&
          this.getAllowedSocialsIntegrations().includes(from)
      )
      .map(([from]) => from);
  }

  async getAllIntegrations() {
    return {
      social: await Promise.all(
        socialIntegrationList
          .filter((p) => !this.isHiddenProvider(p.identifier))
          .map(async (p) => ({
            name: p.name,
            identifier: p.identifier,
            toolTip: p.toolTip,
            editor: p.editor,
            isExternal: !!p.externalUrl,
            isWeb3: !!p.isWeb3,
            isChromeExtension: !!p.isChromeExtension,
            analyticsDays: p.analyticsDays?.() || [],
            ...(p.extensionCookies
              ? { extensionCookies: p.extensionCookies }
              : {}),
            ...(p.customFields ? { customFields: await p.customFields() } : {}),
          }))
      ),
      article: [] as any[],
    };
  }

  getAllTools(): {
    [key: string]: {
      description: string;
      dataSchema: any;
      methodName: string;
    }[];
  } {
    return socialIntegrationList.reduce(
      (all, current) => ({
        ...all,
        // mcp is for getPlatformTools, not for the readers of this list
        [current.identifier]: (
          Reflect.getMetadata('custom:tool', current.constructor.prototype) ||
          []
        ).map(({ mcp, ...tool }: any) => tool),
      }),
      {}
    );
  }

  // The @Tool methods of a platform, each one as a tool of its own. providers
  // are the ones that have it: instagram-standalone can't search audio
  getPlatformTools(platform: SocialPlatform) {
    return socialIntegrationList
      .filter((p) => platform.providers.includes(p.identifier))
      .reduce(
        (all, current) => {
          for (const { mcp, ...tool } of Reflect.getMetadata(
            'custom:tool',
            current.constructor.prototype
          ) || []) {
            const name = mcp.name || tool.methodName;
            const exists = all.find(
              (p) => p.name === name && p.methodName === tool.methodName
            );
            if (exists) {
              exists.providers.push(current.identifier);
              continue;
            }

            all.push({
              ...tool,
              ...mcp,
              name,
              providers: [current.identifier],
            });
          }

          return all;
        },
        [] as {
          name: string;
          title: string;
          description: string;
          dataSchema: { key: string; type: string; description: string }[];
          methodName: string;
          optional?: string[];
          providers: string[];
        }[]
      );
  }

  // POST /integrations/function runs a provider method by name with the
  // channel's token as its first argument, so only @Tool methods and the ones
  // marked @DashboardFunction may be run that way.
  isDashboardCallable(provider: SocialProvider, methodName: string) {
    if (typeof (provider as any)[methodName] !== 'function') {
      return false;
    }

    const isTool = this.getAllTools()[provider.identifier]?.some(
      (p) => p.methodName === methodName
    );

    return (
      isTool ||
      !!Reflect.getMetadata(
        'custom:dashboard_function',
        provider.constructor.prototype,
        methodName
      )
    );
  }

  getAllRulesDescription(): {
    [key: string]: string;
  } {
    return socialIntegrationList.reduce(
      (all, current) => ({
        ...all,
        [current.identifier]:
          Reflect.getMetadata(
            'custom:rules:description',
            current.constructor
          ) || '',
      }),
      {}
    );
  }

  getAllPlugs() {
    return socialIntegrationList
      .map((p) => {
        return {
          name: p.name,
          identifier: p.identifier,
          plugs: (
            Reflect.getMetadata('custom:plug', p.constructor.prototype) || []
          )
            .filter((f: any) => !f.disabled)
            .map((p: any) => ({
              ...p,
              fields: p.fields.map((c: any) => ({
                ...c,
                validation: c?.validation?.toString(),
              })),
            })),
        };
      })
      .filter((f) => f.plugs.length);
  }

  // The providers that can run automations and the actions each one has
  getAllAutomations(): {
    name: string;
    identifier: string;
    actions: (AutomationActionParams & { methodName: string })[];
  }[] {
    return socialIntegrationList
      .filter(
        (p) => !!p.automationEvents && !this.isHiddenProvider(p.identifier)
      )
      .map((p) => ({
        name: p.name,
        identifier: p.identifier,
        actions:
          Reflect.getMetadata('custom:automation', p.constructor.prototype) ||
          [],
      }))
      .filter((p) => p.actions.length);
  }

  getInternalPlugs(providerName: string) {
    const p = socialIntegrationList.find((p) => p.identifier === providerName)!;
    return {
      internalPlugs:
        (
          Reflect.getMetadata(
            'custom:internal_plug',
            p.constructor.prototype
          ) || []
        ).filter((f: any) => !f.disabled) || [],
    };
  }

  getAllowedSocialsIntegrations() {
    return socialIntegrationList.map((p) => p.identifier);
  }

  // The providers grouped by platform: the part before the dash, the same one
  // that names the task queue of a post
  getPlatforms(): SocialPlatform[] {
    return socialIntegrationList.reduce((all, current) => {
      const identifier = current.identifier.split('-')[0].toLowerCase();
      const platform = all.find((p) => p.identifier === identifier);
      if (platform) {
        platform.providers.push(current.identifier);
        return all;
      }

      return [
        ...all,
        {
          identifier,
          // some names carry the login type on a second line
          get name() {
            return current.name.split('\n')[0];
          },
          providers: [current.identifier],
        },
      ];
    }, [] as SocialPlatform[]);
  }

  // Providers that connect with a plain redirect to the platform - nothing to
  // type or install first - so following a link is enough (the same ones the
  // invite links of the add-channel screen offer)
  getLinkableSocialsIntegrations() {
    return socialIntegrationList
      .filter(
        (p) =>
          !this.isHiddenProvider(p.identifier) &&
          !p.externalUrl &&
          !p.customFields &&
          !p.isWeb3 &&
          !p.isChromeExtension
      )
      .map((p) => p.identifier);
  }
  getSocialIntegration(integration: string): SocialProvider {
    return socialIntegrationList.find((i) => i.identifier === integration)!;
  }
}
