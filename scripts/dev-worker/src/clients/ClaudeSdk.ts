import {
  createSdkMcpServer,
  query,
  tool,
  type Options,
  type Query,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { injectable } from '../di/decorators';

/** The arguments of one Claude Code session. */
export interface QueryArguments {
  prompt: string | AsyncIterable<SDKUserMessage>;
  options?: Options;
}

/**
 * The Claude Agent SDK, the only place that starts Claude Code sessions and builds in-process MCP servers (so a test
 * binds a scripted session instead).
 */
@injectable()
export class ClaudeSdk {
  public query(args: QueryArguments): Query {
    return query(args);
  }

  public createSdkMcpServer(
    options: Parameters<typeof createSdkMcpServer>[0]
  ): ReturnType<typeof createSdkMcpServer> {
    return createSdkMcpServer(options);
  }

  public get tool(): typeof tool {
    return tool;
  }
}
