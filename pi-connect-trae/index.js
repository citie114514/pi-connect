/**
 * DSH Connect Trae — Pi extension.
 *
 * Port of the DeepSeek Harness plugin `dsh-connect-trae` for the Pi coding
 * agent. Reuses the plugin's protocol core (`lib/trae-core.js`, surgically
 * extracted from the DSH bundle) unchanged: credential store, token refresh,
 * device identity, loopback shim, SOLO upstream, remote catalog, SSE bridge.
 *
 * Registers two native Pi providers, mirroring the DSH bundle's two routes:
 *   - `trae`        (domestic / CN gateway)
 *   - `trae-global` (international / trae.ai gateway)
 *
 * Each provider routes through its region's loopback shim exactly as in DSH:
 * the shim speaks OpenAI on 127.0.0.1 and the verified Trae SOLO protocol on
 * the way out. The shim token is the only credential Pi ever sees.
 *
 * @module dsh-connect-trae-pi
 */
import { join } from "node:path";
import { homedir } from "node:os";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { stream, streamSimple } from "@earendil-works/pi-ai/compat";
import {
  TRAE_PROVIDERS,
  TRAE_PROVIDER_DISPLAY_NAMES,
  REGION_GATEWAYS,
  TraeCatalog,
  TraeCredentialStore,
  TraeDelegatingUpstreamClient,
  TraeSoloBridge,
  TraeSoloRemoteCatalogClient,
  TraeSoloUpstreamClient,
  createTraeShim,
  fallbackModelsFor,
  mergeTraeModelSources,
  refreshTraeCredential,
  regionOfCredential,
  resolveTraeIdentity,
  traeModelDisplayName,
  traeInputModalities,
  deriveCatalog,
  sanitizeCatalog,
  traeStorageCandidates,
} from "./lib/trae-core.js";
import { registerTraeCommands } from "./commands.js";

/** Every region, matching the DSH bundle's card tab order. */
const REGION_KEYS = ["cn", "ai"];

/**
 * Trae's thinking levels ↔ wire values, mirroring `TRAE_REASONING_WIRE` in the
 * protocol core. Duplicated here because the core is a generated artefact and
 * does not export it; keep the two in sync.
 */
const TRAE_REASONING_WIRE = {
  minimal: "minimal",
  low: "light",
  medium: "medium",
  high: "high",
  xhigh: "extra_high",
};

/** How long a discovered Trae model directory stays fresh before rediscovery. */
const CATALOG_TTL_MS = 30 * 60 * 1000;

/**
 * After a failed discovery, wait this long before another request-path attempt.
 * The last good directory serves requests in the meantime; without a backoff
 * every request would re-fire the full per-function discovery against a
 * struggling upstream. Matches the Qoder plugin's `CATALOG_RETRY_AFTER_FAILURE_MS`.
 */
const CATALOG_RETRY_AFTER_FAILURE_MS = 60 * 1000;

/**
 * Whether a discovered model is Trae's own internal agent entry rather than
 * something a user can chat with. Matched on the wire id only — the display
 * name is user-facing text and may legitimately contain these words.
 */
function isAgentInternalModel(model) {
  const id = typeof model?.id === "string" ? model.id.trim().toLowerCase() : "";
  return id.startsWith("search_agent_") || id.includes("paygo");
}

/** Where the plugin-owned refreshed credential copies live inside the Pi agent dir. */
function piOwnDir() {
  return join(homedir(), ".pi", "agent", "cache", "dsh-connect-trae");
}

/**
 * On-disk catalog cache, one file per region.
 *
 * `TraeCatalog` is in-memory only and seeds itself with the static fallback
 * roster, which is four models for CN. The live directory is discovered from
 * the SOLO endpoint, and that discovery is asynchronous — so anything that
 * reads the model list before the first discovery lands (a fresh process, and
 * therefore `pi --list-models`, `/scoped-models`, and the model picker on
 * startup) only ever saw those four. The visible symptoms were "模型加载不全"
 * and scoped-model selections that "disappear" on the next launch: the saved
 * ids were being matched against the fallback roster, which does not contain
 * them.
 *
 * Persisting the discovered roster makes the first read of a new process a
 * synchronous hit, exactly like the Qoder port's `.qoder-catalog.*.json`.
 */
