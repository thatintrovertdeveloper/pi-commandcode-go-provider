import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAgentCacheDir } from "./cache-dir.js";
import { readTextCapped, writeFileAtomicNoFollow } from "./fs-safe.js";
import { readJsonCapped } from "./http.js";

/** Bundled offline fallback for `command-code` CLI version; live versions auto-refresh from npm at runtime. */
export const FALLBACK_CLI_VERSION = "1.96.1";

export const NPM_LATEST_URL = "https://registry.npmjs.org/command-code/latest";
const TTL_MS = 6 * 60 * 60 * 1000;
const TIMEOUT_MS = 5_000;
const SEMVER = /^\d+\.\d+\.\d+$/;
const MAX_CACHE_BYTES = 64 * 1024;
const MAX_NPM_BODY_BYTES = 1024 * 1024;
/** Clock-skew allowance for a cached `fetchedAt` in the future. */
const FUTURE_SKEW_MS = 5 * 60 * 1000;

/** Semver with plausible components (rejects cache-poisoning like 999.999.999). */
function isPlausibleVersion(value: string): boolean {
  if (!SEMVER.test(value)) return false;
  return value.split(".").every((part) => Number(part) <= 10_000);
}

const LEGACY_CACHE_PATH = join(
  fileURLToPath(new URL("..", import.meta.url)),
  ".cli-version-cache.json"
);

export interface RefreshCliVersionOptions {
  cachePath?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

interface VersionCache {
  version: string;
  fetchedAt: number;
}

const memoByCachePath = new Map<string, VersionCache>();
const inFlightByCachePath = new Map<string, Promise<string>>();

function getDefaultCachePath(): string {
  return join(resolveAgentCacheDir(), "commandcode-go-cli-version.json");
}

function resolveCachePath(override?: string): string {
  return override ?? getDefaultCachePath();
}

function readCacheFile(filePath: string): VersionCache | undefined {
  try {
    const text = readTextCapped(filePath, MAX_CACHE_BYTES);
    if (text === undefined) return undefined;
    const raw = JSON.parse(text) as Partial<VersionCache>;
    if (
      typeof raw.version === "string" &&
      isPlausibleVersion(raw.version) &&
      typeof raw.fetchedAt === "number" &&
      Number.isFinite(raw.fetchedAt) &&
      raw.fetchedAt > 0 &&
      raw.fetchedAt <= Date.now() + FUTURE_SKEW_MS
    ) {
      return { version: raw.version, fetchedAt: raw.fetchedAt };
    }
  } catch {
    // corrupt cache: ignore
  }
  return undefined;
}

function readCache(cachePath?: string): VersionCache | undefined {
  const target = resolveCachePath(cachePath);
  const memoized = memoByCachePath.get(target);
  if (memoized) return memoized;

  const direct = readCacheFile(target);
  if (direct) {
    memoByCachePath.set(target, direct);
    return direct;
  }

  // Migrate smoothly from older plugin-local cache file when using default cache path.
  if (cachePath === undefined || target === getDefaultCachePath()) {
    const legacy = readCacheFile(LEGACY_CACHE_PATH);
    if (legacy) {
      memoByCachePath.set(target, legacy);
      return legacy;
    }
  }

  return undefined;
}

function compare(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

/** True when any valid cached CLI version exists in memory or on disk. */
export function hasCliVersionCache(cachePath?: string): boolean {
  return readCache(cachePath) !== undefined;
}

/** True when a valid cached CLI version exists and is within the 6h TTL window. */
export function hasFreshCliVersionCache(cachePath?: string): boolean {
  const cached = readCache(cachePath);
  return cached !== undefined && Date.now() - cached.fetchedAt < TTL_MS;
}

/** Sync: newest known version (cache or bundled fallback), never older than the fallback. */
export function getCliVersion(cachePath?: string): string {
  const cached = readCache(cachePath)?.version;
  return cached && compare(cached, FALLBACK_CLI_VERSION) > 0 ? cached : FALLBACK_CLI_VERSION;
}

async function fetchAndStoreCliVersion(
  target: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<string> {
  try {
    const res = await fetchImpl(NPM_LATEST_URL, {
      headers: { accept: "application/json" },
      signal: signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return getCliVersion(target);
    const body = (await readJsonCapped(res, MAX_NPM_BODY_BYTES)) as { version?: unknown };
    if (typeof body.version === "string" && isPlausibleVersion(body.version)) {
      const entry: VersionCache = { version: body.version, fetchedAt: Date.now() };
      memoByCachePath.set(target, entry);
      try {
        writeFileAtomicNoFollow(target, JSON.stringify(entry));
      } catch {
        // read-only dir or symlinked target: memory cache only
      }
    }
  } catch {
    // offline: keep current
  }
  return getCliVersion(target);
}

/**
 * Fetches the latest published CLI version from npm (6h TTL unless forced).
 * Concurrent calls for the same cache path coalesce into one request.
 */
export async function refreshCliVersion(
  force = false,
  options: RefreshCliVersionOptions = {}
): Promise<string> {
  const target = resolveCachePath(options.cachePath);
  if (!force && hasFreshCliVersionCache(target)) return getCliVersion(target);

  const existing = inFlightByCachePath.get(target);
  if (existing) return existing;

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  const task = fetchAndStoreCliVersion(target, fetchImpl, timeoutMs, options.signal).finally(() => {
    if (inFlightByCachePath.get(target) === task) {
      inFlightByCachePath.delete(target);
    }
  });
  inFlightByCachePath.set(target, task);
  return task;
}
