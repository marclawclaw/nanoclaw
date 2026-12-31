/**
 * Keep the bot's Matrix access token on the bot's homeserver.
 *
 * The sender of an attachment chooses its `url`. @beeper/chat-adapter-matrix
 * resolves it with matrix-js-sdk's `allowDirectLinks`, which returns any
 * non-mxc:// URL as it is, and then downloads it with the bot's access token in
 * the Authorization header.
 *
 * The spec allows only mxc:// URIs here. matrix-js-sdk turns those into a URL on
 * the bot's own homeserver, and rejects malformed ones.
 */
import { log } from '../log.js';

interface MediaAdapterInternals {
  /** HTTP URL to download from; undefined makes the adapter refuse the download. */
  resolveAttachmentDownloadURL(url: string, client: unknown): string | undefined;
}

export function wrapWithHomeserverMediaOnly<A extends object>(adapter: A): A {
  const internals = adapter as unknown as MediaAdapterInternals;
  if (typeof internals.resolveAttachmentDownloadURL !== 'function') {
    log.error('Matrix: adapter has no resolveAttachmentDownloadURL; its access token could reach other servers');
    return adapter;
  }
  const origResolve = internals.resolveAttachmentDownloadURL.bind(adapter);
  internals.resolveAttachmentDownloadURL = (url, client) =>
    url.startsWith('mxc://') ? origResolve(url, client) : undefined;
  return adapter;
}