function catalogCachePath(region) {
  return join(piOwnDir(), `catalog-${region}.json`);
}

/** Read the cached roster for a region, or `undefined` when unusable. */
function loadCachedCatalog(region) {
  const path = catalogCachePath(region);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (parsed?.version !== 1) return undefined;
    if (!Array.isArray(parsed.models) || parsed.models.length === 0) return undefined;
    return parsed.models;
  } catch {
    // A damaged cache is ignored; the next successful discovery replaces it.
    return undefined;
  }
}

/** Persist the roster for a region. Best-effort: a failure only costs a cold start. */
function saveCachedCatalog(region, models, logger) {
  const path = catalogCachePath(region);
  const tmp = `${path}.tmp`;
  try {
    mkdirSync(piOwnDir(), { recursive: true });
    writeFileSync(tmp, JSON.stringify({ version: 1, savedAt: Date.now(), models }, null, 2), "utf8");
    renameSync(tmp, path);
  } catch (error) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      // Leftover temp file is inert.
    }
    logger?.warn?.(`trae: could not save catalog for ${region}`, error);
  }
}

/**
 * Whether a stored credential can still be turned into a usable token.
 *
 * `check()` reports a provider as available from the stored credential alone,
 * so it must not refresh (see its comment). That leaves one question it still
 * has to answer honestly: is this credential merely *stale* — an expired
 * access token with a live refresh token, which the next request will renew —
 * or is it *dead* — expired, with no refresh token or an expired one, which
 * only a fresh sign-in in Trae can fix? A stale credential belongs in the
 * model list; a dead one does not, because nothing a user does in Pi can make
 * it work.
 */
function isTraeCredentialRecoverable(credential) {
  // 30 s of clock skew, matching the store's own refresh margin: a token that
  // is about to expire is renewed by the request path, not treated as dead.
  if (credential.expiresAtMs > Date.now() + 30_000) return true;
  if (credential.refreshToken === undefined) return false;
  if (credential.refreshExpiresAtMs === undefined) return true;
  return credential.refreshExpiresAtMs > Date.now();
}

/**
 * Logger that keeps quiet unless `PI_CONNECT_DEBUG=1`.
 *
 * Pi's TUI owns the terminal: a stray `console.info` during activation prints
 * over the input line and leaves it corrupted — the "打开 cli 时在输入栏弹出加载
 * 信息" complaint. Progress chatter therefore goes nowhere by default, and
 * anything the user actually needs to see is delivered through
 * `ctx.ui.notify`, which the TUI renders as a toast instead of raw stderr.
 *
 * `error` stays enabled unconditionally: it is only reached from the
 * activation-failure path, where `ctx.ui` does not exist yet and silence would
 * mean "no models and no explanation".
 */
function createLogger() {
  if (process.env.PI_CONNECT_DEBUG !== "1") {
    return {
      info: () => {},
      warn: () => {},
      error: (message, detail) => console.error(`[dsh-connect-trae] ${message}`, detail ?? ""),
    };
  }
  return {
    warn: (message, detail) => console.warn(`[dsh-connect-trae] ${message}`, detail ?? ""),
    info: (message) => console.info(`[dsh-connect-trae] ${message}`),
    error: (message, detail) => console.error(`[dsh-connect-trae] ${message}`, detail ?? ""),
  };
}

/**
 * One region's stack: credential store, catalog, shim, upstream bridge.
 */
