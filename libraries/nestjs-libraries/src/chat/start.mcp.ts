import type { ModuleRef } from '@nestjs/core';
import type { Router } from 'express';
import { Request, Response } from 'express';
import type { buildMcpServers } from './mcp.servers';
import { OrganizationService } from '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service';
import {
  OAuthService,
  selfHostedRelayEnabled,
} from '@gitroom/nestjs-libraries/database/prisma/oauth/oauth.service';
import { runWithContext } from './async.storage';
import { createOAuthMiddleware } from './oauth-middleware';
import { IntegrationManager, type SocialPlatform } from '@gitroom/nestjs-libraries/integrations/integration.manager';
const fixAcceptHeader = (req: Request) => {
  const value = 'application/json, text/event-stream';
  req.headers.accept = value;
  const idx = req.rawHeaders.findIndex((h) => h.toLowerCase() === 'accept');
  if (idx !== -1) {
    req.rawHeaders[idx + 1] = value;
  } else {
    req.rawHeaders.push('Accept', value);
  }
};

// 2026-07-28 clients hold a subscriptions/listen stream open for the whole
// session, and the tool list never changes - the stream ends once the
// subscription had time to be acknowledged
const endListenStream = (req: Request, res: Response) => {
  if (req.headers['mcp-method'] !== 'subscriptions/listen') {
    return;
  }

  const timer = setTimeout(() => res.end(), 10000);
  res.on('close', () => clearTimeout(timer));
};

const openAiOAuthClientId = process.env.OPENAI_OAUTH_CLIENT_ID?.trim();
const enableOidcEmailClaims = Boolean(openAiOAuthClientId);
// The static app HubSpot agents connect with, see OAuthService
const hubspotOAuthClientId = process.env.HUBSPOT_OAUTH_CLIENT_ID?.trim();
const oauthScopes = [
  ...(enableOidcEmailClaims ? ['openid', 'email'] : []),
  'mcp:read',
  'mcp:write',
];

