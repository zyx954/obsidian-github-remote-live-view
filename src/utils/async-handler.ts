/**
 * Adapts an async function to a callback slot that expects a void return
 * (DOM listeners, forEach, modal callbacks). The returned promise is
 * intentionally not awaited, matching how such callbacks were invoked before.
 */
export function asyncHandler<A extends unknown[]>(
  fn: (...args: A) => Promise<void>
): (...args: A) => void {
  return (...args: A) => {
    void fn(...args);
  };
}
