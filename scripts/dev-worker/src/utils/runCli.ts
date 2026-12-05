import { LoggerFactory } from '../core/LoggerFactory';
import type { Container } from '../di/container';

/**
 * The boundary of a command-line entry: runs `main`, logs a failure as one ERROR line and exits non-zero, so the
 * workflow step fails visibly (never a silent exit 0).
 */
export async function runCli(
  name: string,
  container: Container,
  main: () => Promise<void>
): Promise<void> {
  try {
    await main();
  } catch (error) {
    container.get<LoggerFactory>(LoggerFactory).create(name).error('failed', { error });
    process.exitCode = 1;
  }
}
