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

if (failures.length > 0) {
  console.error(`\n${failures.length} failure(s):`)
  for (const failure of failures) console.error(`  ✗ ${failure}`)
  process.exit(1)
}
console.log(`✓ ${passed} assertions passed`)
