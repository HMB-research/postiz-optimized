import { Command, Positional } from 'nestjs-command';
import { Injectable } from '@nestjs/common';
import { AgentGraphService } from '@gitroom/nestjs-libraries/agent/agent.graph.service';

@Injectable()
export class AgentRun {
  constructor(private _agentGraphService: AgentGraphService) {}
  @Command({
    command: 'run:agent <orgId> <research>',
    describe: 'Run the agent',
  })
  async agentRun(
    @Positional({ name: 'orgId', describe: 'Organization ID', type: 'string' })
    orgId: string,
    @Positional({ name: 'research', describe: 'Research topic', type: 'string' })
    research: string
  ) {
    const events = this._agentGraphService.start(orgId, {
      research,
      isPicture: false,
      format: 'one_short',
      tone: 'personal',
    });
    for await (const event of events) console.log(JSON.stringify(event));
  }
}
