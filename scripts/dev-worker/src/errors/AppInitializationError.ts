import { AppError } from './AppError.js';

/**
 * Error thrown during application initialization.
 */
export class AppInitializationError extends AppError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'AppInitializationError';
  }
}
