/**
 * Metadata storage for DI decorators (no reflect-metadata dependency)
 */

import type { ServiceId } from './types';

const paramMetadata = new WeakMap<object, ServiceId[]>();
const injectableClasses = new WeakSet<object>();

export function setParamMetadata(target: object, index: number, token: ServiceId): void {
  const existing = paramMetadata.get(target) ?? [];
  existing[index] = token;
  paramMetadata.set(target, existing);
}

/**
 * The constructor's injection tokens; a subclass without a constructor of its own (e.g. a lane's Chat that only
 * overrides a method) gets its parent's.
 */
export function getParamMetadata(target: object): ServiceId[] | undefined {
  for (let current: object | null = target; current && current !== Function.prototype; ) {
    const tokens = paramMetadata.get(current);
    if (tokens) return tokens;
    current = Object.getPrototypeOf(current) as object | null;
  }
  return undefined;
}

export function setInjectable(target: object): void {
  injectableClasses.add(target);
}

export function isInjectable(target: object): boolean {
  return injectableClasses.has(target);
}
