import { Injectable, NotImplementedException } from '@nestjs/common';
import { LazyModuleLoader, ModuleRef } from '@nestjs/core';
import { Router } from 'express';
import { optionalWorker } from './lite-worker';

const rethrowOptional = (error: any): never => {
  if (error?.code === 'MODULE_NOT_FOUND') {
    throw new NotImplementedException(
      'Optional AI/MCP services are not installed in this Lite image'
    );
  }
  throw error;
};

// Keep a single in-flight initialization for simultaneous first requests.
@Injectable()
export class OptionalServices {
  readonly worker = optionalWorker();

  onModuleDestroy() {
    this.worker?.close();
  }

  private chatModule?: Promise<ModuleRef>;
  private agentModule?: Promise<ModuleRef>;
  private router?: Promise<Router>;

  constructor(
    private readonly loader: LazyModuleLoader,
    private readonly root: ModuleRef
  ) {}

  private chat() {
    return (this.chatModule ??= this.loader
      .load(
        async () =>
          (
            await import('../../../libraries/nestjs-libraries/src/chat/chat.module')
          ).ChatModule
      )
      .catch((error): never => {
        this.chatModule = undefined;
        return rethrowOptional(error);
      }));
  }

  private agents() {
    return (this.agentModule ??= this.loader
      .load(
        async () =>
          (
            await import('../../../libraries/nestjs-libraries/src/agent/agent.module')
          ).AgentModule
      )
      .catch((error): never => {
        this.agentModule = undefined;
        return rethrowOptional(error);
      }));
  }

  async graph() {
    return (await this.agents()).get(
      (
        await import('../../../libraries/nestjs-libraries/src/agent/agent.graph.service')
      ).AgentGraphService
    );
  }

  async insert() {
    return (await this.agents()).get(
      (
        await import('../../../libraries/nestjs-libraries/src/agent/agent.graph.insert.service')
      ).AgentGraphInsertService
    );
  }

  async mastra() {
    const service = (await this.chat()).get(
      (
        await import('../../../libraries/nestjs-libraries/src/chat/mastra.service')
      ).MastraService
    );
    return service.mastra();
  }

  async relay() {
    return (await this.chat()).get(
      (
        await import('../../../libraries/nestjs-libraries/src/chat/mcp.relay.service')
      ).McpRelayService
    );
  }

  mcp() {
    return (this.router ??= this.buildRouter().catch((error) => {
      this.router = undefined;
      throw error;
    }));
  }

  private async buildRouter() {
    const router = Router();
    const { startMcp } =
      await import('../../../libraries/nestjs-libraries/src/chat/start.mcp');
    startMcp(
      this.root,
      router,
      async () => {
        const { buildMcpServers } =
          await import('../../../libraries/nestjs-libraries/src/chat/mcp.servers');
        return buildMcpServers(await this.chat());
      },
      this.worker?.forward
    );
    return router;
  }
}
