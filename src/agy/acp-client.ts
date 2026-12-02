import type { ChildProcessWithoutNullStreams } from "node:child_process";

/**
 * Minimal JSON-RPC 2.0 client for the Agent Client Protocol over a child's stdio (one JSON object per line).
 * agy sends its own requests to us too (permissions, elicitations); `onRequest` answers them.
 */

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export class AcpRequestError extends Error {
  readonly error: JsonRpcError;

  constructor(method: string, error: JsonRpcError) {
    super(`${method} failed: ${error.message} (code ${error.code})`);
    this.error = error;
  }
}

export type AcpRequestHandler = (method: string, params: Record<string, unknown>) => Promise<unknown> | unknown;
export type AcpNotificationHandler = (method: string, params: Record<string, unknown>) => void;

export class AcpConnection {
  private nextId = 1;
  private buffer = "";
  private closedReason: string | null = null;
  private readonly pending = new Map<number, { method: string; resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  private readonly child: ChildProcessWithoutNullStreams;
  private readonly handlers: { onRequest: AcpRequestHandler; onNotification?: AcpNotificationHandler };

  constructor(child: ChildProcessWithoutNullStreams, handlers: { onRequest: AcpRequestHandler; onNotification?: AcpNotificationHandler }) {
    this.child = child;
    this.handlers = handlers;
    // Decode as a stream so a multi-byte character split across chunks stays whole.
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onData(chunk));
    child.on("close", (code, signal) => this.fail(`agy exited (code ${code ?? "none"}${signal ? `, signal ${signal}` : ""})`));
    child.on("error", (error) => this.fail(`agy could not run: ${error.message}`));
    // Writing to a dead child must surface as a failed request, not an uncaught EPIPE.
    child.stdin.on("error", (error) => this.fail(`agy stdin closed: ${error.message}`));
  }

  request<T = unknown>(method: string, params: Record<string, unknown>): Promise<T> {
    if (this.closedReason) return Promise.reject(new Error(`${method}: ${this.closedReason}`));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { method, resolve: resolve as (v: unknown) => void, reject });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  /** Closes agy's stdin, which ends `agy acp` cleanly. */
  end(): void {
    if (!this.child.stdin.writableEnded) this.child.stdin.end();
  }

  private write(message: unknown): void {
    if (this.closedReason || this.child.stdin.writableEnded) return;
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private fail(reason: string): void {
    this.closedReason ??= reason;
    for (const [id, p] of this.pending) {
      this.pending.delete(id);
      p.reject(new Error(`${p.method}: ${reason}`));
    }
  }

  private onData(text: string): void {
    this.buffer += text;
    let newline: number;
    while ((newline = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line.startsWith("{")) continue; // agy may log plain text on stdout
      let message: { id?: string | number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: JsonRpcError };
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.method !== undefined && message.id !== undefined) void this.answer(message.id, message.method, message.params ?? {});
      else if (message.method !== undefined) this.handlers.onNotification?.(message.method, message.params ?? {});
      else if (typeof message.id === "number") this.settle(message.id, message.result, message.error);
    }
  }

  private settle(id: number, result: unknown, error: JsonRpcError | undefined): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    if (error) p.reject(new AcpRequestError(p.method, error));
    else p.resolve(result);
  }

  private async answer(id: string | number, method: string, params: Record<string, unknown>): Promise<void> {
    try {
      const result = await this.handlers.onRequest(method, params);
      this.write({ jsonrpc: "2.0", id, result: result ?? null });
    } catch (error) {
      const rpc = error instanceof AcpRequestError ? error.error : { code: -32603, message: error instanceof Error ? error.message : String(error) };
      this.write({ jsonrpc: "2.0", id, error: rpc });
    }
  }
}

/** Thrown by an `onRequest` handler for methods this client does not implement. */
export const methodNotFound = (method: string) => new AcpRequestError(method, { code: -32601, message: `Method not found: ${method}` });
