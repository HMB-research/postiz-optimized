import { Injectable } from '@nestjs/common';
import { LazyModuleLoader, ModuleRef } from '@nestjs/core';
import { Router } from 'express';

// Keep a single in-flight initialization for simultaneous first requests.
@Injectable()
export class OptionalServices {
  private chatModule?: Promise<ModuleRef>;
  private agentModule?: Promise<ModuleRef>;
  private router?: Promise<Router>;

  constructor(private readonly loader: LazyModuleLoader) {}

  private chat() {
    return (this.chatModule ??= this.loader.load(
      async () =>
        (
          await import(
            '../../../libraries/nestjs-libraries/src/chat/chat.module'
          )
        ).ChatModule
    ));
  }

  private agents() {
    return (this.agentModule ??= this.loader.load(
      async () =>
        (
          await import(
            '../../../libraries/nestjs-libraries/src/agent/agent.module'
          )
        ).AgentModule
    ));
  }

  async graph() {
    return (await this.agents()).get(
      (
        await import(
          '../../../libraries/nestjs-libraries/src/agent/agent.graph.service'
        )
      ).AgentGraphService
    );
  }

  async insert() {
    return (await this.agents()).get(
      (
        await import(
          '../../../libraries/nestjs-libraries/src/agent/agent.graph.insert.service'
        )
      ).AgentGraphInsertService
    );
  }

  async mastra() {
    const service = (await this.chat()).get(
      (
        await import(
          '../../../libraries/nestjs-libraries/src/chat/mastra.service'
        )
      ).MastraService
    );
    return service.mastra();
  }

  async relay() {
    return (await this.chat()).get(
      (
        await import(
          '../../../libraries/nestjs-libraries/src/chat/mcp.relay.service'
        )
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
    const { startMcp } = await import(
      '../../../libraries/nestjs-libraries/src/chat/start.mcp'
    );
    await startMcp(await this.chat(), router);
    return router;
  }
}
