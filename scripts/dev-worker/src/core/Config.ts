import { AppInitializationError } from '../errors/AppInitializationError';
import type { Environment } from '../types/environment';
import { secretValues } from '../utils/workflows/ScrubSecrets';

/**
 * The process configuration: typed reads of the environment, validated at start (a missing required value fails the
 * start with AppInitializationError, not a later call). Bound in the container with `.toInstance(new Config(env))`.
 */
export class Config {
  constructor(private readonly env: Environment) {}

  /** A required string; fails the start when missing or empty. */
  public required(name: string): string {
    const value = this.env[name];
    if (value === undefined || value === '') {
      throw new AppInitializationError(`Missing required environment variable ${name}`);
    }
    return value;
  }

  /** An optional string, or the fallback when missing or empty. */
  public string(name: string, fallback: string): string;
  public string(name: string): string | undefined;
  public string(name: string, fallback?: string): string | undefined {
    const value = this.env[name];
    return value === undefined || value === '' ? fallback : value;
  }

  /** A number (fails the start when set but not a finite number). */
  public number(name: string, fallback: number): number {
    const value = this.env[name];
    if (value === undefined || value === '') return fallback;
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) {
      throw new AppInitializationError(`Environment variable ${name} is not a number: ${value}`);
    }
    return parsed;
  }

  /** A flag: "1", "true" or "yes" (any case) are true. */
  public flag(name: string, fallback = false): boolean {
    const value = this.env[name];
    if (value === undefined || value === '') return fallback;
    return /^(1|true|yes)$/i.test(value);
  }

  /** The process's own secret values (what must never be stored or shown), the longest first. */
  public secretValues(): string[] {
    return secretValues(this.env);
  }

  /** A comma-separated list (empty entries dropped). */
  public list(name: string): string[] {
    return (this.env[name] ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  }
}