class RegionStack {
  constructor(region, logger) {
    this.region = region;
    this.logger = logger;
    /** When the current model directory was discovered; 0 means never. */
    this.modelsDiscoveredAt = 0;
    /**
     * Whether a non-empty directory has been landed at least once. Kept apart
     * from `modelsPending` so a refresh can never mistake an in-flight
     * discovery for an expired one and start a duplicate.
     */
    this.modelsReady = false;
    /** The in-flight discovery, shared by callers that arrive during it. */
    this.modelsPending = undefined;
    /** When the last discovery attempt failed; drives the retry backoff. */
    this.modelsFailedAt = 0;
    this.catalog = new TraeCatalog(region);
    this.identity = async () => {
      const store = this.store;
      const hint = region === "ai" ? "solo-sg" : "cn";
      try {
        // Read the credential WITHOUT resolving it. `resolve()` may start a
        // token refresh, and that refresh callback (below) awaits `device()`
        // → `identity()` → back here: the re-entrant call returns the SAME
        // in-flight refresh promise, so the refresh can never settle and every
        // caller deadlocks. Observed 2026-10-12: an expired CN token hung the
        // whole model runtime, so pi listed no models at all (not just Trae's).
        // DSH's own bundle reads `store.current()` here for exactly this
        // reason; `current()` is a plain local read with no refresh.
        const credential = await store.current();
        const candidates = store.candidates();
        return await resolveTraeIdentity(
          credential === undefined
            ? []
            : candidates.filter((c) => c.edition === credential.edition),
          hint,
        );
      } catch {
        // Identity is best-effort; degrade to CLI identity.
        return resolveTraeIdentity([], hint).catch(() => undefined);
      }
    };
    this.store = new TraeCredentialStore({
      region,
      edition: "auto",
      refresh: async (credential) => refreshTraeCredential(credential, undefined, await this.device()),
    });
    this.upstream = new TraeSoloUpstreamClient({
      credential: () => this.store.resolve(),
      identity: this.identity,
      log: (message, detail) => this.logger.warn(message, detail),
    });
    this.remoteCatalog = new TraeSoloRemoteCatalogClient({
      credential: () => this.store.resolve(),
    });
    this.wire = { byId: new Map(), byName: new Map(), callableKeys: new Set(), resolved: false };
    this.wireResolver = (displayId) =>
      this.wire.byId.get(displayId) ?? this.wire.byName.get(String(displayId ?? "").trim().toLowerCase());
    const bridge = new TraeSoloBridge(this.upstream, this.catalog, this.wireResolver);
    this.delegating = new TraeDelegatingUpstreamClient(bridge);
    this.shim = undefined;
  }

  /**
   * Create the loopback shim on demand.
   *
   * Pi's extension contract forbids starting sockets in the factory, so the
   * shim is created from `session_start` (warm-up) or from
   * `auth.apiKey.resolve` on the first model request.
   */
  startShim() {
    if (this.shim !== undefined) return this.shim;
    this.shim = createTraeShim({
      catalog: this.catalog,
      client: this.delegating,
      logger: this.logger,
    });
    return this.shim;
  }

  /** Start the shim (if needed) and wait until it is listening. */
  async ensureShim() {
    const shim = this.startShim();
    await shim.ready;
    return shim;
  }

  /**
   * Replace the roster and persist it, so the next process starts from the
   * live list instead of the static fallback.
   */
  commitCatalog(models) {
    this.catalog.set(models);
    saveCachedCatalog(this.region, this.catalog.current(), this.logger);
  }

  /**
   * Make the region ready to serve a request: shim listening + the wire map
   * (model id → Trae `config_name`/function) discovered at least once.
   *
   * The bridge needs the wire map to translate a model id into a callable
   * `config_name`; with an empty map it would forward the display id and the
   * upstream answers `4001 param is invalid`. Discovery is cached after the
   * first success, and a failure resets the cache so the next request retries.
   */
  async ensureReady({ rediscover = false, signal } = {}) {
    // Claim the discovery slot *before* the `ensureShim()` await. Starting it
    // afterwards leaves a window in which a concurrent caller sees
    // `modelsPending === undefined` and starts a second discovery — the exact
    // duplicate-fetch race the single-flight slot exists to prevent.
    const needsDiscovery = (this.modelsReady === false || rediscover) && this.modelsPending === undefined;
    if (needsDiscovery) {
      this.modelsPending = this.runDiscovery(signal);
    }
    const shim = await this.ensureShim();
    if (this.modelsPending !== undefined) await this.modelsPending;
    return shim;
  }

