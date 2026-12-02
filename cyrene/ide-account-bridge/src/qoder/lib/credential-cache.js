/**
 * The per-region credential cache.
 *
 * Split out of lib/index.js so the behaviour this plugin sells — "a re-sign-in
 * is picked up without restarting DSH" — can be asserted against the real code.
 * The two predicates on that path (`isStaleCredentialError`, `isCredentialUsable`)
 * were already testable, but the wiring between them was not: the flag that
 * turns a sign-in rejection into a re-read lived in a class that cannot be
 * imported, because lib/index.js pulls in the Cordis peer dependencies. Two
 * tested parts and one untested connection is still no test.
 *
 * Everything external is injected, so this module has no imports beyond
 * `isCredentialUsable` and no peer dependencies.
 *
 * @module dsh-connect-qoder/credential-cache
 */
import { isCredentialUsable } from './credentials.js'

export class CredentialCache {
  /**
   * @param options.loadApp - `() => credential | undefined | Promise<...>`, reading the app's store.
   * @param options.loadEnv - `() => credential | undefined | Promise<...>`, the PAT fallback.
   * @param options.exchangePat - `(credential) => { token, refreshToken, expiresAt }`,
   *   called only for a PAT source; absent when PATs are not supported.
   */
  constructor({ loadApp, loadEnv, exchangePat }) {
    this.loadApp = loadApp
    this.loadEnv = loadEnv
    this.exchangePat = exchangePat
    /**
     * The cached record: an app credential as read, or a PAT after exchange.
     * Named `cached` rather than `credential` because the plugin's own field was
     * written on every resolve and read by nothing.
     */
    this.cached = undefined
    /**
     * The exact token value the upstream refused, or `undefined`.
     *
     * Stored as a VALUE rather than as a consumable flag, because the flag shape
     * produced three separate faults:
     *
     *  1. a soft invalidation (the catalog refresh, which re-reads to notice an
     *     account switch) overwrote a rejection that had not been acted on yet;
     *  2. two overlapping resolves — a background catalog refresh and the chat
     *     request that follows it — consumed one shared one-shot fallback
     *     policy, so whichever finished first decided for the other;
     *  3. the PAT path cleared the flag before the exchange completed, so a
     *     failed exchange left the rejected token servable again.
     *
     * A value has none of those properties: rejecting the same token twice is
     * idempotent, concurrent readers all reach the same answer, and nothing
     * "consumes" it. It is deliberately never cleared on its own — only a
     * credential with a *different* token becomes reusable, which is exactly the
     * re-sign-in case. (If the store still holds the refused token, the region
     * stays signed out, which is the honest answer.)
     */
    this.rejectedToken = undefined
    /**
     * The in-flight resolve, shared by concurrent callers.
     *
     * A catalog refresh and a chat request can overlap; without this they each
     * run their own read, and a transient lookup failure in one could clear the
     * cache the other was about to use.
     */
    this.pending = undefined
    /** A soft invalidation asked for a fresh look at the store. */
    this.needsReread = false
    /** How many times the underlying store was actually read; asserted in tests. */
    this.reads = 0
    /** How many times a PAT was exchanged for a job token. */
    this.exchanges = 0
  }

