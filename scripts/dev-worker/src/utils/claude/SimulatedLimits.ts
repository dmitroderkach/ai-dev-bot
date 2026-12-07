/**
 * The plan-limit simulation of the template's own stack (`/simlimit`, constants/limits.ts LIMIT_SIMULATION): the
 * command's argument, the stored copies of the window, and the API's refusal the token proxy answers with while it lasts.
 */
import { randomBytes } from 'node:crypto';
import { LIMIT_SIMULATION } from '../../constants/limits';
import type {
  SimulatedClaim,
  SimulatedLimitCommand,
  SimulatedLimitRecord,
  SimulatedPlanLimit,
} from '../../types/limits';

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const REQUEST_ID_BYTES = 12;
/** The API's answer to a request the plan limit refuses. */
export const SIMULATED_REFUSAL = {
  STATUS: 429,
  BODY: { type: 'error', error: { type: 'rate_limit_error', message: 'Rate limited' } },
} as const;

/** A plan window the simulation knows. */
function isClaim(value: unknown): value is SimulatedClaim {
  return typeof value === 'string' && Object.hasOwn(LIMIT_SIMULATION.HEADER_WINDOWS, value);
}

/**
 * `/simlimit 5h|week [minutes]` (the window from `now`, ms) or `/simlimit off`; anything else: the usage line. The same
 * in both lanes.
 */
export function parseSimulatedLimit(
  argument: string | undefined,
  now = Date.now()
): SimulatedLimitCommand {
  const [kind = '', minutesText, ...rest] = (argument ?? '').trim().toLowerCase().split(/\s+/);
  if (kind === 'off' && minutesText === undefined) return { kind: 'off' };
  const claim = Object.hasOwn(LIMIT_SIMULATION.WINDOWS, kind)
    ? LIMIT_SIMULATION.WINDOWS[kind as keyof typeof LIMIT_SIMULATION.WINDOWS]
    : null;
  const minutes =
    minutesText === undefined ? LIMIT_SIMULATION.DEFAULT_MINUTES : Number(minutesText);
  if (!claim || rest.length || !Number.isFinite(minutes) || minutes <= 0) return { kind: 'usage' };
  const resetsAt = Math.floor(now / MS_PER_SECOND) + Math.round(minutes * SECONDS_PER_MINUTE);
  return { kind: 'on', limit: { claim, resetsAt }, minutes };
}

/** The stored copy of a window (`null`: the simulation off). */
export function simulationRecord(limit: SimulatedPlanLimit | null): SimulatedLimitRecord {
  return limit ? { state: 'on', claim: limit.claim, resetsAt: limit.resetsAt } : { state: 'off' };
}

/**
 * The window a stored copy holds while it lasts at `now` (ms); null for the off state, a past window, an unknown window
 * or anything unreadable.
 */
export function lastingSimulation(
  record: SimulatedLimitRecord | null | undefined,
  now = Date.now()
): SimulatedPlanLimit | null {
  if (!record || record.state === 'off') return null;
  const { claim, resetsAt } = record;
  if (!isClaim(claim) || typeof resetsAt !== 'number' || resetsAt * MS_PER_SECOND <= now)
    return null;
  return { claim, resetsAt };
}

/** The request a real plan limit refuses: a model request (`POST /v1/messages`, any query). */
export function isModelRequest(method: string | undefined, url: string | undefined): boolean {
  return method === 'POST' && (url ?? '').split('?')[0] === '/v1/messages';
}

/**
 * The headers of the API's plan-limit refusal (HTTP 429, `rate_limit_error`) as Claude Code reads them: the unified
 * status, reset and claim, and the window's own status, reset and utilization.
 */
export function simulatedRefusalHeaders(
  limit: SimulatedPlanLimit,
  now = Date.now()
): Record<string, string> {
  const window = LIMIT_SIMULATION.HEADER_WINDOWS[limit.claim];
  const reset = String(limit.resetsAt);
  return {
    'content-type': 'application/json',
    'retry-after': String(Math.max(1, limit.resetsAt - Math.floor(now / MS_PER_SECOND))),
    'anthropic-ratelimit-unified-status': 'rejected',
    'anthropic-ratelimit-unified-reset': reset,
    'anthropic-ratelimit-unified-representative-claim': limit.claim,
    [`anthropic-ratelimit-unified-${window}-status`]: 'rejected',
    [`anthropic-ratelimit-unified-${window}-reset`]: reset,
    [`anthropic-ratelimit-unified-${window}-utilization`]: '1.0',
    'anthropic-ratelimit-unified-fallback': 'available',
    'request-id': `req_simlimit_${randomBytes(REQUEST_ID_BYTES).toString('hex')}`,
  };
}
