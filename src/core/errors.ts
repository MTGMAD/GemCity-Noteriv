/** Extract a human-readable message from an unknown thrown value. */
export function getErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error.length > 0) return error;
  try {
    return String(error);
  } catch {
    return 'Unknown error';
  }
}

/** Wrap an async callback so unhandled promise rejections are logged cleanly. */
export function asyncHandler<T extends unknown[]>(
  fn: (...args: T) => Promise<void>,
  onError?: (error: unknown) => void
): (...args: T) => void {
  return (...args: T) => {
    void fn(...args).catch((error: unknown) => {
      if (onError) {
        onError(error);
      } else {
        console.error('GemCity async error:', error);
      }
    });
  };
}
