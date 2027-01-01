/**
 * Per-request options for the ACP client (docs/architecture.md 7.2). The
 * transport itself is the SDK ndJsonStream over the child process pipes, set
 * up in src/acp/client.ts.
 *
 * UI-independent by construction: src/core never imports src/cli.
 */

export interface AcpRequestOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  /**
   * Inactivity timeout for long-lived requests (session/prompt): the timer
   * resets whenever a session/update (or a reverse request carrying the
   * session id) arrives for `idleSessionId`, and only fires after
   * `idleTimeoutMs` of complete silence. When set, it replaces the fixed
   * `timeoutMs` race for this request.
   */
  readonly idleTimeoutMs?: number;
  /** Session whose activity resets the idle timer. Required with `idleTimeoutMs`. */
  readonly idleSessionId?: string;
}
