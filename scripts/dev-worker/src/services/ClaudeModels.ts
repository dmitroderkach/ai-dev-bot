import type { Options, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { ClaudeSdk } from '../clients/ClaudeSdk';
import type { Logger } from '../core/Logger';
import { LoggerFactory } from '../core/LoggerFactory';
import { inject, injectable } from '../di/decorators';

/** What Claude says of a model id: it may be used, it may not, or the check itself could not run. */
export type ModelVerdict = 'accepted' | 'refused' | 'unchecked';

/** Claude Code starts (seconds in the Lambda) and sends one request of one token. */
const CHECK_TIMEOUT_MS = 30_000;
/** The list of models needs no request to Claude; `/model` waits for it, so not for long. */
const LIST_TIMEOUT_MS = 10_000;
/** The model of the asking session itself; it never answers anything. */
const SESSION_MODEL = 'haiku';
/**
 * Refusals that say nothing about the model: a limit, an overloaded API, a failed login, the network, no answer in time.
 * Any other one is about it ("Model 'x' not found", not in the plan, an API error 400 / 403).
 */
const NOT_ABOUT_THE_MODEL =
  /\b(?:401|408|429|5\d\d)\b|authentication|network|timed? ?out|ECONN|couldn't (?:check|confirm)|can't be checked|unable to validate|process (?:exited|aborted)|query closed/i;

/** A session with nothing to say: it only takes the control request. */
async function* noMessages(): AsyncGenerator<SDKUserMessage> {
  await new Promise<never>(() => undefined);
  yield undefined as never;
}

/**
 * What Claude Code knows of the models, asked with the lane's own access: a throwaway session without a turn (no tools,
 * nothing kept), so the lane's live session is never touched.
 */
@injectable()
export class ClaudeModels {
  private readonly logger: Logger;
  /** The aliases' models: the same for the whole life of the process (its image's Claude Code decides). */
  private aliases: Promise<Record<string, string>> | null = null;

  constructor(
    @inject(ClaudeSdk) private readonly sdk: ClaudeSdk,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('ClaudeModels');
  }

  /**
   * Whether Claude takes a model id the owner chose, before it is saved. Claude Code decides: the session is asked to
   * switch to the id (`setModel`), and Claude Code tries an id it does not list with a request of one token.
   * `process`: how the lane starts Claude Code (its environment, directory and user).
   */
  public async check(model: string, process: Options): Promise<ModelVerdict> {
    try {
      await this.ask(process, CHECK_TIMEOUT_MS, (session) => session.setModel(model));
      return 'accepted';
    } catch (error) {
      const verdict = NOT_ABOUT_THE_MODEL.test(String(error)) ? 'unchecked' : 'refused';
      this.logger.warn(`model ${model} ${verdict}`, { error });
      return verdict;
    }
  }

  /** The model each alias stands for (`opus` → `claude-opus-5-6`); empty when Claude Code did not say (asked again). */
  public async resolved(process: Options): Promise<Record<string, string>> {
    this.aliases ??= this.ask(process, LIST_TIMEOUT_MS, async (session) =>
      Object.fromEntries(
        (await session.supportedModels()).flatMap(({ value, resolvedModel }) =>
          resolvedModel ? [[value, resolvedModel]] : []
        )
      )
    );
    try {
      return await this.aliases;
    } catch (error) {
      this.aliases = null;
      this.logger.warn('the models of the aliases are not known', { error });
      return {};
    }
  }

  /** One question to a session of its own, closed after it. */
  private async ask<T>(
    process: Options,
    timeoutMs: number,
    question: (session: Query) => Promise<T>
  ): Promise<T> {
    const session = this.sdk.query({
      prompt: noMessages(),
      options: {
        ...process,
        model: SESSION_MODEL,
        tools: [],
        mcpServers: {},
        strictMcpConfig: true,
        settingSources: [],
        persistSession: false,
      },
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        question(session),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('timed out')), timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      session.close();
    }
  }
}