  /** One discovery flight; owns the `modelsPending` slot. */
  runDiscovery(signal) {
    // Release the slot inside the same tick that produces the result, not in a
    // trailing `.finally`. A `.finally` handler runs only after the promise it
    // returns has settled, so a forced caller awaiting the flight could still
    // observe the stale slot and mistake it for a new run.
    const settle = (result) => {
      if (this.modelsPending === flight) this.modelsPending = undefined;
      return result;
    };
    const flight = this.discoverModels(signal)
      .then((outcome) => {
          // Nothing usable came back. Record it so the backoff applies, but do
          // not discard what is already being served: `discoverModels` leaves
          // the previous catalog and wire map untouched on this path.
          if (outcome.models.length === 0) {
            this.modelsFailedAt = Date.now();
            this.logger?.warn?.(
              `trae: model directory unavailable for ${this.region}; keeping the previous directory`,
              outcome.failures,
            );
            return settle(false);
          }
          // Only a full, non-empty answer advances the clock. A partial one is
          // still applied (those models are callable), but the next request
          // retries so the models from the failed function can be picked up.
          this.applyDirectory(outcome.models, outcome.wire);
          if (outcome.complete) {
            this.modelsDiscoveredAt = Date.now();
            this.modelsFailedAt = 0;
            this.modelsReady = true;
          } else {
            this.modelsFailedAt = Date.now();
            this.logger?.warn?.(
              `trae: model directory for ${this.region} is incomplete; serving it but retrying on the next request`,
              outcome.failures,
            );
          }
          return settle(true);
        })
        .catch((error) => {
          this.logger?.warn?.(`trae: model directory discovery failed for ${this.region}`, error);
          this.modelsFailedAt = Date.now();
          return settle(false);
        });
    return flight;
  }

  /**
   * Land a discovered directory: replace the catalog and the wire map together.
   *
   * Only ever called with a non-empty result, so a failed or empty discovery
   * can never clear the maps a live request depends on.
   */
  applyDirectory(models, wire) {
    this.commitCatalog(deriveCatalog(sanitizeCatalog(models), new Set(), {}));
    this.wire.callableKeys.clear();
    this.wire.byId.clear();
    this.wire.byName.clear();
    // The wire map is keyed by model id, but the bridge resolves a request's
    // `model` by display name first, so the display name needs its own index.
    // Deriving it from `models` — not from the wire map's keys — is what keeps
    // models whose display name differs from their id resolvable.
    for (const model of models) {
      this.wire.callableKeys.add(model.id.trim().toLowerCase());
      this.wire.callableKeys.add(model.name.trim().toLowerCase());
      const target = wire.get(model.id);
      if (target === undefined) continue;
      this.wire.byId.set(model.id, target);
      this.wire.byName.set(model.name.trim().toLowerCase(), target);
    }
    this.wire.resolved = true;
  }

  /**
   * Re-discover the model directory when it has gone stale.
   *
   * The request path calls this once per `auth.apiKey.resolve`, so inside the
   * 30-minute window it is a `Date.now()` subtraction and nothing else.
   * `force` skips the TTL for an explicit refresh (`refreshModels`). Failures
   * leave `modelsDiscoveredAt` untouched, so the last good directory is served
   * and the next call retries.
   */
  async refreshCatalog({ force = false, signal } = {}) {
    if (this.modelsPending !== undefined) {
      // A caller arriving mid-flight normally joins it — it is already asking
      // upstream. A *forced* caller is the explicit refresh and expects fresh
      // data, so it must not inherit the stale result: wait for the run to
      // settle, then start one more below.
      const inflight = this.modelsPending;
      if (!force) return inflight;
      try {
        await inflight;
      } catch {
        // The forced path retries regardless of how the joined run ended.
      }
      if (this.modelsPending !== undefined && this.modelsPending !== inflight) {
        return this.modelsPending;
      }
    }
    if (!force && this.modelsReady && Date.now() - this.modelsDiscoveredAt < CATALOG_TTL_MS) return null;
    // A discovery just failed; the last good directory serves the request, so
    // do not hammer the upstream on every request. A forced refresh (the
    // explicit refreshModels path) skips the backoff deliberately.
    if (!force && Date.now() - this.modelsFailedAt < CATALOG_RETRY_AFTER_FAILURE_MS) return null;
    // Ask `ensureReady` to rediscover without touching `modelsReady`: that flag
    // means "a directory has landed", and a failed refresh must not revoke it —
    // the previous directory is still serving requests.
    return this.ensureReady({ rediscover: true, signal });
  }

  /**
   * Kick off a stale-directory rediscovery without waiting for it.
   *
   * Used by the request path once the wire map exists: the cache can already
   * serve the request, so the discovery runs in the background instead of
   * adding up to ~90s (3 directory functions × 30s ceiling) to every turn
   * against a struggling upstream.
   */
  refreshCatalogInBackground() {
    void this.refreshCatalog().catch(() => {});
  }

