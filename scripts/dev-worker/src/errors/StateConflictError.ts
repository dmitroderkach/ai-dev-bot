import { StateStoreError } from './StateStoreError.js';

/** A conditional write to the state bucket lost a race (ETag changed or the object already exists). */
export class StateConflictError extends StateStoreError {
  constructor(
    public readonly key: string,
    cause?: unknown
  ) {
    super(`Conditional write of ${key} lost a race`, 'put', 1, cause);
    this.name = 'StateConflictError';
  }
}
