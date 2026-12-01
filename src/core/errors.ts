export type BridgeErrorCode =
  | "invalid_input"
  | "invalid_path"
  | "agent_not_found"
  | "lock_conflict"
  | "task_not_found"
  | "task_already_claimed"
  | "dependency_not_met"
  | "permission_denied";

export class BridgeError extends Error {
  readonly code: BridgeErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: BridgeErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "BridgeError";
    this.code = code;
    this.details = details;
  }
}
