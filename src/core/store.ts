import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BridgeError } from "./errors.ts";
import { pathsOverlap } from "./paths.ts";
import {
  WAKE_MESSAGE_KINDS,
  type AgentClient,
  type AgentRecord,
  type AgentStatus,
  type BridgeMessage,
  type LockConflict,
  type MessageKind,
  type ScopeLock,
  type TaskNote,
  type TaskPriority,
  type TaskRecord,
  type TaskStatus,
} from "./types.ts";

const SCHEMA_SQL = `
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS agents (
    agent_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    client TEXT NOT NULL,
    name TEXT NOT NULL,
    session_id TEXT,
    worktree_path TEXT NOT NULL,
    branch TEXT,
    summary TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    pid INTEGER,
    registered_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    ttl_ms INTEGER NOT NULL,
    auto_wakes_since_human INTEGER NOT NULL DEFAULT 0,
    last_human_turn_at INTEGER
  );

  CREATE INDEX IF NOT EXISTS idx_agents_project_status ON agents(project_id, status);
  CREATE INDEX IF NOT EXISTS idx_agents_session ON agents(client, session_id);

  CREATE TABLE IF NOT EXISTS locks (
    lock_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    agent_id TEXT NOT NULL REFERENCES agents(agent_id) ON DELETE CASCADE,
    scope_path TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    UNIQUE(project_id, agent_id, scope_path)
  );

  CREATE INDEX IF NOT EXISTS idx_locks_project ON locks(project_id, expires_at);

  CREATE TABLE IF NOT EXISTS messages (
    message_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    from_agent_id TEXT NOT NULL,
    to_agent_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    body TEXT NOT NULL,
    task_id TEXT,
    refs_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_messages_project_created ON messages(project_id, created_at);

  CREATE TABLE IF NOT EXISTS message_receipts (
    message_id TEXT NOT NULL REFERENCES messages(message_id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL,
    delivered_at INTEGER,
    acked_at INTEGER,
    PRIMARY KEY (message_id, agent_id)
  );

  CREATE TABLE IF NOT EXISTS tasks (
    task_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    priority TEXT NOT NULL DEFAULT 'normal',
    created_by TEXT NOT NULL,
    assignee_agent_id TEXT,
    scope_hints_json TEXT NOT NULL DEFAULT '[]',
    depends_on_json TEXT NOT NULL DEFAULT '[]',
    result_refs_json TEXT NOT NULL DEFAULT '[]',
    notes_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_tasks_project_status ON tasks(project_id, status);
`;

interface AgentRow {
  agent_id: string;
  project_id: string;
  client: string;
  name: string;
  session_id: string | null;
  worktree_path: string;
  branch: string | null;
  summary: string;
  status: string;
  pid: number | null;
  registered_at: number;
  last_seen_at: number;
  ttl_ms: number;
  auto_wakes_since_human: number;
  last_human_turn_at: number | null;
}

interface LockJoinedRow {
  lock_id: string;
  project_id: string;
  agent_id: string;
  agent_name: string;
  agent_client: string;
  worktree_path: string;
  branch: string | null;
  scope_path: string;
  reason: string;
  created_at: number;
  expires_at: number;
}

interface MessageJoinedRow {
  message_id: string;
  project_id: string;
  from_agent_id: string;
  from_agent_name: string | null;
  from_client: string | null;
  to_agent_id: string;
  kind: string;
  body: string;
  task_id: string | null;
  refs_json: string;
  created_at: number;
  delivered_at: number | null;
  acked_at: number | null;
}

interface TaskJoinedRow {
  task_id: string;
  project_id: string;
  title: string;
  description: string;
  status: string;
  priority: string;
  created_by: string;
  assignee_agent_id: string | null;
  assignee_name: string | null;
  scope_hints_json: string;
  depends_on_json: string;
  result_refs_json: string;
  notes_json: string;
  created_at: number;
  updated_at: number;
}

function mapAgent(row: AgentRow): AgentRecord {
  return {
    agentId: row.agent_id,
    projectId: row.project_id,
    client: row.client as AgentClient,
    name: row.name,
    sessionId: row.session_id,
    worktreePath: row.worktree_path,
    branch: row.branch,
    summary: row.summary,
    status: row.status as AgentStatus,
    pid: row.pid,
    registeredAt: row.registered_at,
    lastSeenAt: row.last_seen_at,
    ttlMs: row.ttl_ms,
    autoWakesSinceHuman: row.auto_wakes_since_human,
    lastHumanTurnAt: row.last_human_turn_at,
  };
}

