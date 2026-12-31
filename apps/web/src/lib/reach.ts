import type { Result } from '@/server/actions/agents';

export const UNREACHABLE = 'The service could not be reached. Check your connection and try again.';

/**
 * Call a server action from the browser. When the request never arrives (offline, server
 * restarting) the action rejects instead of returning; this turns that into an ordinary failed
 * result, so callers always show a message and never stay stuck in a pending state.
 */
export async function reach<T>(call: () => Promise<Result<T>>): Promise<Result<T>> {
  try {
    return await call();
  } catch {
    return { ok: false, status: 0, code: 'unreachable', message: UNREACHABLE };
  }
}
