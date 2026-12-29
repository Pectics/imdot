// Only messages constructed locally may cross IPC, MCP, or stderr.
export class PublicError extends Error {
  constructor(
    message: string,
    readonly code = -32603,
    readonly reason?: string,
  ) {
    super(message);
  }
}

export function invalid(message: string): never {
  throw new PublicError(message, -32602);
}

export function safeError(error: unknown): PublicError {
  return error instanceof PublicError ? error : new PublicError("内部错误，请检查运行状态和配置。");
}

export function log(message: string): void {
  process.stderr.write(new Date().toISOString() + " " + message + "\n");
}
