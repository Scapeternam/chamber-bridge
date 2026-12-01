import { homedir } from "node:os";
import { join } from "node:path";

export interface BridgeConfig {
  dbPath: string;
  defaultTtlMs: number;
  maxAutoWakes: number;
  pollIntervalMs: number;
}

export const DEFAULT_DB_PATH = join(
  homedir(),
  "Library",
  "Application Support",
  "chamber-bridge",
  "bridge.db",
);

export const DEFAULT_TTL_MS = 30 * 60 * 1000; // 30 minutes
export const DEFAULT_MAX_AUTO_WAKES = 5;
export const DEFAULT_POLL_INTERVAL_MS = 3_000;

function parsePositiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer (received: ${raw})`);
  }
  return parsed;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  const ttlMinutes = parsePositiveInt(env.CHAMBER_BRIDGE_TTL_MINUTES, DEFAULT_TTL_MS / 60_000, "CHAMBER_BRIDGE_TTL_MINUTES");
  return {
    dbPath: env.CHAMBER_BRIDGE_DB?.trim() || DEFAULT_DB_PATH,
    defaultTtlMs: ttlMinutes * 60_000,
    maxAutoWakes: parsePositiveInt(env.CHAMBER_BRIDGE_MAX_AUTO_WAKES, DEFAULT_MAX_AUTO_WAKES, "CHAMBER_BRIDGE_MAX_AUTO_WAKES"),
    pollIntervalMs: parsePositiveInt(env.CHAMBER_BRIDGE_POLL_INTERVAL_MS, DEFAULT_POLL_INTERVAL_MS, "CHAMBER_BRIDGE_POLL_INTERVAL_MS"),
  };
}
