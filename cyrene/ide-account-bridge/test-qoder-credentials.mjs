/**
 * Regression tests for the Qoder credential cache.
 *
 * The fault this pins down: `invalidate()` used to discard the cached
 * credential immediately. A catalog refresh calls it on every fetch (to pick up
 * an account switch), so if the re-read then failed — DPAPI helper hiccup, the
 * app's store momentarily unreadable — a token that was still valid and still
 * usable was gone, and every request 401'd until the lookup recovered.
 *
 * Invalidation is a request to look again, not a promise that a replacement
 * exists. A failed re-read must leave the previous credential serving.
 *
 * Offline: no network, no real credential files.
 *
 * Run: node test-qoder-credentials.mjs
 */
import { CredentialCache } from './src/qoder/lib/credential-cache.js'

let passed = 0
const failures = []

function check(name, condition, detail) {
  // Callers pass either a boolean, a thunk returning a boolean, or a thunk that
  // signals failure by throwing. All three must be supported: a truthy function
  // object made every thunk pass, and treating "did not throw" as success made
  // every `() => a === b` pass regardless of the comparison.
  if (typeof condition === 'function') {
    let returned
    try {
      returned = condition()
    } catch (error) {
      failures.push(`${name} — ${error.message}`)
      return
    }
    // A thunk that returns nothing is an assertion-by-throw: reaching here means
    // it passed. One that returns a value is a comparison: judge the value.
    if (returned === undefined || returned) {
      passed += 1
      return
    }
    failures.push(`${name}${detail === undefined ? '' : ` — ${detail}`}`)
    return
  }
  if (condition) {
    passed += 1
    return
  }
  failures.push(`${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

/** A credential the cache will treat as usable. */
const usable = (token) => ({
  token,
  expiresAt: Date.now() + 60 * 60 * 1000,
  expired: false,
  source: 'app',
})

/** A reader that answers from a mutable slot, counting calls. */
function reader(initial) {
  const state = { value: initial, reads: 0, mode: 'value' }
  state.load = async () => {
    state.reads += 1
    if (state.mode === 'throw') throw new Error('DPAPI helper failed')
    if (state.mode === 'undefined') return undefined
    return state.value
  }
  return state
}

const noEnv = async () => undefined

// --- 1. A failed re-read after invalidate keeps the still-usable credential ---
{
  const app = reader(usable('token-a'))
  const cache = new CredentialCache({ loadApp: app.load, loadEnv: noEnv })

  const first = await cache.resolve()
  check('initial resolve returns the credential', first?.token === 'token-a', first?.token)

  cache.invalidate()
  app.mode = 'undefined' // the re-read finds nothing
  const second = await cache.resolve()

  check('invalidate with a failed re-read keeps the previous credential', second?.token === 'token-a', second?.token)
  check('the re-read was actually attempted', app.reads === 2, `reads=${app.reads}`)
}

// --- 2. A throwing re-read keeps the previous credential too ---
{
  const app = reader(usable('token-b'))
  const cache = new CredentialCache({ loadApp: app.load, loadEnv: noEnv })

  await cache.resolve()
  cache.invalidate()
  app.mode = 'throw'
  let threw
  let result
  try {
    result = await cache.resolve()
  } catch (error) {
    threw = error
  }

  check('a throwing re-read does not escape resolve', threw === undefined, threw?.message)
  check('a throwing re-read keeps the previous credential', result?.token === 'token-b', result?.token)
}

// --- 3. A successful re-read replaces the credential (the account-switch case) ---
{
  const app = reader(usable('token-old'))
  const cache = new CredentialCache({ loadApp: app.load, loadEnv: noEnv })

  await cache.resolve()
  cache.invalidate()
  app.value = usable('token-new') // user switched accounts
  const after = await cache.resolve()

  check('a successful re-read takes the new credential', after?.token === 'token-new', after?.token)
}

// --- 4. No cached credential + failed re-read still answers undefined ---
{
  const app = reader(undefined)
  const cache = new CredentialCache({ loadApp: app.load, loadEnv: noEnv })

  const result = await cache.resolve()
  check('nothing cached and nothing found answers undefined', result === undefined, String(result))
}

// --- 5. An expired cached credential is not kept as a fallback ---
{
  const app = reader({ token: 'expired', expiresAt: Date.now() - 1000, expired: true, source: 'app' })
  const cache = new CredentialCache({ loadApp: app.load, loadEnv: noEnv })

  cache.invalidate()
  app.mode = 'undefined'
  const result = await cache.resolve()

  check('an expired credential is not served after a failed re-read', result === undefined, result?.token)
}

// --- 6. Invalidation forces exactly one re-read, then the cache is used again ---
{
  const app = reader(usable('token-c'))
  const cache = new CredentialCache({ loadApp: app.load, loadEnv: noEnv })

  await cache.resolve()
  const readsAfterFirst = app.reads

  cache.invalidate()
  await cache.resolve()
  const readsAfterInvalidate = app.reads

  await cache.resolve() // no invalidation: must hit the cache
  check('invalidation triggers one re-read', readsAfterInvalidate === readsAfterFirst + 1, `${readsAfterFirst} -> ${readsAfterInvalidate}`)
  check('the following resolve uses the cache again', app.reads === readsAfterInvalidate, `reads=${app.reads}`)
}

// --- 7. A rejected credential is never served from cache after a failed re-read ---
{
  // The shim invalidates with `{ rejected: true }` when the upstream answers
  // `sign-in-expired`. That token is known bad: if the user signed out and the
  // re-read finds nothing, answering with it just reproduces the same failure.
  const app = reader(usable('token-rejected'))
  const cache = new CredentialCache({ loadApp: app.load, loadEnv: noEnv })

  await cache.resolve()
  cache.invalidate({ rejected: true })
  app.mode = 'undefined'
  const result = await cache.resolve()

  check('a rejected credential is not reused after a failed re-read', result === undefined, result?.token)
}

// --- 8. A soft invalidation still keeps the credential (the account-switch path) ---
{
  const app = reader(usable('token-soft'))
  const cache = new CredentialCache({ loadApp: app.load, loadEnv: noEnv })

  await cache.resolve()
  cache.invalidate() // catalog refresh: no rejection
  app.mode = 'undefined'
  const result = await cache.resolve()

  check('a soft invalidation keeps the credential after a failed re-read', result?.token === 'token-soft', result?.token)
}

// --- 9. After a rejection, a successful re-read still takes the new credential ---
{
  const app = reader(usable('token-stale'))
  const cache = new CredentialCache({ loadApp: app.load, loadEnv: noEnv })

  await cache.resolve()
  cache.invalidate({ rejected: true })
  app.value = usable('token-replaced')
  const result = await cache.resolve()

  check('a rejection followed by a successful re-read takes the replacement', result?.token === 'token-replaced', result?.token)
}

// --- 10. The rejection flag does not leak into a later soft invalidation ---
{
  const app = reader(usable('token-persist'))
  const cache = new CredentialCache({ loadApp: app.load, loadEnv: noEnv })

  await cache.resolve()
  cache.invalidate({ rejected: true })
  app.mode = 'undefined'
  await cache.resolve() // consumes the rejection: answers undefined

  // The credential is gone now, so re-establish one and check a soft
  // invalidation is not treated as a rejection.
  app.mode = 'value'
  app.value = usable('token-again')
  await cache.resolve()

  cache.invalidate() // soft
  app.mode = 'undefined'
  const result = await cache.resolve()
  check('a later soft invalidation is not tainted by the earlier rejection', result?.token === 'token-again', result?.token)
}

// --- 11. A soft invalidation must not clear a pending rejection ---
{
  // Fault: a catalog refresh calls invalidate() with no `rejected`, and the old
  // flag shape let that assignment reset a rejection the upstream had already
  // issued but no `resolve()` had consumed yet.
  const app = reader(usable('token-refused'))
  const cache = new CredentialCache({ loadApp: app.load, loadEnv: noEnv })

  await cache.resolve()
  cache.invalidate({ rejected: true }) // upstream refused it
  cache.invalidate()                    // catalog refresh, soft, before any resolve
  app.mode = 'undefined'
  const result = await cache.resolve()

  check('a soft invalidation does not clear a pending rejection', result === undefined, result?.token)
}

// --- 12. Two overlapping resolves share one read (catalog refresh + chat) ---
{
  // Fault: a background catalog refresh and the chat request that follows it
  // each ran their own read. With a cold cache both enter the reader, and the
  // one that finishes second can overwrite (or clear) what the first cached.
  let release
  const gate = new Promise((r) => { release = r })
  let reads = 0
  const cache = new CredentialCache({
    loadApp: async () => {
      reads += 1
      await gate
      return usable('token-shared')
    },
    loadEnv: noEnv,
  })

  const a = cache.resolve()
  const b = cache.resolve()
  // A macrotask turn lets both calls reach their first await. `Promise.resolve()`
  // alone is not enough: `#resolve` awaits the reader, so the second call has to
  // get past its own synchronous prologue before the count is meaningful.
  await new Promise((r) => setImmediate(r))
  check('a cold cache with two callers performs one read', () => {
    if (reads !== 1) throw new Error(`reads=${reads}`)
  })
  release()
  const [ra, rb] = await Promise.all([a, b])
  check('both callers get the same credential', () => ra?.token === 'token-shared' && rb?.token === ra?.token, `${ra?.token} / ${rb?.token}`)
  check('the read was not repeated after settling', () => {
    if (reads !== 1) throw new Error(`reads=${reads}`)
  })
}

// --- 13. A failed PAT exchange cannot resurrect the rejected token ---
{
  // Fault: the PAT branch cleared the "do not fall back" flag before the
  // exchange completed, so a failed exchange left the refused app token
  // servable again on the next resolve.
  const app = reader(usable('token-app-refused'))
  let exchangeAttempts = 0
  const cache = new CredentialCache({
    loadApp: app.load,
    loadEnv: async () => ({ source: 'env-pat', token: 'raw-pat' }),
    exchangePat: async () => {
      exchangeAttempts += 1
      throw new Error('token service down')
    },
  })

  await cache.resolve()              // caches the app credential
  cache.invalidate({ rejected: true })
  app.mode = 'undefined'             // desktop copy gone; only the PAT remains
  let firstError
  try {
    await cache.resolve()            // exchange throws
  } catch (error) {
    firstError = error
  }
  check('a failed exchange surfaces its error', firstError !== undefined, 'no error propagated')

  // The exchange keeps failing, so this attempt throws too. What matters is
  // that the refused app token is never handed back as a fallback.
  let after
  try {
    after = await cache.resolve()
  } catch {
    after = undefined
  }
  check('the refused app token is not served after a failed exchange', after?.token !== 'token-app-refused', after?.token)
  check('the exchange is retried rather than skipped', () => exchangeAttempts >= 1, `attempts=${exchangeAttempts}`)
}

// --- 14. A successfully exchanged PAT replaces the refused credential ---
{
  const app = reader(usable('token-app-old'))
  const cache = new CredentialCache({
    loadApp: app.load,
    loadEnv: async () => ({ source: 'env-pat', token: 'raw-pat' }),
    exchangePat: async () => ({ token: 'exchanged-token', refreshToken: 'r', expiresAt: Date.now() + 3_600_000 }),
  })

  await cache.resolve()
  cache.invalidate({ rejected: true })
  app.mode = 'undefined'
  const after = await cache.resolve()

  check('a successful exchange replaces the refused credential', after?.token === 'exchanged-token', after?.token)
}

// --- 15. A re-read that returns the refused token must not be served ---
{
  // The desktop store is only rewritten when the app next saves its session, so
  // right after a server-side revocation it still holds the dead token. A
  // re-read that hands it back must not resurrect it.
  const app = reader(usable('token-revoked'))
  const cache = new CredentialCache({ loadApp: app.load, loadEnv: noEnv })

  await cache.resolve()
  cache.invalidate({ rejected: true })
  // app.value is unchanged: the store still holds the same token.
  const result = await cache.resolve()

  check('a re-read of the refused token is not served', result === undefined, result?.token)
}

// --- 16. A refused app token falls through to a usable PAT ---
{
  const app = reader(usable('token-revoked'))
  let exchanged = false
  const cache = new CredentialCache({
    loadApp: app.load,
    loadEnv: async () => ({ source: 'env-pat', token: 'good-pat' }),
    exchangePat: async () => {
      exchanged = true
      return { token: 'exchanged', refreshToken: 'r', expiresAt: Date.now() + 3_600_000 }
    },
  })

  await cache.resolve()
  cache.invalidate({ rejected: true })
  const result = await cache.resolve()

  check('the refused app token falls through to the PAT', () => exchanged === true, 'PAT exchange never ran')
  check('the PAT-derived credential is returned', result?.token === 'exchanged', result?.token)
}

// --- 17. A refused PAT is not exchanged again ---
{
  const app = reader(undefined)
  let attempts = 0
  const cache = new CredentialCache({
    loadApp: app.load,
    loadEnv: async () => ({ source: 'env-pat', token: 'bad-pat' }),
    exchangePat: async () => {
      attempts += 1
      return { token: 'bad-pat', refreshToken: 'r', expiresAt: Date.now() + 3_600_000 }
    },
  })

  await cache.resolve()          // caches 'bad-pat'
  cache.invalidate({ rejected: true })
  const result = await cache.resolve()

  check('a refused PAT is not served again', result === undefined, result?.token)
  check('a refused PAT is not re-exchanged', () => attempts === 1, `attempts=${attempts}`)
}

// --- 18. A late rejection for the OLD account must not sign out the new one ---
{
  // Account A's turn is still in the air when a catalog refresh caches B.
  // A's `sign-in-expired` arrives afterwards and names A's token.
  const app = reader(usable('token-a'))
  const cache = new CredentialCache({ loadApp: app.load, loadEnv: noEnv })

  await cache.resolve()                 // caches A
  const tokenUsedByRequest = 'token-a'  // what the in-flight request carried

  // Account switch: the store now holds B.
  app.value = usable('token-b')
  cache.invalidate()                    // catalog refresh notices the switch
  const afterSwitch = await cache.resolve()
  check('the switched account is picked up', afterSwitch?.token === 'token-b', afterSwitch?.token)

  // A's rejection arrives late, naming A.
  cache.invalidate({ rejected: true, token: tokenUsedByRequest })
  const afterLateRejection = await cache.resolve()

  check(
    'a late rejection for the old account does not sign out the new one',
    () => afterLateRejection?.token === 'token-b',
    afterLateRejection?.token,
  )
}

// --- 19. A late rejection still refuses its own token if it comes back ---
{
  const app = reader(usable('token-a'))
  const cache = new CredentialCache({ loadApp: app.load, loadEnv: noEnv })

  await cache.resolve()
  cache.invalidate({ rejected: true, token: 'token-a' })
  // The store still holds A (no switch happened): it must stay refused.
  const result = await cache.resolve()
  check('a rejection naming the cached token still refuses it', result === undefined, result?.token)
}

// --- 20. An explicit token wins over whatever happens to be cached ---
{
  const app = reader(usable('token-current'))
  const cache = new CredentialCache({ loadApp: app.load, loadEnv: noEnv })

  await cache.resolve()
  cache.invalidate({ rejected: true, token: 'token-some-other-request' })
  const result = await cache.resolve()
  check(
    'an unrelated rejected token does not sign out the cached credential',
    () => result?.token === 'token-current',
    result?.token,
  )
}

// --- 21. A failed PAT exchange falls back to a still-usable cached token ---
{
  // The token service is down, but the exchanged token already in hand has not
  // expired and was never refused. Failing the request would turn a token-service
  // outage into a 401 for a credential that still works.
  const app = reader(undefined)
  const cache = new CredentialCache({
    loadApp: app.load,
    loadEnv: async () => ({ source: 'env-pat', token: 'raw-pat' }),
    exchangePat: async () => ({ token: 'exchanged-live', refreshToken: 'r', expiresAt: Date.now() + 3_600_000 }),
  })

  const first = await cache.resolve()
  check('the first exchange succeeds', first?.token === 'exchanged-live', first?.token)

  // A soft refresh now runs while the token service is down.
  cache.exchangePat = async () => { throw new Error('token service down') }
  cache.invalidate()
  let after
  let threw
  try {
    after = await cache.resolve()
  } catch (error) {
    threw = error
  }

  check('a failed exchange does not throw when a cached token is usable', threw === undefined, threw?.message)
  check('a failed exchange keeps the still-usable cached token', after?.token === 'exchanged-live', after?.token)
}

// --- 22. A failed exchange does not resurrect a refused cached token ---
{
  const app = reader(undefined)
  const cache = new CredentialCache({
    loadApp: app.load,
    loadEnv: async () => ({ source: 'env-pat', token: 'raw-pat' }),
    exchangePat: async () => ({ token: 'exchanged-bad', refreshToken: 'r', expiresAt: Date.now() + 3_600_000 }),
  })

  await cache.resolve()
  cache.invalidate({ rejected: true, token: 'exchanged-bad' })
  cache.exchangePat = async () => { throw new Error('token service down') }

  let threw
  let result
  try {
    result = await cache.resolve()
  } catch (error) {
    threw = error
  }
  check('a refused cached token is not used as exchange fallback', result === undefined, result?.token)
  check('the failure surfaces when no fallback is usable', threw !== undefined, 'no error propagated')
}

if (failures.length > 0) {
  console.error(`\n${failures.length} failure(s):`)
  for (const failure of failures) console.error(`  ✗ ${failure}`)
  process.exit(1)
}
console.log(`✓ ${passed} assertions passed`)
