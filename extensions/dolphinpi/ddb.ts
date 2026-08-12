/**
 * DolphinDB JavaScript API wrapper — connection pool + session lifecycle tracking.
 *
 * Uses the official dolphindb npm package (WebSocket protocol).
 * Maintains a single persistent connection (recreated on config change).
 *
 * DolphinDB sessions are stateful: local variables survive across script
 * executions until the session closes. The SDK forbids reconnecting a stale
 * DDB object, so any recreation starts a fresh, empty server session and all
 * previous local variables are lost. This module detects that and reports it
 * via ExecuteOutcome.stateLost so the agent can warn the user / rebuild state.
 */

import { DDB } from "dolphindb";
import type { DolphinPiConfig } from "./config";

// ─── Session lifecycle state ───────────────────────────────────────────────

let _ddb: DDB | null = null;
let _lastConfigKey: string = "";
/** Connection was recreated at least once during this process. */
let _recreated: boolean = false;
/** Next execute runs on a fresh session; prior local variables are gone. */
let _pendingStateLoss: boolean = false;
let _executeCount: number = 0;

function configKey(cfg: DolphinPiConfig): string {
  return `${cfg.host}:${cfg.port}:${cfg.username}:${cfg.password}`;
}

async function createConnection(cfg: DolphinPiConfig): Promise<DDB> {
  const url = `ws://${cfg.host}:${cfg.port}`;
  const ddb = new DDB(url, {
    autologin: true,
    username: cfg.username ?? "admin",
    password: cfg.password ?? "123456",
  });
  await ddb.connect();
  return ddb;
}

// ─── Connection pool ──────────────────────────────────────────────────────

/**
 * Get (or create) a connected DDB instance.
 * Reconnects if config has changed or the previous connection is stale.
 */
export async function getConnection(cfg: DolphinPiConfig): Promise<DDB> {
  const key = configKey(cfg);

  if (_ddb && _lastConfigKey === key) {
    if (_ddb.connected) {
      // connect() is idempotent on a live connection (re-checks health)
      try {
        await _ddb.connect();
        return _ddb;
      } catch {
        // Health check failed — fall through and recreate
      }
    }
    // Stale/disconnected object: the SDK forbids reconnecting it, so drop it.
    _ddb = null;
  }

  const hadState = _executeCount > 0;
  if (_lastConfigKey !== "") _recreated = true;
  _ddb = await createConnection(cfg);
  _pendingStateLoss = hadState;
  _lastConfigKey = key;

  return _ddb;
}

// ─── Execution ────────────────────────────────────────────────────────────

export interface ExecuteOutcome {
  result: unknown;
  /** True when this execution ran on a fresh session whose predecessor held local variables. */
  stateLost: boolean;
  /** DolphinDB server-side session id (`sid`) of the current connection. */
  sessionId: string | null;
}

/**
 * Execute a DolphinDB script and return the result plus session lifecycle info.
 */
export async function executeScript(
  cfg: DolphinPiConfig,
  script: string,
): Promise<ExecuteOutcome> {
  const ddb = await getConnection(cfg);
  const stateLost = _pendingStateLoss;
  _pendingStateLoss = false;
  const result = await ddb.execute(script);
  _executeCount += 1;
  return { result, stateLost, sessionId: ddb.sid ?? null };
}

export interface SessionInfo {
  sessionId: string | null;
  connected: boolean;
  /** Whether the connection was recreated during this process. */
  recreated: boolean;
  /** Number of scripts executed on the current connection. */
  executeCount: number;
}

export function getSessionInfo(): SessionInfo {
  return {
    sessionId: _ddb?.sid ?? null,
    connected: _ddb?.connected ?? false,
    recreated: _recreated,
    executeCount: _executeCount,
  };
}

/**
 * Close the current connection (e.g., on shutdown / reconfig).
 * Calls disconnect() to release the WebSocket so the process can exit.
 */
export function closeConnection(): void {
  if (_ddb) {
    try {
      _ddb.disconnect();
    } catch {
      // already disconnected
    }
  }
  _ddb = null;
  _lastConfigKey = "";
  _recreated = false;
  _pendingStateLoss = false;
  _executeCount = 0;
}