  /**
   * The loopback base URL when the shim is running, or a placeholder.
   *
   * The placeholder is display-only: the authoritative base URL travels with
   * `auth.apiKey.resolve`, and `ModelRuntime.prepareRequest` overwrites the
   * model's `baseUrl` from it before any request is sent.
   */
  baseUrlOrPlaceholder() {
    if (this.shim === undefined) return "http://127.0.0.1:0/v1";
    try {
      return `${this.shim.baseUrl()}/v1`;
    } catch {
      return "http://127.0.0.1:0/v1";
    }
  }

  async close() {
    if (this.shim !== undefined) await this.shim.close();
  }

  async device() {
    try {
      const identity = await this.identity();
      return { deviceId: identity.deviceId, machineId: identity.machineId };
    } catch {
      return undefined;
    }
  }

  /**
   * Fetch the live model directory and merge the two Trae sources (remote
   * skeleton + wire config names), then rebuild the callable-key maps.
   */
  async discoverModels(signal) {
    const [remoteResult, soloResult] = await Promise.all([
      this.remoteCatalog.fetchModels(signal).then(
        (models) => ({ models, failures: [] }),
        (error) => ({ models: [], failures: [`remote: ${String(error).slice(0, 120)}`] }),
      ),
      // The SOLO source exposes per-function failures alongside a partial
      // roster; `fetchModels` is the plain-array form for callers that do not
      // care. Fall back when an older extraction lacks the detailed variant.
      typeof this.upstream.fetchModelsDetailed === "function"
        ? this.upstream.fetchModelsDetailed(signal).then(
            (result) => ({ models: result.models, failures: result.failures ?? [] }),
            (error) => ({ models: [], failures: [`solo: ${String(error).slice(0, 120)}`] }),
          )
        : this.upstream.fetchModels(signal).then(
            (models) => ({ models, failures: [] }),
            (error) => ({ models: [], failures: [`solo: ${String(error).slice(0, 120)}`] }),
          ),
    ]);
    const failures = [...remoteResult.failures, ...soloResult.failures];
    // The remote directory is the merge skeleton, so losing it usually means an
    // empty merge even when SOLO answered fine. Falling back to the wire roster
    // keeps the region usable: those entries are exactly the models the bridge
    // can call, they just lack the remote skeleton's display extras.
    const merged = mergeTraeModelSources(remoteResult.models, soloResult.models);
    if (merged.length === 0 && soloResult.models.length > 0) {
      failures.push("remote: unavailable; serving the SOLO roster without the remote skeleton");
      const publicSoloModels = soloResult.models.filter((model) => !isAgentInternalModel(model));
      if (publicSoloModels.length < soloResult.models.length) {
        failures.push(
          `remote: dropped ${soloResult.models.length - publicSoloModels.length} agent-internal model(s) from the fallback roster`,
        );
      }
      for (const model of publicSoloModels) {
        merged.push({
          id: model.id,
          name: model.name,
          input: ["text"],
          ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
          ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
          ...(model.creditMultiplier === undefined ? {} : { creditMultiplier: model.creditMultiplier }),
          // Mirror `mergeTraeModelSources`: without `reasoningEfforts` the
          // provider descriptor reports `reasoning: false`, so every thinking
          // level silently disappears from the model picker.
          ...(model.reasoning === undefined
            ? {}
            : {
                reasoning: model.reasoning,
                reasoningEfforts: Object.fromEntries(
                  model.reasoning.supported.map((effort) => [effort, TRAE_REASONING_WIRE[effort] ?? effort]),
                ),
              }),
          ...(model.id === "" ? {} : { wireConfigName: model.id }),
          ...(model.function === undefined ? {} : { wireFunction: model.function }),
        });
      }
    }
    const wire = new Map();
    for (const model of merged) {
      if (model.wireConfigName !== undefined) {
        wire.set(model.id, {
          configName: model.wireConfigName,
          ...(model.wireFunction === undefined ? {} : { function: model.wireFunction }),
        });
      }
    }
    return { models: merged, wire, complete: failures.length === 0, failures };
  }
}

