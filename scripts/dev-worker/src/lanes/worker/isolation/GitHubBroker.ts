import { execFile } from 'node:child_process';
import { chmodSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { inject, injectable } from '../../../di/decorators';
import { Config } from '../../../core/Config';
import { LoggerFactory } from '../../../core/LoggerFactory';
import type { Logger } from '../../../core/Logger';
import { WORKER } from '../../../constants/worker';

const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const HTTP_BAD_GATEWAY = 502;
/** Connecting needs write on the socket: Claude's group may, nobody else (the directory is the group's only). */
const SOCKET_MODE = 0o660;

/**
 * Token broker for Claude's user: a Unix socket that answers GET /token with a fresh installation token of the
 * worker's GitHub App (github-app-token, cached for its hour). Claude's git credential helper and the gh wrapper ask
 * it (github-token.sh); the App's key never leaves the worker. The socket's directory is open to Claude's group only.
 *
 * Env: GITHUB_BROKER_SOCKET.
 */
@injectable()
export class GitHubBroker {
  private readonly logger: Logger;
  private readonly socket: string;

  constructor(@inject(Config) config: Config, @inject(LoggerFactory) loggerFactory: LoggerFactory) {
    this.logger = loggerFactory.create('GitHubBroker');
    this.socket = config.string('GITHUB_BROKER_SOCKET', '/srv/dev-worker/github.sock');
  }

  public start(): void {
    rmSync(this.socket, { force: true });
    const server = createServer((req, res) => {
      if (req.method !== 'GET' || req.url !== '/token') {
        res.writeHead(HTTP_NOT_FOUND).end();
        return;
      }
      execFile(
        'github-app-token',
        [],
        { timeout: WORKER.GITHUB_TOKEN_TIMEOUT_MS },
        (error, stdout) => {
          if (error) {
            this.logger.error('github token failed', { error });
            res.writeHead(HTTP_BAD_GATEWAY).end();
            return;
          }
          res.writeHead(HTTP_OK, { 'Content-Type': 'text/plain' }).end(stdout.trim());
        }
      );
    });
    server.listen(this.socket, () => {
      chmodSync(this.socket, SOCKET_MODE);
      this.logger.info(`github token broker on ${this.socket}`);
    });
    server.unref();
  }
}
