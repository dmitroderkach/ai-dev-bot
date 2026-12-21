import type { Options, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { ClaudeSdk } from '../clients/ClaudeSdk';
import type { Logger } from '../core/Logger';
import { LoggerFactory } from '../core/LoggerFactory';
import { inject, injectable } from '../di/decorators';

/** What Claude says of a model id: it may be used, it may not, or the check itself could not run. */
export type ModelVerdict = 'accepted' | 'refused' | 'unchecked';

/** Claude Code starts (seconds in the Lambda) and sends one request of one token. */
const CHECK_TIMEOUT_MS = 30_000;
/** The model of the checking session itself; it never answers anything. */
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
 * Whether Claude takes a model id the owner typed, before it is saved. Claude Code decides, with the lane's own access:
 * a throwaway session without a turn is asked to switch to the id (`setModel`), and Claude Code tries an id it does not
 * list with a request of one token. The lane's live session is never touched.
 */
@injectable()
export class ClaudeModelCheck {
  private readonly logger: Logger;

  constructor(
    @inject(ClaudeSdk) private readonly sdk: ClaudeSdk,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('ClaudeModelCheck');
  }

  /** `process`: how the lane starts Claude Code (its environment, directory and user). */
  public async check(model: string, process: Options): Promise<ModelVerdict> {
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
      await Promise.race([
        session.setModel(model),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('timed out')), CHECK_TIMEOUT_MS);
        }),
      ]);
      return 'accepted';
    } catch (error) {
      const verdict = NOT_ABOUT_THE_MODEL.test(String(error)) ? 'unchecked' : 'refused';
      this.logger.warn(`model ${model} ${verdict}`, { error });
      return verdict;
    } finally {
      clearTimeout(timer);
      session.close();
    }
  }
}