/**
 * Build the native Pi provider for one region.
 *
 * Models are mapped from the region's catalog to pi-ai descriptors whose
 * baseUrl points at the loopback shim; Pi's openAI-completions API then routes
 * requests through it, exactly as DSH's PiAiAdapter did.
 */
function createTraePiProvider(stack, logger) {
  const region = stack.region;
  const providerId = TRAE_PROVIDERS[region];
  const displayName = TRAE_PROVIDER_DISPLAY_NAMES[region];

  const buildModels = () => {
    const baseUrl = stack.baseUrlOrPlaceholder();
    return stack.catalog.current().map((info) => {
      // Pi has no per-model context budget card, so the DSH bundle's Max-window
      // selector is unreachable here and a row on its dev window would sit at
      // 200K/256K forever. Trae's live directory publishes both windows
      // (`context_window_tokens.dev` → `contextWindow`, `.max` →
      // `maxContextWindow`); advertise the model's own Max when it offers one,
      // and never invent a value for a model that does not.
      const contextWindow = info.maxContextWindow ?? info.contextWindow ?? 200000;
      return {
        id: info.id,
        name: traeModelDisplayName(info),
        api: "openai-completions",
        provider: providerId,
        baseUrl,
        input: traeInputModalities(info),
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        reasoning: info.reasoningEfforts !== undefined,
        ...(info.reasoningEfforts === undefined
          ? {}
          : {
              thinkingLevelMap: {
                off: null,
                minimal: null,
                low: info.reasoningEfforts.low ?? null,
                medium: null,
                high: info.reasoningEfforts.high ?? null,
                xhigh: info.reasoningEfforts.xhigh ?? null,
                max: null,
              },
            }),
        contextWindow,
        // Pi's `--list-models` renders maxTokens without an undefined guard,
        // and a declared value only bounds the thinking budget (pi-ai sends
        // `options.maxTokens`, never `model.maxTokens`, as the request
        // ceiling), so advertising the context window is display-safe and
        // never truncates — matching the DSH bundle's no-output-ceiling rule.
        maxTokens: info.maxTokens === undefined ? contextWindow : info.maxTokens,
        compat: { supportsReasoningEffort: info.reasoningEfforts !== undefined },
      };
    });
  };

  const provider = {
    id: providerId,
    name: displayName,
    baseUrl: undefined,
    auth: {
      apiKey: {
        name: `${displayName} loopback shim token`,
        async check() {
          try {
            // Answer from the stored credential WITHOUT resolving it, exactly
            // as `identity()` does above and for the same reason: `resolve()`
            // starts a token refresh, and a refresh that fails for any reason
            // (network, upstream 5xx, a rotated-away refresh token) threw here
            // and was swallowed into `undefined`. Pi treats a falsy check as
            // "not signed in" and removes the provider from the model list, so
            // a transient refresh failure looked like "Trae 又没了" — the
            // account was still signed in the whole time, and the very next
            // attempt would have refreshed fine.
            //
            // A stored-but-unusable credential is reported as available on
            // purpose: hiding the provider gives the user nothing to act on,
            // while keeping it means the request path surfaces the real error
            // ("sign in again in Trae") at the moment they try a model. The one
            // exception is a credential that is genuinely unrecoverable — an
            // expired access token whose refresh token is missing or also
            // expired — because there the models cannot work until the user
            // signs in again, and a visible-but-dead provider is just noise.
            const credential = await stack.store.current();
            if (credential === undefined) return undefined;
            if (regionOfCredential(credential) !== region) return undefined;
            if (!isTraeCredentialRecoverable(credential)) return undefined;
            return { type: "api_key", source: displayName };
          } catch {
            return undefined;
          }
        },
        async resolve({ credential }) {
          // Never start a socket for a region with no usable sign-in: the
          // runtime also calls `resolve` while probing whether to refresh, and
          // an unsigned region must stay completely inert.
          let appCredential;
          try {
            appCredential = await stack.store.resolve();
          } catch {
            return undefined;
          }
          if (appCredential === undefined || regionOfCredential(appCredential) !== region) return undefined;
          // The request path: start the shim on demand, make sure the wire map
          // is loaded, then refresh the directory if it has gone stale. Pi
          // overrides the model's baseUrl with the returned one before sending.
          const shim = await stack.ensureReady();
          // Once a directory exists the cache can serve the request, so a
          // stale-directory rediscovery must not block the turn (up to ~90s:
          // 3 directory functions × 30s ceiling, retried on every request
          // without a backoff). The test is "do we have models", not "is the
          // wire map populated" — a wire map may legitimately be empty when
          // every id is already its own wire id, and the catalog is seeded
          // with the static fallback. First-ever discovery still blocks inside
          // `ensureReady`; everything after runs in the background.
          if (stack.catalog.current().length > 0) stack.refreshCatalogInBackground();
          const apiKey = credential?.key ?? shim.token();
          if (apiKey === undefined || apiKey.length === 0) return undefined;
          return { auth: { apiKey, baseUrl: `${shim.baseUrl()}/v1` }, source: displayName };
        },
      },
    },
    getModels: () => buildModels(),
    refreshModels: async (context) => {
      if (context.stored?.models?.length) {
        await context.publish({
          persist: { models: context.stored.models, checkedAt: context.stored.checkedAt },
          update: () => {},
        });
      }
      if (!context.allowNetwork || context.signal.aborted) return;
      try {
        // Explicit refresh: skip the TTL, otherwise a directory discovered
        // moments ago would make the user's refresh a no-op.
        await stack.refreshCatalog({ force: true, signal: context.signal });
        if (context.signal.aborted) return;
        const list = buildModels();
        await context.publish({
          persist: { models: list, checkedAt: Date.now() },
          update: () => {},
        });
      } catch (error) {
        logger.warn(`trae[pi]: live ${region} model directory unavailable; serving fallback catalog`, error);
        if (stack.catalog.current().length === 0) stack.catalog.set(fallbackModelsFor(region));
      }
    },
    stream: (model, context, options) => stream(model, context, options),
    streamSimple: (model, context, options) => streamSimple(model, context, options),
  };
  return provider;
}

