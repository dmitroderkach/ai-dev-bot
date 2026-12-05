import { AppError } from './AppError.js';

/**
 * Error thrown for general runtime errors (non-initialization).
 */
export class AppRuntimeError extends AppError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'AppRuntimeError';
  }
}
