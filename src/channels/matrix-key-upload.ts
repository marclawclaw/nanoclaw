import { log } from '../log.js';

interface Internals {
  client?: { http: { authedRequest(method: string, path: string, ...rest: unknown[]): Promise<unknown> } } | null;
  maybeInitE2EE?: () => Promise<void>;
}

/**
 * Get past the homeserver's limit on one-time keys.
 *
 * Synapse refuses an upload that would leave the device with more than 500
 * (HTTP 400, M_TOO_LARGE). matrix-js-sdk sends the same upload again after every
 * /sync, and the refusal also holds back a new fallback key in it. So send the
 * rest of the upload without the one-time keys. The crypto library then counts
 * those as uploaded. That is harmless: nobody can use a key the homeserver
 * doesn't have, and the library makes new ones when the count gets low.
 *
 * maybeInitE2EE() is where the client can be reached before its first upload.
 */
export function wrapWithKeyUploadLimit<A extends object>(adapter: A): A {
  const internals = adapter as Internals;
  if (typeof internals.maybeInitE2EE !== 'function') {
    log.warn('Matrix: adapter has no maybeInitE2EE; a refused one-time key upload will repeat after every sync');
    return adapter;
  }
  const origMaybeInitE2EE = internals.maybeInitE2EE.bind(adapter);

  internals.maybeInitE2EE = async () => {
    const http = internals.client?.http;
    if (http) {
      const origAuthedRequest = http.authedRequest.bind(http);
      http.authedRequest = async (method, path, query, body, ...rest) => {
        try {
          return await origAuthedRequest(method, path, query, body, ...rest);
        } catch (err) {
          // Not a 413, which has the same errcode: the whole request was too big.
          const { errcode, httpStatus } = err as { errcode?: string; httpStatus?: number };
          if (!path.endsWith('/keys/upload') || errcode !== 'M_TOO_LARGE' || httpStatus !== 400) throw err;
          const { one_time_keys: refused, ...others } = JSON.parse(body as string) as Record<string, unknown>;
          if (!refused) throw err;
          log.warn('Matrix: homeserver has enough one-time keys; uploading the rest without them', { err });
          return origAuthedRequest(method, path, query, JSON.stringify(others), ...rest);
        }
      };
    }
    await origMaybeInitE2EE();
  };
  return adapter;
}