/** Pi extension factory. */
export default async function activate(pi) {
  const logger = createLogger();

  const stacks = [];
  try {
    for (const region of REGION_KEYS) {
      // The factory registers the provider and seeds the catalog from the last
      // discovered roster (or the static fallback on a cold start). Per Pi's
      // extension contract it starts no socket here: the shim is opened from
      // `session_start` or on the first model request.
      const stack = new RegionStack(region, logger);
      const cached = loadCachedCatalog(region);
      if (cached === undefined) {
        stack.catalog.set(fallbackModelsFor(region));
      } else {
        try {
          stack.catalog.set(cached);
        } catch {
          stack.catalog.set(fallbackModelsFor(region));
        }
      }
      stacks.push(stack);
      pi.registerProvider(createTraePiProvider(stack, logger));
      logger.info(
        `registered provider ${TRAE_PROVIDERS[region]} (${TRAE_PROVIDER_DISPLAY_NAMES[region]}) with ${stack.catalog.current().length} models`,
      );
    }
  } catch (error) {
    logger.error("activation failed; Trae models will be unavailable", error);
  }

  // Warm each region's shim once a session exists (and only then — a
  // session-less invocation such as `pi --list-models` must not open sockets).
  //
  // Failures surface through `ctx.ui.notify` rather than the console: writing
  // to stderr while the TUI owns the screen prints over the input line, which
  // is what "打开 cli 时在输入栏弹出加载信息" was.
  pi.on?.("session_start", async (_event, ctx) => {
    await Promise.all(
      stacks.map(async (stack) => {
        try {
          let credential;
          try {
            credential = await stack.store.resolve();
          } catch (error) {
            if (error instanceof Error && error.message.startsWith("trae: no signed-in account")) return;
            throw error;
          }
          if (credential === undefined) return;
          await stack.ensureReady();
          logger.info(`ready: ${TRAE_PROVIDERS[stack.region]} (${stack.catalog.current().length} models)`);
        } catch (error) {
          logger.warn(`trae ${stack.region}: shim/catalog warm-up failed`, error);
          ctx?.ui?.notify?.(`Trae ${stack.region}: 预热失败，模型可能不可用（${error?.message ?? error}）`, "warning");
        }
      }),
    );
  });

  // Daily check-in / usage, surfaced as Pi slash commands.
  registerTraeCommands(pi, stacks);

  pi.on?.("session_shutdown", () => {
    for (const stack of stacks) void stack.close();
  });
}