export function startMcp(
  app: ModuleRef,
  router: Router,
  loadServers: () => ReturnType<typeof buildMcpServers>,
  forward?: (req: Request, res: Response) => Promise<void>
) {
  // Discovery, preflight and rejected credentials never need the tool graph.
  let pending: ReturnType<typeof buildMcpServers> | undefined;
  const servers = () =>
    (pending ??= loadServers().catch((error) => {
      pending = undefined;
      throw error;
    }));

  const organizationService = app.get(OrganizationService, { strict: false });
  const oauthService = app.get(OAuthService, { strict: false });
  const integrationManager = app.get(IntegrationManager, { strict: false });

  // platform: the one of a single-platform endpoint, see oauthResources
  const resolveAuth = async (token: string, platform?: string) => {
    if (token.startsWith('pos_')) {
      const authorization = await oauthService.getOrgByOAuthToken(
        token,
        platform
      );
      if (!authorization) return null;
      return authorization.organization;
    }
    return organizationService.getOrgByApiKey(token);
  };

  // PublicAuthMiddleware refuses an organization without a subscription. The
  // keyed endpoints below take the same API key and also serve the agent
  // (ask_postiz), so they refuse it too
  const noSubscription = (org: { subscription?: unknown }) =>
    !!process.env.STRIPE_SECRET_KEY && !org.subscription;

  // psh_ tokens: a self-hosted Postiz this server relays to (McpRelayService)
  const resolveSelfHosted = (token: string) =>
    oauthService.getSelfHostedByAccessToken(token);

  const backendUrl = process.env.NEXT_PUBLIC_OVERRIDE_BACKEND_URL || process.env.NEXT_PUBLIC_BACKEND_URL;

  // Two RFC 8414 path-based issuers backed by the same endpoints and code.
  // /mcp-oauth-chatgpt is what the ChatGPT app submission points at: it does
  // not advertise a registration_endpoint, so the OpenAI builder defaults to
  // the pre-defined client credentials instead of DCR (a fresh path, because
  // OpenAI kept serving its cached copy of the old /mcp-oauth metadata).
  // /mcp-oauth-dynamic keeps DCR for Claude, Cursor and every other
  // self-registering client.
  // HubSpot agents follow the 2025-03-26 MCP authorization spec: they read the
  // metadata from the domain root of the MCP url (no path issuer), connect with
  // a pre-registered client instead of DCR and require the refresh_token
  // grant, so the root is answered only when that client is configured
  const authorizationServers: Record<string, { issuer: string; registration: boolean; refresh: boolean }> = {
    '/mcp-oauth-chatgpt': {
      issuer: new URL('/mcp-oauth-chatgpt', process.env.NEXT_PUBLIC_BACKEND_URL!).toString(),
      registration: false,
      refresh: false,
    },
    '/mcp-oauth-dynamic': {
      issuer: new URL('/mcp-oauth-dynamic', process.env.NEXT_PUBLIC_BACKEND_URL!).toString(),
      registration: true,
      refresh: false,
    },
    ...(hubspotOAuthClientId
      ? {
          '/': {
            issuer: new URL(process.env.NEXT_PUBLIC_BACKEND_URL!).origin,
            registration: false,
            refresh: true,
          },
        }
      : {}),
  };

  const authorizationServerMetadata = (server: { issuer: string; registration: boolean; refresh: boolean }) => ({
    // RFC 8414: metadata served at /.well-known/oauth-authorization-server/<path>
    // belongs to the path-based issuer <backend>/<path>
    issuer: server.issuer,
    authorization_endpoint: `${process.env.FRONTEND_URL}/oauth/authorize`,
    token_endpoint: `${backendUrl}/oauth/token`,
    ...(server.registration && {
      registration_endpoint: `${backendUrl}/oauth/register`,
    }),
    ...(enableOidcEmailClaims && {
      userinfo_endpoint: `${backendUrl}/oauth/userinfo`,
    }),
    response_types_supported: ['code'],
    grant_types_supported: server.refresh
      ? ['authorization_code', 'refresh_token']
      : ['authorization_code'],
    token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: oauthScopes,
  });

  // Every OAuth-protected MCP path is its own RFC 9728 protected resource
  // (the token endpoint ignores the RFC 8707 resource param, so the issuers
  // above cover all of them)
  const createResourceMiddleware = (mcpPath: string, authorizationServer: string, platform?: string) =>
    createOAuthMiddleware({
      oauth: {
        resource: new URL(mcpPath, process.env.NEXT_PUBLIC_BACKEND_URL!).toString(),
        authorizationServers: [authorizationServers[authorizationServer].issuer],
        scopesSupported: oauthScopes,
        validateToken: async (token: string) => {
          const org = token.startsWith('psh_')
            ? await resolveSelfHosted(token)
            : await resolveAuth(token, platform);
          if (!org) {
            return { valid: false, error: 'invalid_token', errorDescription: 'Invalid API Key or OAuth token' };
          }
          return { valid: true, subject: token };
        },
      },
      mcpPath,
    });

  const oauthResources: Record<
    string,
    {
      middleware: ReturnType<typeof createOAuthMiddleware>;
      claude?: boolean;
      platform?: SocialPlatform;
    }
  > = {
    // ChatGPT app submission (pre-defined client credentials, no DCR)
    '/mcp-oauth-chatgpt': { middleware: createResourceMiddleware('/mcp-oauth-chatgpt', '/mcp-oauth-chatgpt') },
    // Former ChatGPT path, kept for connectors that were created against it
    '/mcp-oauth': { middleware: createResourceMiddleware('/mcp-oauth', '/mcp-oauth-dynamic') },
    // Claude connector directory submission
    '/mcp-oauth-claude': { middleware: createResourceMiddleware('/mcp-oauth-claude', '/mcp-oauth-dynamic'), claude: true },
    // Clients that register themselves through DCR (/oauth/register) - not
    // directory-reviewed, so they get the full toolset (media generation included)
    '/mcp-oauth-dynamic': { middleware: createResourceMiddleware('/mcp-oauth-dynamic', '/mcp-oauth-dynamic') },
  };

  // The same two endpoints for every platform (/mcp-oauth-dynamic-linkedin,
  // /mcp-oauth-claude-linkedin): scheduling and analytics of its channels only.
  // The tools are built for the platform, and one that can't be limited to it
  // (media generation, clipping) is left out, so both serve the same tools.
  // No self-hosted server: an instance can't limit a connection to a platform
  for (const platform of integrationManager.getPlatforms()) {
    // Its own issuer: clients register once per issuer, and a client holds one
    // token per organization, so connecting a second platform with the same
    // registration would disconnect the first one
    const issuerPath = `/mcp-oauth-dynamic-${platform.identifier}`;
    authorizationServers[issuerPath] = {
      issuer: new URL(issuerPath, process.env.NEXT_PUBLIC_BACKEND_URL!).toString(),
      registration: true,
      refresh: false,
    };

    for (const path of ['/mcp-oauth-dynamic', '/mcp-oauth-claude']) {
      const mcpPath = `${path}-${platform.identifier}`;
      oauthResources[mcpPath] = {
        middleware: createResourceMiddleware(mcpPath, issuerPath, platform.identifier),
        platform,
      };
    }
  }

  if (process.env.OPENAI_APP_CHALLANGE) {
    router.use('/.well-known/openai-apps-challenge', (req: Request, res: Response) => {
      res.setHeader('Content-Type', 'text/plain');
      res.send(process.env.OPENAI_APP_CHALLANGE);
    });
  }

  // Muse connector verification: the challenge token is both the last path
  // segment and the value of the plain-text file
  const museChallenge = process.env.MUSE_CHALLENGE?.trim();
  if (museChallenge) {
    router.use('/.well-known/muse-challenge', (req: Request, res: Response, next: () => void) => {
      if (req.path !== `/${museChallenge}`) {
        next();
        return;
      }

      res.setHeader('Content-Type', 'text/plain');
      res.send(`muse-challenge=${museChallenge}`);
    });
  }

  router.use('/.well-known/oauth-protected-resource', async (req: Request, res: Response, next: () => void) => {
    // Only the paths in oauthResources are OAuth-protected.
    // Answering discovery on any other path (including the root, which clients
    // fall back to) makes them demand OAuth for /mcp/:id too
    const resource = oauthResources[req.path];
    if (!resource) {
      next();
      return;
    }

    const url = new URL('/.well-known/oauth-protected-resource', process.env.NEXT_PUBLIC_BACKEND_URL);
    await resource.middleware(req, res, url);
  });

  router.use('/.well-known/oauth-authorization-server', async (req: Request, res: Response, next: () => void) => {
    const server = authorizationServers[req.path];
    if (!server) {
      next();
      return;
    }

    res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.writeHead(204);
      res.end();
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'max-age=3600');
    res.json(authorizationServerMetadata(server));
  });

  router.use('/.well-known/openid-configuration', async (req: Request, res: Response, next: () => void) => {
    const server = authorizationServers[req.path];
    // the root issuer is HubSpot's, which never gets email claims
    if (!server || !enableOidcEmailClaims || req.path === '/') {
      next();
      return;
    }

    res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.writeHead(204);
      res.end();
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'max-age=3600');
    res.json({
      ...authorizationServerMetadata(server),
      subject_types_supported: ['public'],
      claims_supported: ['sub', 'email', 'email_verified'],
    });
  });

  router.use(Object.keys(oauthResources), async (req: Request, res: Response, next: () => void) => {
    // Skip if this is the /mcp/:id route
    if (req.path !== '/' && req.path !== '') {
      next();
      return;
    }

    // baseUrl is the mount path that matched, e.g. /mcp-oauth-claude (Express
    // matches any letter case)
    const mcpPath = req.baseUrl.toLowerCase();
    const { middleware, claude, platform } = oauthResources[mcpPath];
    const url = new URL(mcpPath, process.env.NEXT_PUBLIC_BACKEND_URL);

    const result = await middleware(req, res, url);
    if (!result.proceed) return;

    const token = result.tokenValidation?.subject;
    // a self-hosted connection has no organization here
    const selfHosted = token!.startsWith('psh_');
    const relay = selfHosted ? await resolveSelfHosted(token!) : undefined;
    const auth = selfHosted ? undefined : await resolveAuth(token!, platform?.identifier);
    if (!auth && !(relay && !platform && selfHostedRelayEnabled())) {
      res.status(401).json({ error: 'invalid_token', error_description: 'Could not resolve organization' });
      return;
    }

    if (forward) return forward(req, res);
    const pool = await servers();
    const mcpServer = platform
      ? await pool.platformServer(platform)
      : claude ? pool.claudeOauthServer : pool.oauthServer;
    const selfHostedServer = claude ? pool.claudeSelfHostedServer : pool.selfHostedServer;
    endListenStream(req, res);
    fixAcceptHeader(req);
    await runWithContext({ requestId: token!, auth, relay: relay || undefined }, async () => {
      await (relay ? selfHostedServer! : mcpServer).startHTTP({
        url: url,
        httpPath: url.pathname,
        req,
        res,
      });
    });
  });

  router.use('/mcp', async (req: Request, res: Response, next: () => void) => {
    // Skip if this is the /mcp/:id route
    if (req.path !== '/' && req.path !== '') {
      next();
      return;
    }

    // @ts-ignore
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Expose-Headers', '*');

    if (req.method === 'OPTIONS') {
      res.sendStatus(200);
      return;
    }

    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token) {
      res.status(401).send('Missing Authorization header');
      return;
    }

    // @ts-ignore
    req.auth = await resolveAuth(token);
    // @ts-ignore
    if (!req.auth) {
      res.status(401).send('Invalid API Key or OAuth token');
      return;
    }

    // @ts-ignore
    if (noSubscription(req.auth)) {
      res.status(402).send('No subscription found');
      return;
    }

    if (forward) return forward(req, res);
    const { server } = await servers();
    const url = new URL('/mcp', process.env.NEXT_PUBLIC_BACKEND_URL);

    endListenStream(req, res);
    fixAcceptHeader(req);
    // @ts-ignore
    await runWithContext({ requestId: token, auth: req.auth }, async () => {
      await server.startHTTP({
        url,
        httpPath: url.pathname,
        req,
        res,
      });
    });
  });

  router.use('/mcp/:id', async (req: Request, res: Response) => {
    // @ts-ignore
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Expose-Headers', '*');

    if (req.method === 'OPTIONS') {
      res.sendStatus(200);
      return;
    }

    // @ts-ignore
    req.auth = await organizationService.getOrgByApiKey(req.params.id);
    // @ts-ignore
    if (!req.auth) {
      res.status(400).send('Invalid API Key');
      return;
    }

    // @ts-ignore
    if (noSubscription(req.auth)) {
      res.status(402).send('No subscription found');
      return;
    }

    if (forward) return forward(req, res);
    const { server } = await servers();
    const url = new URL(
      `/mcp/${req.params.id}`,
      process.env.NEXT_PUBLIC_BACKEND_URL
    );

    endListenStream(req, res);
    fixAcceptHeader(req);
    await runWithContext(
      // @ts-ignore
      { requestId: req.params.id, auth: req.auth },
      async () => {
        await server.startHTTP({
          url,
          httpPath: url.pathname,
          req,
          res,
        });
      }
    );
  });

  router.use(['/sse/:id', '/message/:id'], async (req: Request, res: Response) => {
    // @ts-ignore
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Expose-Headers', '*');

    if (req.method === 'OPTIONS') {
      res.sendStatus(200);
      return;
    }

    // @ts-ignore
    req.auth = await organizationService.getOrgByApiKey(req.params.id);
    // @ts-ignore
    if (!req.auth) {
      res.status(400).send('Invalid API Key');
      return;
    }

    // @ts-ignore
    if (noSubscription(req.auth)) {
      res.status(402).send('No subscription found');
      return;
    }

    if (forward) return forward(req, res);
    const { createSse } = await servers();
    const url = new URL(req.originalUrl, process.env.NEXT_PUBLIC_BACKEND_URL);

    await runWithContext(
      // @ts-ignore
      { requestId: req.params.id, auth: req.auth },
      async () => {
        await createSse().startSSE({
          url,
          ssePath: `/sse/${req.params.id}`,
          messagePath: `/message/${req.params.id}`,
          req,
          res,
        });
      }
    );
  });
}
