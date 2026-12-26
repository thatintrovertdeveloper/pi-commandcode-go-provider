import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { resolveApiKey } from "./auth.js";
import { resolveAgentCacheDir } from "./cache-dir.js";
import { writeFileAtomicNoFollow } from "./fs-safe.js";
import { readJsonCapped } from "./http.js";
import { COMMAND_CODE_GO_MODELS, registerCatalogModels } from "./catalog.js";
import { getCliVersion } from "./protocol.js";
import type { CommandCodeGoModel } from "./types.js";
import { isRecord } from "./types.js";
import { parseUpstreamGoCatalog, UPSTREAM_CATALOG_URL } from "./upstream-catalog.js";

const TIMEOUT_MS = 20_000;
/**
 * Cache layout marker: bump whenever catalog schema/fields change so older
 * cache files (e.g. v5 without `cost.cacheWrite` or `aliases`) refresh cleanly.
 */
export const CATALOG_CACHE_VERSION = 6;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;

interface CachedCatalogFile {
  version: number;
  models: CommandCodeGoModel[];
  /** Epoch ms when this payload was saved; freshness is judged on it, not mtime. */
  savedAt?: number;
}

export interface RefreshCatalogOptions {
  cachePath?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface RefreshCatalogResult {
  models: CommandCodeGoModel[];
  newCount: number;
  removedCount: number;
  updatedCount: number;
  source: "live" | "cache" | "fallback";
  error?: string;
}

const inFlightByCachePath = new Map<string, Promise<RefreshCatalogResult>>();
const memoryFallbackByCachePath = new Map<string, { models: CommandCodeGoModel[]; savedAt: number }>();

function getCachePath(override?: string): string {
  if (override) return override;
  return join(resolveAgentCacheDir(), "commandcode-go-catalog.json");
}

const MAX_CATALOG_CACHE_BYTES = 8 * 1024 * 1024;
const MAX_CACHED_MODELS = 1000;

function isFiniteRate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isValidCost(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (!isFiniteRate(value.input) || !isFiniteRate(value.output)) return false;
  if (value.cacheRead !== undefined && !isFiniteRate(value.cacheRead)) return false;
  if (value.cacheWrite !== undefined && !isFiniteRate(value.cacheWrite)) return false;
  if (value.tiers !== undefined) {
    if (!Array.isArray(value.tiers)) return false;
    for (const tier of value.tiers) {
      if (!isRecord(tier)) return false;
      if (!isFiniteRate(tier.input) || !isFiniteRate(tier.output)) return false;
      if (tier.cacheRead !== undefined && !isFiniteRate(tier.cacheRead)) return false;
      if (tier.cacheWrite !== undefined && !isFiniteRate(tier.cacheWrite)) return false;
      if (typeof tier.inputTokensAbove !== "number" || !Number.isFinite(tier.inputTokensAbove) || tier.inputTokensAbove <= 0) {
        return false;
      }
    }
  }
  return true;
}

function isModel(value: unknown): value is CommandCodeGoModel {
  if (!isRecord(value)) return false;
  if (typeof value.id !== "string" || value.id.trim().length === 0 || value.id.length > 300) return false;
  if (typeof value.name !== "string" || value.name.trim().length === 0 || value.name.length > 300) return false;
  if (typeof value.contextWindow !== "number" || !Number.isFinite(value.contextWindow) || value.contextWindow <= 0 || value.contextWindow > 100_000_000) return false;
  if (typeof value.maxTokens !== "number" || !Number.isFinite(value.maxTokens) || value.maxTokens <= 0 || value.maxTokens > 2_000_000) return false;
  if (typeof value.reasoning !== "boolean") return false;
  if (!isValidCost(value.cost)) return false;
  if (value.wireId !== undefined && (typeof value.wireId !== "string" || value.wireId.length === 0 || value.wireId.length > 300)) return false;
  if (value.aliases !== undefined && (!Array.isArray(value.aliases) || !value.aliases.every((a) => typeof a === "string" && a.length > 0 && a.length <= 300))) return false;
  if (value.input !== undefined && (!Array.isArray(value.input) || !value.input.every((m) => m === "text" || m === "image" || m === "audio"))) return false;
  return true;
}

/** Clock-skew allowance when judging a stored `savedAt` timestamp. */
const FUTURE_SKEW_MS = 60_000;

function readCacheEntry(cachePath: string): { models: CommandCodeGoModel[]; savedAt: number } | undefined {
  try {
    if (!existsSync(cachePath)) return undefined;
    const stats = statSync(cachePath);
    if (stats.size > MAX_CATALOG_CACHE_BYTES) return undefined;
    const parsed: unknown = JSON.parse(readFileSync(cachePath, "utf-8"));
    if (isRecord(parsed) && parsed.version === CATALOG_CACHE_VERSION && Array.isArray(parsed.models)) {
      const seen = new Set<string>();
      const models = parsed.models.filter(isModel).filter((model) => {
        if (seen.has(model.id)) return false;
        seen.add(model.id);
        return true;
      });
      if (models.length > 0) {
        const envelopeSavedAt =
          typeof parsed.savedAt === "number" && Number.isFinite(parsed.savedAt) && parsed.savedAt > 0
            ? parsed.savedAt
            : undefined;
        return { models: models.slice(0, MAX_CACHED_MODELS), savedAt: envelopeSavedAt ?? stats.mtimeMs };
      }
    }
  } catch {
    // Corrupt or unreadable cache: fall back to bundled catalog / refetch
  }
  return undefined;
}

function readValidCache(cachePath: string): CommandCodeGoModel[] | undefined {
  return readCacheEntry(cachePath)?.models;
}

export function loadCachedCatalog(cachePath?: string): CommandCodeGoModel[] {
  const target = getCachePath(cachePath);
  const disk = readCacheEntry(target);
  const memory = memoryFallbackByCachePath.get(target);
  // Prefer whichever representation is newer: a read-only-dir memory fallback
  // must not shadow a newer cache written by another host process (and vice versa).
  if (memory && (!disk || memory.savedAt >= disk.savedAt)) return memory.models;
  return disk?.models ?? COMMAND_CODE_GO_MODELS;
}

export function saveCachedCatalog(models: CommandCodeGoModel[], cachePath?: string): void {
  const target = getCachePath(cachePath);
  try {
    const payload: CachedCatalogFile = { version: CATALOG_CACHE_VERSION, models, savedAt: Date.now() };
    writeFileAtomicNoFollow(target, JSON.stringify(payload, null, 2));
    memoryFallbackByCachePath.delete(target);
  } catch {
    // Read-only dir or symlinked target: retain in-memory catalog for this process
    memoryFallbackByCachePath.set(target, { models: [...models], savedAt: Date.now() });
  }
}

/** True when a current-version disk (or read-only memory fallback) cache exists. */
export function hasCachedCatalog(cachePath?: string): boolean {
  const target = getCachePath(cachePath);
  return readValidCache(target) !== undefined || memoryFallbackByCachePath.has(target);
}

/** True when a current-version cache exists and is within the TTL window. */
export function isCatalogCacheFresh(cachePath?: string): boolean {
  const target = getCachePath(cachePath);
  const now = Date.now();
  const mem = memoryFallbackByCachePath.get(target);
  if (mem !== undefined) {
    const age = now - mem.savedAt;
    return age >= -FUTURE_SKEW_MS && age < CACHE_TTL_MS;
  }
  const entry = readCacheEntry(target);
  if (!entry) return false;
  // Age from the envelope `savedAt` (mtime fallback for legacy files): a future
  // timestamp beyond clock skew is never "fresh forever".
  const age = now - entry.savedAt;
  return age >= -FUTURE_SKEW_MS && age < CACHE_TTL_MS;
}

function diffCatalogs(
  previous: readonly CommandCodeGoModel[],
  liveModels: readonly CommandCodeGoModel[]
): { newCount: number; removedCount: number; updatedCount: number } {
  const previousByKey = new Map<string, CommandCodeGoModel>();
  for (const model of previous) {
    previousByKey.set(model.id.toLowerCase(), model);
  }
  const liveByKey = new Map<string, CommandCodeGoModel>();
  for (const model of liveModels) {
    liveByKey.set(model.id.toLowerCase(), model);
  }

  let newCount = 0;
  let updatedCount = 0;
  for (const [key, live] of liveByKey) {
    const prev = previousByKey.get(key);
    if (!prev) {
      newCount++;
    } else if (JSON.stringify(prev) !== JSON.stringify(live)) {
      updatedCount++;
    }
  }

  let removedCount = 0;
  for (const key of previousByKey.keys()) {
    if (!liveByKey.has(key)) removedCount++;
  }

  return { newCount, removedCount, updatedCount };
}

async function fetchAndStoreCatalog(
  cachePath: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<RefreshCatalogResult> {
  const previous = loadCachedCatalog(cachePath);
  const apiKey = resolveApiKey();

  try {
    const res = await fetchImpl(UPSTREAM_CATALOG_URL, {
      headers: {
        accept: "application/json",
        "x-command-code-version": getCliVersion(),
        "user-agent": "cli",
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      signal: signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      return {
        models: previous,
        newCount: 0,
        removedCount: 0,
        updatedCount: 0,
        source: "fallback",
        error: `HTTP ${res.status}`,
      };
    }

    const payload: unknown = await readJsonCapped(res, MAX_CATALOG_CACHE_BYTES);
    const liveModels = parseUpstreamGoCatalog(payload);
    if (!liveModels) {
      return {
        models: previous,
        newCount: 0,
        removedCount: 0,
        updatedCount: 0,
        source: "fallback",
        error: "Malformed upstream catalog payload",
      };
    }

    // Never wipe the catalog if upstream returns an unexpectedly empty list.
    if (liveModels.length === 0) {
      return {
        models: previous,
        newCount: 0,
        removedCount: 0,
        updatedCount: 0,
        source: "fallback",
        error: "Upstream catalog returned no Go-plan models",
      };
    }

    const { newCount, removedCount, updatedCount } = diffCatalogs(previous, liveModels);
    registerCatalogModels(liveModels);
    saveCachedCatalog(liveModels, cachePath);
    return {
      models: liveModels,
      newCount,
      removedCount,
      updatedCount,
      source: "live",
    };
  } catch (err) {
    return {
      models: previous,
      newCount: 0,
      removedCount: 0,
      updatedCount: 0,
      source: "fallback",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Fetches the authoritative upstream Go-plan catalog (matching
 * https://commandcode.ai/docs/plans/go) and replaces the cached list so added
 * models appear, updated metadata takes effect, and delisted models are pruned.
 * Network errors or empty/malformed payloads fall back to the existing catalog
 * without overwriting the cache. Concurrent fetches for the same cache path are
 * coalesced into one upstream request. Pass `force` to bypass the 6h TTL.
 */
export async function refreshCatalog(
  force = false,
  options: RefreshCatalogOptions = {}
): Promise<RefreshCatalogResult> {
  const cachePath = getCachePath(options.cachePath);
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;

  if (!force && isCatalogCacheFresh(cachePath)) {
    const cached = loadCachedCatalog(cachePath);
    registerCatalogModels(cached);
    return {
      models: cached,
      newCount: 0,
      removedCount: 0,
      updatedCount: 0,
      source: "cache",
    };
  }

  const existing = inFlightByCachePath.get(cachePath);
  if (existing) return existing;

  const task = fetchAndStoreCatalog(cachePath, fetchImpl, timeoutMs, options.signal).finally(() => {
    if (inFlightByCachePath.get(cachePath) === task) {
      inFlightByCachePath.delete(cachePath);
    }
  });
  inFlightByCachePath.set(cachePath, task);
  return task;
}
