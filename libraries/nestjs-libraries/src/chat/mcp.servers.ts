import type { SocialPlatform } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import type { ModuleRef } from '@nestjs/core';
import { selfHostedRelayEnabled } from '@gitroom/nestjs-libraries/database/prisma/oauth/oauth.service';
import { MastraService } from '@gitroom/nestjs-libraries/chat/mastra.service';
import { LoadToolsService } from '@gitroom/nestjs-libraries/chat/load.tools.service';
import { AppResource, MCPServer, MCPServerResources } from '@mastra/mcp';
import { UPLOAD_WIDGET_URI, uploadWidgetHtml } from '@gitroom/nestjs-libraries/chat/ui/upload.widget';
import { CLIPPING_WIDGET_URI, clippingWidgetHtml } from '@gitroom/nestjs-libraries/chat/ui/clipping.widget';
import { ANALYTICS_WIDGET_URI, analyticsWidgetHtml } from '@gitroom/nestjs-libraries/chat/ui/analytics.widget';
import { POSTS_WIDGET_URI, postsWidgetHtml } from '@gitroom/nestjs-libraries/chat/ui/posts.widget';
import { UploadFactory } from '@gitroom/nestjs-libraries/upload/upload.factory';
import { McpRelayService } from '@gitroom/nestjs-libraries/chat/mcp.relay.service';

// A widget without preferredDisplayMode stays in the conversation. Claude
// reads it from _meta.ui (its own extension: the widget moves to the side
// panel), ChatGPT from _meta["openai/ui"], see withOpenAiMeta
type WidgetMeta = NonNullable<AppResource['meta']> & {
  preferredDisplayMode?: 'fullscreen';
};