  /**
   * Usable, and not the credential the upstream already refused.
   *
   * This one predicate replaces the `allowCachedFallback` / `rejected` pair.
   * Both invalidation kinds end up here: a soft one leaves `rejectedToken`
   * alone (so the cached credential stays reusable), a rejection points it at
   * the cached token (so it does not).
   */
  #isReusable(credential) {
    if (credential === undefined) return false
    if (!isCredentialUsable(credential)) return false
    return credential.token !== this.rejectedToken
  }

  /**
   * Resolve the credential to use for a request.
   *
   * A cached value is reused while it is still usable and not refused; otherwise
   * the app store is read, falling back to a PAT, and a PAT is exchanged once
   * for a job token.
   *
   * @returns the credential, or `undefined` when this machine has no usable sign-in.
   */
  async resolve() {
    // Single-flight. Two callers arriving during one read must share its
    // outcome rather than each running (and each consuming) their own.
    if (this.pending !== undefined) return this.pending
    const flight = this.#resolve().finally(() => {
      if (this.pending === flight) this.pending = undefined
    })
    this.pending = flight
    return flight
  }

  async #resolve() {
    // Read once: a flag set *during* this flight must survive for the next one.
    const reread = this.needsReread
    this.needsReread = false
    // The two sources expire on different clocks: an app credential by the
    // `expired` flag its own store computed, an env PAT by the wall clock on
    // the job token it was exchanged for.
    if (!reread && this.#isReusable(this.cached)) return this.cached

    this.reads += 1
    // Both readers may be async: `loadCredential` spawns a helper process, so
    // it returns a promise. Missing the await here would make `fromApp` a
    // always-truthy promise and quietly bypass the env fallback.
    //
    // A reader that *throws* is the same situation as one that answers nothing:
    // the lookup failed, which says nothing about the credential already in
    // hand. Falling through to the env source (and then to the cache) is what
    // keeps a transient helper failure from turning into a 401 storm.
    let fromApp
    try {
      fromApp = await this.loadApp()
    } catch {
      fromApp = undefined
    }
    let credential = fromApp
    if (credential === undefined) {
      try {
        credential = await this.loadEnv()
      } catch {
        credential = undefined
      }
    }
    if (credential === undefined) {
      // Lookup failed or found nothing. The previous credential may still serve
      // — but only if the upstream has not refused it. `#isReusable` is what
      // distinguishes "a soft re-read that came up empty" (keep serving) from
      // "the token the gateway rejected" (must not).
      if (this.#isReusable(this.cached)) return this.cached
      this.cached = undefined
      return undefined
    }
    // A re-read can hand back the very token the upstream just refused: the
    // desktop store is only rewritten when the app next saves its session, so
    // for a while after a server-side revocation it still holds the dead token.
    // Returning it here would send it again and, worse, skip the PAT fallback
    // that a `undefined` result would have reached.
    if (credential.token === this.rejectedToken) {
      if (credential.source === 'env-pat') {
        // The PAT itself is what was refused; do not exchange it again.
        this.cached = undefined
        return undefined
      }
      // Fall through to the env source as if the app copy were absent.
      let envCredential
      try {
        envCredential = await this.loadEnv()
      } catch {
        envCredential = undefined
      }
      if (envCredential === undefined || envCredential.token === this.rejectedToken) {
        this.cached = undefined
        return undefined
      }
      credential = envCredential
    }
    if (credential.source === 'env-pat') {
      if (this.exchangePat === undefined) {
        // No exchange available: the raw PAT is still better than nothing, and
        // the gateway is the one that will reject it if it is unusable.
        this.cached = credential
        return credential
      }
      this.exchanges += 1
      // A failed exchange is a failure of the *token service*, not of the
      // credential already in hand. Falling back to a still-reusable cached
      // token keeps a transient outage from turning into a 401 — the same
      // reasoning as a failed file read. A cached token the upstream refused is
      // still excluded, because `#isReusable` checks `rejectedToken`.
      let exchanged
      try {
        exchanged = await this.exchangePat(credential)
      } catch (error) {
        if (this.#isReusable(this.cached)) return this.cached
        throw error
      }
      this.cached = {
        ...credential,
        token: exchanged.token,
        refreshToken: exchanged.refreshToken,
        expiresAt: exchanged.expiresAt,
      }
      return this.cached
    }
    this.cached = credential
    return credential
  }

  /**
   * Ask for the cached credential to be re-read on the next `resolve`.
   *
   * Two callers mean two different things, and they must not share one policy:
   *
   *  - **`rejected` (the shim, after the upstream answered with a sign-in
   *    failure)** — the credential in hand is known bad. Point `rejectedToken`
   *    at it so nothing can fall back to it.
   *  - **soft (a catalog refresh, which re-reads to notice an account switch)**
   *    — the credential is presumed fine and we merely want to check for a
   *    newer one. A re-read that fails (DPAPI helper hiccup, store briefly
   *    unreadable) must leave the working credential serving, or a transient
   *    lookup failure turns into a 401 storm.
   *
   * The two are independent because the rejection is a value, not a flag: a
   * soft invalidation cannot overwrite it, and it cannot be consumed by an
   * unrelated resolve.
   *
   * `token` must name the credential the failed request actually used. A
   * request can outlive an account switch: account A's turn is still in the
   * air while a catalog refresh has already cached account B. Without the
   * argument, A's late `sign-in-expired` would mark whatever is cached *now* —
   * B — as refused, and the valid account would be signed out until its token
   * changed. So the mark is applied only when the named token is the cached
   * one.
   *
   * @param options.rejected - `true` when the upstream rejected this credential.
   * @param options.token - the token that request used; required to mark a rejection.
   */
  invalidate({ rejected = false, token } = {}) {
    this.needsReread = true
    if (!rejected) return
    // The rejected request may belong to a credential we no longer hold. Mark
    // the named token itself so the answer stays correct even if it is only
    // re-read later, but never claim the *current* cache is bad on its behalf.
    if (typeof token === 'string' && token !== '') {
      this.rejectedToken = token
      return
    }
    // No token supplied (an older caller): fall back to whatever is cached.
    if (this.cached !== undefined) this.rejectedToken = this.cached.token
  }
}