function mapLock(row: LockJoinedRow): ScopeLock {
  return {
    lockId: row.lock_id,
    projectId: row.project_id,
    agentId: row.agent_id,
    agentName: row.agent_name,
    agentClient: row.agent_client as AgentClient,
    worktreePath: row.worktree_path,
    branch: row.branch,
    scopePath: row.scope_path,
    reason: row.reason,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

function safeJsonParse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapMessage(row: MessageJoinedRow): BridgeMessage {
  return {
    messageId: row.message_id,
    projectId: row.project_id,
    fromAgentId: row.from_agent_id,
    fromAgentName: row.from_agent_name ?? row.from_agent_id,
    fromClient: (row.from_client ?? "other") as AgentClient,
    toAgentId: row.to_agent_id,
    kind: row.kind as MessageKind,
    body: row.body,
    taskId: row.task_id,
    refs: safeJsonParse<string[]>(row.refs_json, []),
    createdAt: row.created_at,
    deliveredAt: row.delivered_at,
    ackedAt: row.acked_at,
  };
}

function mapTask(row: TaskJoinedRow): TaskRecord {
  return {
    taskId: row.task_id,
    projectId: row.project_id,
    title: row.title,
    description: row.description,
    status: row.status as TaskStatus,
    priority: row.priority as TaskPriority,
    createdBy: row.created_by,
    assigneeAgentId: row.assignee_agent_id,
    assigneeName: row.assignee_name,
    scopeHints: safeJsonParse<string[]>(row.scope_hints_json, []),
    dependsOn: safeJsonParse<string[]>(row.depends_on_json, []),
    resultRefs: safeJsonParse<string[]>(row.result_refs_json, []),
    notes: safeJsonParse<TaskNote[]>(row.notes_json, []),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface UpsertAgentInput {
  agentId: string;
  projectId: string;
  client: AgentClient;
  name: string;
  sessionId: string | null;
  worktreePath: string;
  branch: string | null;
  summary: string;
  pid: number | null;
  ttlMs: number;
  now: number;
}

export interface PendingDeliveryBatch {
  agent: AgentRecord;
  messages: BridgeMessage[];
}

export class SqliteBridgeStore {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    // Set busy_timeout FIRST so concurrent cold-start processes wait cleanly instead of failing on WAL/DDL setup.
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.runWithBusyRetry(() => {
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec(SCHEMA_SQL);
    });
  }

  private runWithBusyRetry<T>(fn: () => T, maxAttempts = 8): T {
    for (let attempt = 1; ; attempt++) {
      try {
        return fn();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const isBusy = /database is locked|SQLITE_BUSY/i.test(message);
        if (!isBusy || attempt >= maxAttempts) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * attempt);
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private withImmediateTx<T>(fn: () => T): T {
    return this.runWithBusyRetry(() => {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const result = fn();
        this.db.exec("COMMIT");
        return result;
      } catch (error) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // Ignore rollback errors if transaction already aborted
        }
        throw error;
      }
    });
  }

  /**
   * Marks inactive agents stale and deletes expired/stale/offline locks.
   * Must be called inside a write transaction or standalone before reads.
   */
  private pruneExpiredLocked(projectId: string | null, now: number): void {
    if (projectId) {
      this.db
        .prepare(
          `UPDATE agents SET status = 'stale'
           WHERE project_id = ? AND status = 'active' AND (last_seen_at + ttl_ms) <= ?`,
        )
        .run(projectId, now);
      this.db
        .prepare(
          `DELETE FROM locks
           WHERE project_id = ? AND (
             expires_at <= ? OR
             agent_id IN (SELECT agent_id FROM agents WHERE project_id = ? AND status != 'active')
           )`,
        )
        .run(projectId, now, projectId);
    } else {
      this.db
        .prepare(
          `UPDATE agents SET status = 'stale'
           WHERE status = 'active' AND (last_seen_at + ttl_ms) <= ?`,
        )
        .run(now);
      this.db
        .prepare(
          `DELETE FROM locks
           WHERE expires_at <= ? OR
                 agent_id IN (SELECT agent_id FROM agents WHERE status != 'active')`,
        )
        .run(now);
    }
  }

  pruneExpired(projectId: string | null, now: number): void {
    this.withImmediateTx(() => this.pruneExpiredLocked(projectId, now));
  }

  upsertAgent(input: UpsertAgentInput): AgentRecord {
    return this.withImmediateTx(() => {
      this.pruneExpiredLocked(input.projectId, input.now);
      const existing = this.db
        .prepare(`SELECT * FROM agents WHERE agent_id = ?`)
        .get(input.agentId) as AgentRow | undefined;

      if (existing) {
        this.db
          .prepare(
            `UPDATE agents
             SET project_id = ?, client = ?, name = ?, session_id = COALESCE(?, session_id),
                 worktree_path = ?, branch = ?, summary = CASE WHEN ? != '' THEN ? ELSE summary END,
                 status = 'active', pid = COALESCE(?, pid), last_seen_at = ?, ttl_ms = ?
             WHERE agent_id = ?`,
          )
          .run(
            input.projectId,
            input.client,
            input.name,
            input.sessionId,
            input.worktreePath,
            input.branch,
            input.summary,
            input.summary,
            input.pid,
            input.now,
            input.ttlMs,
            input.agentId,
          );
        this.extendAgentLocksLocked(input.agentId, input.now, input.ttlMs);
      } else {
        this.db
          .prepare(
            `INSERT INTO agents (
               agent_id, project_id, client, name, session_id, worktree_path, branch,
               summary, status, pid, registered_at, last_seen_at, ttl_ms,
               auto_wakes_since_human, last_human_turn_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, 0, ?)`,
          )
          .run(
            input.agentId,
            input.projectId,
            input.client,
            input.name,
            input.sessionId,
            input.worktreePath,
            input.branch,
            input.summary,
            input.pid,
            input.now,
            input.now,
            input.ttlMs,
            input.now,
          );
      }

      const row = this.db.prepare(`SELECT * FROM agents WHERE agent_id = ?`).get(input.agentId) as unknown as AgentRow;
      return mapAgent(row);
    });
  }

  private extendAgentLocksLocked(agentId: string, now: number, ttlMs: number): void {
    const newExpiry = now + ttlMs;
    this.db
      .prepare(`UPDATE locks SET expires_at = MAX(expires_at, ?) WHERE agent_id = ?`)
      .run(newExpiry, agentId);
  }

  private touchAgentLocked(agentId: string, now: number): AgentRecord {
    const row = this.db.prepare(`SELECT * FROM agents WHERE agent_id = ?`).get(agentId) as AgentRow | undefined;
    if (!row) {
      throw new BridgeError("agent_not_found", `Unknown agent_id: ${agentId}. Call register_agent first.`);
    }
    this.db
      .prepare(
        `UPDATE agents
         SET last_seen_at = ?, status = CASE WHEN status = 'stale' THEN 'active' ELSE status END
         WHERE agent_id = ?`,
      )
      .run(now, agentId);
    this.extendAgentLocksLocked(agentId, now, row.ttl_ms);
    const updated = this.db.prepare(`SELECT * FROM agents WHERE agent_id = ?`).get(agentId) as unknown as AgentRow;
    return mapAgent(updated);
  }

  getAgent(agentId: string, now: number): AgentRecord | null {
    const existing = this.db.prepare(`SELECT * FROM agents WHERE agent_id = ?`).get(agentId) as AgentRow | undefined;
    if (!existing) return null;
    this.pruneExpired(existing.project_id, now);
    const refreshed = this.db.prepare(`SELECT * FROM agents WHERE agent_id = ?`).get(agentId) as AgentRow | undefined;
    return refreshed ? mapAgent(refreshed) : null;
  }

  findAgentBySession(client: AgentClient, sessionId: string, now: number, projectId?: string): AgentRecord | null {
    const row = projectId
      ? (this.db
          .prepare(
            `SELECT * FROM agents WHERE client = ? AND session_id = ? AND project_id = ? ORDER BY last_seen_at DESC LIMIT 1`,
          )
          .get(client, sessionId, projectId) as AgentRow | undefined)
      : (this.db
          .prepare(`SELECT * FROM agents WHERE client = ? AND session_id = ? ORDER BY last_seen_at DESC LIMIT 1`)
          .get(client, sessionId) as AgentRow | undefined);
    if (!row) return null;
    this.pruneExpired(row.project_id, now);
    const refreshed = this.db.prepare(`SELECT * FROM agents WHERE agent_id = ?`).get(row.agent_id) as AgentRow | undefined;
    return refreshed ? mapAgent(refreshed) : null;
  }

  listAgents(projectId: string, now: number, includeOffline = false): AgentRecord[] {
    this.pruneExpired(projectId, now);
    const sql = includeOffline
      ? `SELECT * FROM agents WHERE project_id = ? ORDER BY last_seen_at DESC`
      : `SELECT * FROM agents WHERE project_id = ? AND status != 'offline' ORDER BY last_seen_at DESC`;
    const rows = this.db.prepare(sql).all(projectId) as unknown as AgentRow[];
    return rows.map(mapAgent);
  }

  unregisterAgent(agentId: string, now: number): { agent: AgentRecord; releasedLockCount: number } {
    return this.withImmediateTx(() => {
      const existing = this.db.prepare(`SELECT * FROM agents WHERE agent_id = ?`).get(agentId) as AgentRow | undefined;
      if (!existing) {
        throw new BridgeError("agent_not_found", `Unknown agent_id: ${agentId}`);
      }
      const deleted = this.db.prepare(`DELETE FROM locks WHERE agent_id = ?`).run(agentId);
      this.db
        .prepare(`UPDATE agents SET status = 'offline', last_seen_at = ? WHERE agent_id = ?`)
        .run(now, agentId);
      const updated = this.db.prepare(`SELECT * FROM agents WHERE agent_id = ?`).get(agentId) as unknown as AgentRow;
      return {
        agent: mapAgent(updated),
        releasedLockCount: Number(deleted.changes),
      };
    });
  }

  recordHumanTurn(agentId: string, now: number): AgentRecord | null {
    return this.withImmediateTx(() => {
      const existing = this.db.prepare(`SELECT * FROM agents WHERE agent_id = ?`).get(agentId) as AgentRow | undefined;
      if (!existing) return null;
      this.db
        .prepare(
          `UPDATE agents
           SET auto_wakes_since_human = 0, last_human_turn_at = ?, last_seen_at = ?,
               status = CASE WHEN status = 'stale' THEN 'active' ELSE status END
           WHERE agent_id = ?`,
        )
        .run(now, now, agentId);
      this.extendAgentLocksLocked(agentId, now, existing.ttl_ms);
      const updated = this.db.prepare(`SELECT * FROM agents WHERE agent_id = ?`).get(agentId) as unknown as AgentRow;
      return mapAgent(updated);
    });
  }

  private listActiveLocksLocked(projectId: string): ScopeLock[] {
    const rows = this.db
      .prepare(
        `SELECT l.lock_id, l.project_id, l.agent_id, a.name AS agent_name, a.client AS agent_client,
                a.worktree_path, a.branch, l.scope_path, l.reason, l.created_at, l.expires_at
         FROM locks l
         JOIN agents a ON a.agent_id = l.agent_id
         WHERE l.project_id = ? AND a.status = 'active'
         ORDER BY l.scope_path ASC`,
      )
      .all(projectId) as unknown as LockJoinedRow[];
    return rows.map(mapLock);
  }

  listLocks(projectId: string, now: number): ScopeLock[] {
    this.pruneExpired(projectId, now);
    return this.listActiveLocksLocked(projectId);
  }

  private claimScopesLocked(
    agent: AgentRecord,
    normalizedPaths: string[],
    reason: string,
    now: number,
    ttlMsOverride?: number,
  ): ScopeLock[] {
    const activeLocks = this.listActiveLocksLocked(agent.projectId);
    const otherLocks = activeLocks.filter((l) => l.agentId !== agent.agentId);
    const conflicts: LockConflict[] = [];

    for (const requestedPath of normalizedPaths) {
      for (const existingLock of otherLocks) {
        if (pathsOverlap(requestedPath, existingLock.scopePath)) {
          conflicts.push({ requestedPath, existingLock });
        }
      }
    }

    if (conflicts.length > 0) {
      const summary = conflicts
        .map(
          (c) =>
            `"${c.requestedPath}" overlaps "${c.existingLock.scopePath}" held by ${c.existingLock.agentName} (${c.existingLock.agentClient}, branch=${c.existingLock.branch ?? "detached"}, reason="${c.existingLock.reason}")`,
        )
        .join("; ");
      throw new BridgeError("lock_conflict", `Cannot claim scope: ${summary}`, { conflicts });
    }

    const ttlMs = ttlMsOverride ?? agent.ttlMs;
    const expiresAt = now + ttlMs;

    for (const scopePath of normalizedPaths) {
      const existingOwn = this.db
        .prepare(`SELECT lock_id FROM locks WHERE project_id = ? AND agent_id = ? AND scope_path = ?`)
        .get(agent.projectId, agent.agentId, scopePath) as { lock_id: string } | undefined;

      if (existingOwn) {
        this.db
          .prepare(`UPDATE locks SET reason = ?, expires_at = ? WHERE lock_id = ?`)
          .run(reason, expiresAt, existingOwn.lock_id);
      } else {
        this.db
          .prepare(
            `INSERT INTO locks (lock_id, project_id, agent_id, scope_path, reason, created_at, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(`lock_${randomUUID().slice(0, 12)}`, agent.projectId, agent.agentId, scopePath, reason, now, expiresAt);
      }
    }

    return this.listActiveLocksLocked(agent.projectId).filter((l) => l.agentId === agent.agentId);
  }

  claimScopes(
    agentId: string,
    normalizedPaths: string[],
    reason: string,
    now: number,
    ttlMsOverride?: number,
  ): ScopeLock[] {
    return this.withImmediateTx(() => {
      const preAgent = this.db.prepare(`SELECT * FROM agents WHERE agent_id = ?`).get(agentId) as AgentRow | undefined;
      if (!preAgent) {
        throw new BridgeError("agent_not_found", `Unknown agent_id: ${agentId}. Call register_agent first.`);
      }
      this.pruneExpiredLocked(preAgent.project_id, now);
      const agent = this.touchAgentLocked(agentId, now);
      return this.claimScopesLocked(agent, normalizedPaths, reason, now, ttlMsOverride);
    });
  }

  releaseScopes(
    agentId: string,
    normalizedPaths: string[] | null,
    force: boolean,
    now: number,
  ): { releasedCount: number; remainingMyLocks: ScopeLock[] } {
    return this.withImmediateTx(() => {
      const preAgent = this.db.prepare(`SELECT * FROM agents WHERE agent_id = ?`).get(agentId) as AgentRow | undefined;
      if (!preAgent) {
        throw new BridgeError("agent_not_found", `Unknown agent_id: ${agentId}`);
      }
      this.pruneExpiredLocked(preAgent.project_id, now);
      const agent = this.touchAgentLocked(agentId, now);

      let releasedCount = 0;
      if (normalizedPaths === null || normalizedPaths.length === 0) {
        if (force) {
          const res = this.db.prepare(`DELETE FROM locks WHERE project_id = ?`).run(agent.projectId);
          releasedCount = Number(res.changes);
        } else {
          const res = this.db
            .prepare(`DELETE FROM locks WHERE project_id = ? AND agent_id = ?`)
            .run(agent.projectId, agent.agentId);
          releasedCount = Number(res.changes);
        }
      } else {
        for (const scopePath of normalizedPaths) {
          const res = force
            ? this.db
                .prepare(`DELETE FROM locks WHERE project_id = ? AND scope_path = ?`)
                .run(agent.projectId, scopePath)
            : this.db
                .prepare(`DELETE FROM locks WHERE project_id = ? AND agent_id = ? AND scope_path = ?`)
                .run(agent.projectId, agent.agentId, scopePath);
          releasedCount += Number(res.changes);
        }
      }

      const remainingMyLocks = this.listActiveLocksLocked(agent.projectId).filter((l) => l.agentId === agent.agentId);
      return { releasedCount, remainingMyLocks };
    });
  }

  checkEditPaths(
    projectId: string,
    callerAgentId: string | null,
    normalizedPaths: string[],
    now: number,
  ): { allowed: boolean; conflicts: LockConflict[]; activePeerCount: number } {
    return this.withImmediateTx(() => {
      this.pruneExpiredLocked(projectId, now);
      if (callerAgentId) {
        const existing = this.db
          .prepare(`SELECT agent_id FROM agents WHERE agent_id = ?`)
          .get(callerAgentId) as { agent_id: string } | undefined;
        if (existing) {
          this.touchAgentLocked(callerAgentId, now);
        }
      }
      const activeAgents = (
        this.db
          .prepare(`SELECT agent_id FROM agents WHERE project_id = ? AND status = 'active'`)
          .all(projectId) as unknown as { agent_id: string }[]
      ).map((r) => r.agent_id);
      const activePeerCount = callerAgentId
        ? activeAgents.filter((id) => id !== callerAgentId).length
        : activeAgents.length;

      const activeLocks = this.listActiveLocksLocked(projectId);
      const otherLocks = callerAgentId ? activeLocks.filter((l) => l.agentId !== callerAgentId) : activeLocks;
      const conflicts: LockConflict[] = [];

      for (const requestedPath of normalizedPaths) {
        for (const existingLock of otherLocks) {
          if (pathsOverlap(requestedPath, existingLock.scopePath)) {
            conflicts.push({ requestedPath, existingLock });
          }
        }
      }

      return {
        allowed: conflicts.length === 0,
        conflicts,
        activePeerCount,
      };
    });
  }

  postMessage(input: {
    fromAgentId: string;
    to: string;
    kind: MessageKind;
    body: string;
    taskId: string | null;
    refs: string[];
    now: number;
  }): BridgeMessage {
    return this.withImmediateTx(() => {
      const sender = this.touchAgentLocked(input.fromAgentId, input.now);
      this.pruneExpiredLocked(sender.projectId, input.now);

      let toAgentId = "*";
      const target = input.to.trim();
      if (target !== "" && target !== "*" && target.toLowerCase() !== "all") {
        const direct = this.db
          .prepare(
            `SELECT agent_id FROM agents
             WHERE project_id = ? AND (agent_id = ? OR name = ?)
             ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'stale' THEN 1 ELSE 2 END, last_seen_at DESC
             LIMIT 1`,
          )
          .get(sender.projectId, target, target) as { agent_id: string } | undefined;
        if (!direct) {
          throw new BridgeError(
            "agent_not_found",
            `Recipient "${target}" not found in project. Use list_agents or send to "all".`,
          );
        }
        toAgentId = direct.agent_id;
      }

      const messageId = `msg_${randomUUID().slice(0, 12)}`;
      this.db
        .prepare(
          `INSERT INTO messages (message_id, project_id, from_agent_id, to_agent_id, kind, body, task_id, refs_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          messageId,
          sender.projectId,
          sender.agentId,
          toAgentId,
          input.kind,
          input.body,
          input.taskId,
          JSON.stringify(input.refs),
          input.now,
        );

      return {
        messageId,
        projectId: sender.projectId,
        fromAgentId: sender.agentId,
        fromAgentName: sender.name,
        fromClient: sender.client,
        toAgentId,
        kind: input.kind,
        body: input.body,
        taskId: input.taskId,
        refs: input.refs,
        createdAt: input.now,
        deliveredAt: null,
        ackedAt: null,
      };
    });
  }

  readInbox(input: {
    agentId: string;
    unreadOnly: boolean;
    limit: number;
    markDelivered: boolean;
    now: number;
  }): BridgeMessage[] {
    return this.withImmediateTx(() => {
      const agent = this.touchAgentLocked(input.agentId, input.now);
      const unreadClause = input.unreadOnly ? "AND r.acked_at IS NULL" : "";
      const rows = this.db
        .prepare(
          `SELECT m.message_id, m.project_id, m.from_agent_id,
                  fa.name AS from_agent_name, fa.client AS from_client,
                  m.to_agent_id, m.kind, m.body, m.task_id, m.refs_json, m.created_at,
                  r.delivered_at, r.acked_at
           FROM messages m
           LEFT JOIN agents fa ON fa.agent_id = m.from_agent_id
           LEFT JOIN message_receipts r ON r.message_id = m.message_id AND r.agent_id = ?
           WHERE m.project_id = ?
             AND (m.to_agent_id = ? OR m.to_agent_id = '*')
             AND m.from_agent_id != ?
             ${unreadClause}
           ORDER BY m.created_at ASC
           LIMIT ?`,
        )
        .all(agent.agentId, agent.projectId, agent.agentId, agent.agentId, input.limit) as unknown as MessageJoinedRow[];

      const messages = rows.map(mapMessage);
      if (input.markDelivered && messages.length > 0) {
        const stmt = this.db.prepare(
          `INSERT INTO message_receipts (message_id, agent_id, delivered_at, acked_at)
           VALUES (?, ?, ?, NULL)
           ON CONFLICT(message_id, agent_id) DO UPDATE SET delivered_at = COALESCE(delivered_at, excluded.delivered_at)`,
        );
        for (const msg of messages) {
          stmt.run(msg.messageId, agent.agentId, input.now);
          msg.deliveredAt ??= input.now;
        }
      }
      return messages;
    });
  }

  ackMessages(agentId: string, messageIds: string[], now: number): number {
    return this.withImmediateTx(() => {
      this.touchAgentLocked(agentId, now);
      const stmt = this.db.prepare(
        `INSERT INTO message_receipts (message_id, agent_id, delivered_at, acked_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(message_id, agent_id) DO UPDATE SET
           delivered_at = COALESCE(delivered_at, excluded.delivered_at),
           acked_at = COALESCE(acked_at, excluded.acked_at)`,
      );
      let count = 0;
      for (const messageId of messageIds) {
        const exists = this.db
          .prepare(`SELECT message_id FROM messages WHERE message_id = ?`)
          .get(messageId) as { message_id: string } | undefined;
        if (exists) {
          stmt.run(messageId, agentId, now, now);
          count += 1;
        }
      }
      return count;
    });
  }

  /**
   * Claims undelivered unread messages for an active `agy` session during PreInvocation.
   * Does not increment the wake circuit breaker because PreInvocation only runs during an active turn.
   */
  claimUndeliveredForAgent(agentId: string, now: number, limit = 10): BridgeMessage[] {
    return this.withImmediateTx(() => {
      const existing = this.db.prepare(`SELECT * FROM agents WHERE agent_id = ?`).get(agentId) as AgentRow | undefined;
      if (!existing) return [];
      const agent = this.touchAgentLocked(agentId, now);
      const rows = this.db
        .prepare(
          `SELECT m.message_id, m.project_id, m.from_agent_id,
                  fa.name AS from_agent_name, fa.client AS from_client,
                  m.to_agent_id, m.kind, m.body, m.task_id, m.refs_json, m.created_at,
                  r.delivered_at, r.acked_at
           FROM messages m
           LEFT JOIN agents fa ON fa.agent_id = m.from_agent_id
           LEFT JOIN message_receipts r ON r.message_id = m.message_id AND r.agent_id = ?
           WHERE m.project_id = ?
             AND (m.to_agent_id = ? OR m.to_agent_id = '*')
             AND m.from_agent_id != ?
             AND r.delivered_at IS NULL
             AND r.acked_at IS NULL
           ORDER BY m.created_at ASC
           LIMIT ?`,
        )
        .all(agent.agentId, agent.projectId, agent.agentId, agent.agentId, limit) as unknown as MessageJoinedRow[];

      const messages = rows.map(mapMessage);
      if (messages.length > 0) {
        const stmt = this.db.prepare(
          `INSERT INTO message_receipts (message_id, agent_id, delivered_at, acked_at)
           VALUES (?, ?, ?, NULL)
           ON CONFLICT(message_id, agent_id) DO UPDATE SET delivered_at = COALESCE(delivered_at, excluded.delivered_at)`,
        );
        for (const msg of messages) {
          stmt.run(msg.messageId, agent.agentId, now);
          msg.deliveredAt = now;
        }
      }
      return messages;
    });
  }

  /**
   * Atomically claims wake-eligible undelivered messages for active OpenChamber sessions,
   * enforcing both message-kind filtering (handover/review_request/question/blocker only)
   * and the per-session auto-wake circuit breaker.
   */
  claimOpenChamberWakeBatches(
    maxAutoWakes: number,
    now: number,
  ): { batches: PendingDeliveryBatch[]; circuitBreakerBlockedAgents: string[] } {
    return this.withImmediateTx(() => {
      this.pruneExpiredLocked(null, now);
      const activeAgents = (
        this.db
          .prepare(
            `SELECT * FROM agents
             WHERE client = 'openchamber' AND status = 'active' AND session_id IS NOT NULL`,
          )
          .all() as unknown as AgentRow[]
      ).map(mapAgent);

      const batches: PendingDeliveryBatch[] = [];
      const circuitBreakerBlockedAgents: string[] = [];

      for (const agent of activeAgents) {
        const rows = this.db
          .prepare(
            `SELECT m.message_id, m.project_id, m.from_agent_id,
                    fa.name AS from_agent_name, fa.client AS from_client,
                    m.to_agent_id, m.kind, m.body, m.task_id, m.refs_json, m.created_at,
                    r.delivered_at, r.acked_at
             FROM messages m
             LEFT JOIN agents fa ON fa.agent_id = m.from_agent_id
             LEFT JOIN message_receipts r ON r.message_id = m.message_id AND r.agent_id = ?
             WHERE m.project_id = ?
               AND (m.to_agent_id = ? OR m.to_agent_id = '*')
               AND m.from_agent_id != ?
               AND r.delivered_at IS NULL
               AND r.acked_at IS NULL
             ORDER BY m.created_at ASC`,
          )
          .all(agent.agentId, agent.projectId, agent.agentId, agent.agentId) as unknown as MessageJoinedRow[];

        const wakeMessages = rows
          .map(mapMessage)
          .filter((msg) => WAKE_MESSAGE_KINDS.has(msg.kind));

        if (wakeMessages.length === 0) continue;

        if (agent.autoWakesSinceHuman >= maxAutoWakes) {
          circuitBreakerBlockedAgents.push(agent.agentId);
          continue;
        }

        const stmt = this.db.prepare(
          `INSERT INTO message_receipts (message_id, agent_id, delivered_at, acked_at)
           VALUES (?, ?, ?, NULL)
           ON CONFLICT(message_id, agent_id) DO UPDATE SET delivered_at = COALESCE(delivered_at, excluded.delivered_at)`,
        );
        for (const msg of wakeMessages) {
          stmt.run(msg.messageId, agent.agentId, now);
          msg.deliveredAt = now;
        }
        this.db
          .prepare(`UPDATE agents SET auto_wakes_since_human = auto_wakes_since_human + 1 WHERE agent_id = ?`)
          .run(agent.agentId);

        batches.push({
          agent: { ...agent, autoWakesSinceHuman: agent.autoWakesSinceHuman + 1 },
          messages: wakeMessages,
        });
      }

      return { batches, circuitBreakerBlockedAgents };
    });
  }

  /**
   * Rolls back delivered_at + wake counter if ctx.session.synthetic fails transiently.
   */
  revertWakeDelivery(agentId: string, messageIds: string[]): void {
    this.withImmediateTx(() => {
      for (const messageId of messageIds) {
        this.db
          .prepare(`UPDATE message_receipts SET delivered_at = NULL WHERE message_id = ? AND agent_id = ? AND acked_at IS NULL`)
          .run(messageId, agentId);
      }
      this.db
        .prepare(`UPDATE agents SET auto_wakes_since_human = MAX(0, auto_wakes_since_human - 1) WHERE agent_id = ?`)
        .run(agentId);
    });
  }

  createTask(input: {
    projectId: string;
    createdBy: string;
    title: string;
    description: string;
    priority: TaskPriority;
    scopeHints: string[];
    dependsOn: string[];
    now: number;
  }): TaskRecord {
    return this.withImmediateTx(() => {
      const creatorExists = this.db
        .prepare(`SELECT agent_id FROM agents WHERE agent_id = ?`)
        .get(input.createdBy) as { agent_id: string } | undefined;
      if (creatorExists) {
        this.touchAgentLocked(input.createdBy, input.now);
      }

      for (const depId of input.dependsOn) {
        const dep = this.db
          .prepare(`SELECT task_id FROM tasks WHERE task_id = ? AND project_id = ?`)
          .get(depId, input.projectId) as { task_id: string } | undefined;
        if (!dep) {
          throw new BridgeError("task_not_found", `Dependency task not found in project: ${depId}`);
        }
      }

      const taskId = `task_${randomUUID().slice(0, 10)}`;
      this.db
        .prepare(
          `INSERT INTO tasks (
             task_id, project_id, title, description, status, priority, created_by,
             assignee_agent_id, scope_hints_json, depends_on_json, result_refs_json, notes_json,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'open', ?, ?, NULL, ?, ?, '[]', '[]', ?, ?)`,
        )
        .run(
          taskId,
          input.projectId,
          input.title,
          input.description,
          input.priority,
          input.createdBy,
          JSON.stringify(input.scopeHints),
          JSON.stringify(input.dependsOn),
          input.now,
          input.now,
        );

      return this.getTaskLocked(taskId)!;
    });
  }

  private getTaskLocked(taskId: string): TaskRecord | null {
    const row = this.db
      .prepare(
        `SELECT t.*, a.name AS assignee_name
         FROM tasks t
         LEFT JOIN agents a ON a.agent_id = t.assignee_agent_id
         WHERE t.task_id = ?`,
      )
      .get(taskId) as TaskJoinedRow | undefined;
    return row ? mapTask(row) : null;
  }

  listTasks(input: {
    projectId: string;
    status?: TaskStatus;
    assigneeAgentId?: string;
    now: number;
  }): TaskRecord[] {
    this.pruneExpired(input.projectId, input.now);
    const clauses = ["t.project_id = ?"];
    const params: (string | number)[] = [input.projectId];
    if (input.status) {
      clauses.push("t.status = ?");
      params.push(input.status);
    }
    if (input.assigneeAgentId) {
      clauses.push("t.assignee_agent_id = ?");
      params.push(input.assigneeAgentId);
    }
    const rows = this.db
      .prepare(
        `SELECT t.*, a.name AS assignee_name
         FROM tasks t
         LEFT JOIN agents a ON a.agent_id = t.assignee_agent_id
         WHERE ${clauses.join(" AND ")}
         ORDER BY CASE t.priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, t.created_at ASC`,
      )
      .all(...params) as unknown as TaskJoinedRow[];
    return rows.map(mapTask);
  }

  claimTask(input: {
    agentId: string;
    taskId: string;
    claimScopes: boolean;
    now: number;
  }): { task: TaskRecord; claimedLocks: ScopeLock[] } {
    return this.withImmediateTx(() => {
      const agent = this.touchAgentLocked(input.agentId, input.now);
      this.pruneExpiredLocked(agent.projectId, input.now);

      const task = this.getTaskLocked(input.taskId);
      if (!task || task.projectId !== agent.projectId) {
        throw new BridgeError("task_not_found", `Task not found in project: ${input.taskId}`);
      }

      if (task.status === "done" || task.status === "cancelled") {
        throw new BridgeError("invalid_input", `Task ${task.taskId} is already ${task.status}.`);
      }

      if (task.assigneeAgentId && task.assigneeAgentId !== agent.agentId) {
        const currentAssignee = this.db
          .prepare(`SELECT status, name FROM agents WHERE agent_id = ?`)
          .get(task.assigneeAgentId) as { status: string; name: string } | undefined;
        if (currentAssignee && currentAssignee.status === "active") {
          throw new BridgeError(
            "task_already_claimed",
            `Task ${task.taskId} is already claimed by active agent ${currentAssignee.name} (${task.assigneeAgentId}).`,
          );
        }
      }

      // Check dependencies
      const unmetDeps: string[] = [];
      for (const depId of task.dependsOn) {
        const dep = this.db
          .prepare(`SELECT task_id, status FROM tasks WHERE task_id = ?`)
          .get(depId) as { task_id: string; status: string } | undefined;
        if (!dep || dep.status !== "done") {
          unmetDeps.push(`${depId} (${dep?.status ?? "missing"})`);
        }
      }
      if (unmetDeps.length > 0) {
        throw new BridgeError(
          "dependency_not_met",
          `Cannot claim task ${task.taskId}: dependencies not done: ${unmetDeps.join(", ")}`,
        );
      }

      let claimedLocks: ScopeLock[] = [];
      if (input.claimScopes && task.scopeHints.length > 0) {
        claimedLocks = this.claimScopesLocked(
          agent,
          task.scopeHints,
          `Task ${task.taskId}: ${task.title}`,
          input.now,
        );
      }

      this.db
        .prepare(
          `UPDATE tasks SET status = 'in_progress', assignee_agent_id = ?, updated_at = ? WHERE task_id = ?`,
        )
        .run(agent.agentId, input.now, task.taskId);

      return {
        task: this.getTaskLocked(task.taskId)!,
        claimedLocks,
      };
    });
  }

  updateTask(input: {
    agentId: string;
    taskId: string;
    status?: TaskStatus;
    note?: string;
    resultRefs?: string[];
    releaseLocks?: boolean;
    now: number;
  }): { task: TaskRecord; releasedLockCount: number } {
    return this.withImmediateTx(() => {
      const agent = this.touchAgentLocked(input.agentId, input.now);
      const task = this.getTaskLocked(input.taskId);
      if (!task || task.projectId !== agent.projectId) {
        throw new BridgeError("task_not_found", `Task not found in project: ${input.taskId}`);
      }

      const nextStatus = input.status ?? task.status;
      const nextNotes = [...task.notes];
      if (input.note && input.note.trim()) {
        nextNotes.push({
          agentId: agent.agentId,
          agentName: agent.name,
          note: input.note.trim(),
          createdAt: input.now,
        });
      }
      const nextRefs = input.resultRefs
        ? [...new Set([...task.resultRefs, ...input.resultRefs])]
        : task.resultRefs;

      const nextAssignee =
        nextStatus === "open" ? null : (task.assigneeAgentId ?? agent.agentId);

      this.db
        .prepare(
          `UPDATE tasks
           SET status = ?, assignee_agent_id = ?, result_refs_json = ?, notes_json = ?, updated_at = ?
           WHERE task_id = ?`,
        )
        .run(
          nextStatus,
          nextAssignee,
          JSON.stringify(nextRefs),
          JSON.stringify(nextNotes),
          input.now,
          task.taskId,
        );

      let releasedLockCount = 0;
      if (input.releaseLocks && (nextStatus === "done" || nextStatus === "cancelled" || nextStatus === "open")) {
        const res = this.db
          .prepare(`DELETE FROM locks WHERE project_id = ? AND agent_id = ?`)
          .run(agent.projectId, agent.agentId);
        releasedLockCount = Number(res.changes);
      }

      return {
        task: this.getTaskLocked(task.taskId)!,
        releasedLockCount,
      };
    });
  }
}
