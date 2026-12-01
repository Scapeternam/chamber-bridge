export const AGENT_CLIENTS = ["openchamber", "agy", "other"] as const;
export type AgentClient = (typeof AGENT_CLIENTS)[number];

export const AGENT_STATUSES = ["active", "stale", "offline"] as const;
export type AgentStatus = (typeof AGENT_STATUSES)[number];

export const MESSAGE_KINDS = ["handover", "review_request", "question", "blocker", "info"] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

export const WAKE_MESSAGE_KINDS: ReadonlySet<MessageKind> = new Set<MessageKind>([
  "handover",
  "review_request",
  "question",
  "blocker",
]);

export const TASK_STATUSES = ["open", "in_progress", "review", "blocked", "done", "cancelled"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_PRIORITIES = ["low", "normal", "high"] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

export interface ProjectContext {
  /** Canonical project identifier (realpath of git-common-dir, or realpath of cwd if not a git repo). */
  projectId: string;
  /** Canonical root path of this agent's working tree. */
  worktreePath: string;
  /** Current Git branch name, or null if detached/non-git. */
  branch: string | null;
  isGitRepo: boolean;
}

export interface AgentRecord {
  agentId: string;
  projectId: string;
  client: AgentClient;
  name: string;
  sessionId: string | null;
  worktreePath: string;
  branch: string | null;
  summary: string;
  status: AgentStatus;
  pid: number | null;
  registeredAt: number;
  lastSeenAt: number;
  ttlMs: number;
  autoWakesSinceHuman: number;
  lastHumanTurnAt: number | null;
}

export interface ScopeLock {
  lockId: string;
  projectId: string;
  agentId: string;
  agentName: string;
  agentClient: AgentClient;
  worktreePath: string;
  branch: string | null;
  scopePath: string;
  reason: string;
  createdAt: number;
  expiresAt: number;
}

export interface LockConflict {
  requestedPath: string;
  existingLock: ScopeLock;
}

export interface BridgeMessage {
  messageId: string;
  projectId: string;
  fromAgentId: string;
  fromAgentName: string;
  fromClient: AgentClient;
  toAgentId: string;
  kind: MessageKind;
  body: string;
  taskId: string | null;
  refs: string[];
  createdAt: number;
  deliveredAt: number | null;
  ackedAt: number | null;
}

export interface TaskNote {
  agentId: string;
  agentName: string;
  note: string;
  createdAt: number;
}

export interface TaskRecord {
  taskId: string;
  projectId: string;
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  createdBy: string;
  assigneeAgentId: string | null;
  assigneeName: string | null;
  scopeHints: string[];
  dependsOn: string[];
  resultRefs: string[];
  notes: TaskNote[];
  createdAt: number;
  updatedAt: number;
}

export interface Clock {
  now(): number;
}

export interface EditCheckResult {
  allowed: boolean;
  conflicts: LockConflict[];
  activePeerCount: number;
}
