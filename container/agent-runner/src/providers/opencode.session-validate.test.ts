import { describe, it, expect } from 'bun:test';

import { sessionExists } from './opencode.js';

// sessionExists guards the silent-failure mode behind a resumed continuation:
// opencode's session storage can be wiped independently of our DB, and
// prompting a session the server no longer has is NOT an error — promptAsync
// accepts it, no events arrive, and the turn ends empty. The agent then answers
// nothing to every message until the host kills the container at its ceiling.
// The verdict must be three-valued: only a CONFIRMED "missing" may discard a
// session, because discarding a live one throws away its history.

// Shapes mirror the real server, verified against `opencode serve`:
//   GET /session/<live>    -> 200 { id, ... }
//   GET /session/<missing> -> 404 {"name":"NotFoundError","data":{"message":"Session not found: ..."}}
const notFound = {
  error: { name: 'NotFoundError', data: { message: 'Session not found: ses_gone' } },
};

function clientReturning(res: unknown): any {
  return { session: { get: async () => res } };
}

function clientThrowing(err: unknown): any {
  return {
    session: {
      get: async () => {
        throw err;
      },
    },
  };
}

describe('sessionExists', () => {
  it('confirms a live session', async () => {
    const client = clientReturning({ data: { id: 'ses_live' } });
    expect(await sessionExists(client, 'ses_live')).toBe(true);
  });

  it('reports a vanished session as missing (404 NotFoundError)', async () => {
    expect(await sessionExists(clientReturning(notFound), 'ses_gone')).toBe(false);
  });

  it('treats a transport failure as inconclusive, never as missing', async () => {
    // A wrongly-discarded live session loses the conversation, so anything that
    // is not a clear "missing" verdict must return null and keep the session.
    expect(await sessionExists(clientThrowing(new Error('socket hang up')), 'ses_live')).toBeNull();
    expect(await sessionExists(clientReturning({ error: { name: 'InternalError' } }), 'ses_live')).toBeNull();
  });

  it('treats an empty-but-successful body as inconclusive', async () => {
    expect(await sessionExists(clientReturning({}), 'ses_live')).toBeNull();
  });

  it('recognises a thrown not-found as missing', async () => {
    expect(await sessionExists(clientThrowing(new Error('Session not found: ses_gone')), 'ses_gone')).toBe(false);
  });
});