export async function buildMcpServers(app: ModuleRef) {
  const mastraService = app.get(MastraService, { strict: false });
  const loadToolsService = app.get(LoadToolsService, { strict: false });
  const mcpRelayService = app.get(McpRelayService, { strict: false });
  const mastra = await mastraService.mastra();
  const agent = mastra.getAgent('postiz');
  const agentTools = await agent.listTools();
  const tools = {
    ...agentTools,
    // tools that only make sense inside an MCP host (ui:// widgets)
    ...(await loadToolsService.loadTools(true)),
  };

  // The Claude connector directory does not accept AI media generation tools,
  // so the directory-facing endpoint hides them. Direct connections
  // (/mcp, /mcp/:id, /sse/:id) and the ChatGPT app keep the full toolset.
  const claudeHiddenTools = [
    'generateImageTool',
    'generateVideoTool',
    'videoStatusTool',
    'generateVideoOptions',
    'videoFunctionTool',
    // clipping renders new videos (AI picked cuts, burned-in captions)
    'clippingTool',
    'clippingStatusTool',
    'clippingWidgetTicketTool',
  ];
  const withoutClaudeHidden = <T extends Record<string, unknown>>(source: T) =>
    Object.fromEntries(
      Object.entries(source).filter(([name]) => !claudeHiddenTools.includes(name))
    ) as T;
  const claudeTools = withoutClaudeHidden(tools);

  const backendUrl = process.env.NEXT_PUBLIC_OVERRIDE_BACKEND_URL || process.env.NEXT_PUBLIC_BACKEND_URL;
  // An invalid bucket URL only costs the widget its thumbnails.
  let storageOrigin: string | undefined;
  try {
    storageOrigin = new URL(UploadFactory.createStorage().publicUrl!('')).origin;
  } catch (err) {}
  // the platform icons are served by the app
  const frontendOrigin = new URL(process.env.FRONTEND_URL!).origin;

  // MCP Apps widgets (ui:// resources). They run in the host's sandboxed iframe,
  // which can only reach the domains listed in the csp
  const appResources: Record<string, AppResource & { html: string; meta: WidgetMeta }> = {
    [UPLOAD_WIDGET_URI]: {
      name: 'Upload Media',
      description: 'Upload an image or video from the device to the media library',
      html: uploadWidgetHtml(backendUrl!),
      meta: {
        csp: { connectDomains: [new URL(backendUrl!).origin] },
        // the "Copy link" button of the uploaded media
        permissions: { clipboardWrite: {} },
        prefersBorder: true,
        preferredDisplayMode: 'fullscreen',
      },
    },
    [ANALYTICS_WIDGET_URI]: {
      name: 'Analytics',
      description: 'The analytics of a channel or of a post, as tiles and a chart',
      html: analyticsWidgetHtml(process.env.FRONTEND_URL!),
      meta: {
        // the platform icon of a post comes from the app
        csp: { resourceDomains: [frontendOrigin] },
        prefersBorder: true,
        preferredDisplayMode: 'fullscreen',
      },
    },
    [POSTS_WIDGET_URI]: {
      name: 'Posts',
      description: 'Posts listed or just created, by day, with a link to their preview',
      html: postsWidgetHtml(process.env.FRONTEND_URL!),
      meta: {
        // the platform icons come from the app, the pictures of the posts and
        // of the channels from wherever the storage serves files; a channel
        // picture on Cloudflare Images is kept there (IntegrationService)
        csp: {
          resourceDomains: [
            frontendOrigin,
            ...(storageOrigin && storageOrigin !== frontendOrigin ? [storageOrigin] : []),
            'https://imagedelivery.net',
          ],
        },
        // no frame: the widget is transparent and its tiles take the host's
        // colors, so it sits in the conversation like the host's own cards
        prefersBorder: false,
        // created posts open big; postsListTool shares the widget, so a list
        // opens big too, also the lookup before an edit or post analytics
        preferredDisplayMode: 'fullscreen',
      },
    },
    ...(UploadFactory.clippingEnabled()
      ? {
          [CLIPPING_WIDGET_URI]: {
            name: 'Video Clipping',
            description: 'Progress of a video clipping and the clips it made',
            html: clippingWidgetHtml(backendUrl!),
            meta: {
              csp: {
                connectDomains: [new URL(backendUrl!).origin],
                // the thumbnails of the clips live wherever the storage serves files
                ...(storageOrigin ? { resourceDomains: [storageOrigin] } : {}),
              },
              // the "Copy link" button of a clip
              permissions: { clipboardWrite: {} },
              prefersBorder: true,
              preferredDisplayMode: 'fullscreen',
            },
          },
        }
      : {}),
  };

  // ChatGPT reads its own widget settings from _meta["openai/ui"] of the
  // resources/read item, and appResources can only write _meta.ui. The same
  // widgets are registered again as plain resources with both keys: Mastra
  // serves a uri from `resources` before the one from `appResources` (which
  // stays: it is what advertises the MCP Apps extension).
  // Without an openai/ui ChatGPT opens a widget inline; with one it picks
  // fullscreen unless the preference says otherwise, so a widget that stays
  // in the conversation gets none
  const withOpenAiMeta = (widgets: typeof appResources): MCPServerResources => ({
    listResources: async () =>
      Object.entries(widgets).map(([uri, widget]) => ({
        uri,
        name: widget.name,
        description: widget.description,
        // the MCP Apps mime type appResources uses
        mimeType: 'text/html;profile=mcp-app',
        _meta: {
          ui: widget.meta,
          ...(widget.meta.preferredDisplayMode
            ? { 'openai/ui': { preferredDisplayMode: widget.meta.preferredDisplayMode } }
            : {}),
        },
      })),
    getResourceContent: async ({ uri }) => ({ text: widgets[uri].html }),
  });
  const openAiResources = withOpenAiMeta(appResources);

  const serverConfig = {
    name: 'Postiz MCP',
    version: '1.0.0',
    tools,
    agents: { postiz: agent },
    appResources,
    resources: openAiResources,
  };

  const server = new MCPServer({ ...serverConfig, legacy: 'stateless' });

  // The directory-facing servers don't register the agent - it would be
  // exposed as an annotation-less catch-all ask_postiz tool, which the
  // ChatGPT and Claude directory reviews reject
  const oauthServer = new MCPServer({
    name: 'Postiz MCP',
    version: '1.0.0',
    legacy: 'stateless',
    tools,
    appResources,
    resources: openAiResources,
  });

  // a widget of a hidden tool is hidden with it, and ChatGPT never connects
  // here, so the widgets keep only their _meta.ui (no openAiResources)
  const { [CLIPPING_WIDGET_URI]: hiddenWidget, ...claudeAppResources } = appResources;

  const claudeOauthServer = new MCPServer({
    name: 'Postiz MCP',
    version: '1.0.0',
    legacy: 'stateless',
    tools: claudeTools,
    appResources: claudeAppResources,
  });

  // Self-hosted connections, built from the agent tools so the ui:// widgets
  // (which upload to this server) are left out
  let selfHostedServer: MCPServer | undefined;
  let claudeSelfHostedServer: MCPServer | undefined;
  if (selfHostedRelayEnabled()) {
    const selfHostedTools = mcpRelayService.tools(agentTools);
    selfHostedServer = new MCPServer({
      name: 'Postiz MCP',
      version: '1.0.0',
      legacy: 'stateless',
      tools: selfHostedTools,
    });
    claudeSelfHostedServer = new MCPServer({
      name: 'Postiz MCP',
      version: '1.0.0',
      legacy: 'stateless',
      tools: withoutClaudeHidden(selfHostedTools),
    });
  }

  // The main endpoints never need the per-platform tool sets.
  const platformServers = new Map<string, Promise<MCPServer>>();
  const createPlatformServer = async (platform: SocialPlatform) => {
    return new MCPServer({
      name: `Postiz MCP - ${platform.name}`,
      version: '1.0.0',
      legacy: 'stateless',
      tools: {
        ...(await loadToolsService.loadTools(false, platform)),
        ...(await loadToolsService.loadTools(true, platform)),
      },
      appResources: claudeAppResources,
      resources: withOpenAiMeta(claudeAppResources),
    });
  };

  return {
    platformServer(platform: SocialPlatform) {
      const key = platform.identifier;
      if (!platformServers.has(key)) {
        platformServers.set(key, createPlatformServer(platform).catch((error) => {
          platformServers.delete(key);
          throw error;
        }));
      }
      return platformServers.get(key)!;
    },
    server,
    oauthServer,
    claudeOauthServer,
    selfHostedServer,
    claudeSelfHostedServer,
    createSse: () => new MCPServer(serverConfig),
  };
}
