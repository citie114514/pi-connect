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
     * Set when a request is rejected with a sign-in failure, so the next
     * `resolve` forces a re-read from disk. Without this, a cached app
     * credential whose token has expired stays cached for the process's life —
     * its `expired` flag was computed when it was read, not at request time —
     * and every request 401s until DSH is restarted.
     */
    this.invalid = false
    /**
     * Set for exactly one `resolve` after an invalidation, so the re-read
     * happens even though `cached` still looks usable. Separate from `invalid`
     * because the two have different lifetimes: `invalid` is the request to
     * re-read, this is the "and do not short-circuit on the cache" part.
     */
    this.forceReread = false
    /** Whether the re-read in flight may fall back to `cached` if it finds nothing. */
    this.allowCachedFallback = false
    /** Whether the pending invalidation came from an upstream rejection. */
    this.rejected = false
    /** How many times the underlying store was actually read; asserted in tests. */
    this.reads = 0
    /** How many times a PAT was exchanged for a job token. */
    this.exchanges = 0
  }

  /**
   * Resolve the credential to use for a request.
   *
   * A cached value is reused while it is still usable (see
   * `isCredentialUsable`); otherwise the app store is read, falling back to a
   * PAT, and a PAT is exchanged once for a job token.
   *
   * @returns the credential, or `undefined` when this machine has no sign-in.
   */
  async resolve() {
    // A request was rejected with a sign-in failure; force a re-read so a
    // freshly re-signed-in app is picked up without a DSH restart.
    //
    // The cached credential is NOT discarded up front. Clearing it here meant a
    // re-read that failed (the DPAPI helper hiccuping, the app's store briefly
    // unreadable) destroyed a token that was still valid and still usable, and
    // every later request failed with 401 until the lookup recovered. Keeping
    // it until a replacement is actually in hand makes the invalidation
    // best-effort: a successful re-read replaces it, a failed one leaves the
    // previous credential serving.
    if (this.invalid) {
      this.invalid = false
      this.forceReread = true
      // `rejected` means the upstream already refused this credential, so a
      // re-read that finds nothing must NOT fall back to it — see the note on
      // `invalidate`.
      this.allowCachedFallback = !this.rejected
      this.rejected = false
    }
    // The two sources expire on different clocks: an app credential by the
    // `expired` flag its own store computed, an env PAT by the wall clock on
    // the job token it was exchanged for.
    if (!this.forceReread && isCredentialUsable(this.cached)) return this.cached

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
      this.forceReread = false
      // Re-read failed. Whether the previous credential may still serve depends
      // on why we re-read: a soft invalidation (catalog refresh looking for an
      // account switch) must keep it, an upstream rejection must not.
      const mayFallBack = this.allowCachedFallback
      this.allowCachedFallback = false
      if (mayFallBack && isCredentialUsable(this.cached)) return this.cached
      this.cached = undefined
      return undefined
    }
    this.forceReread = false
    this.allowCachedFallback = false
    if (credential.source === 'env-pat') {
      if (this.exchangePat === undefined) {
        // No exchange available: the raw PAT is still better than nothing, and
        // the gateway is the one that will reject it if it is unusable.
        this.cached = credential
        return credential
      }
      this.exchanges += 1
      const exchanged = await this.exchangePat(credential)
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
   *    failure)** — the credential in hand is known bad. The next `resolve`
   *    must not fall back to it; if the re-read finds nothing the region is
   *    signed out, and answering with the rejected token only reproduces the
   *    same failure.
   *  - **soft (a catalog refresh, which re-reads to notice an account switch)**
   *    — the credential is presumed fine and we merely want to check for a
   *    newer one. A re-read that fails (DPAPI helper hiccup, store briefly
   *    unreadable) must leave the working credential serving, or a transient
   *    lookup failure turns into a 401 storm.
   *
   * @param options.rejected - `true` when the upstream rejected this credential.
   */
  invalidate({ rejected = false } = {}) {
    this.invalid = true
    this.rejected = rejected
  }
}
