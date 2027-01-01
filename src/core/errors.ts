/**
 * Typed application errors with stable codes and CLI exit codes.
 *
 * Every user-visible failure in the app is an AppError: handlers convert
 * unknown throws at their boundary so the UI can render a message and the CLI
 * can pick an exit code without string matching.
 */

export type AppErrorCode =
  | "usage"
  | "config"
  | "capability"
  | "path-escape"
  | "connection-closed"
  | "startup-timeout"
  | "protocol"
  | "auth-required"
  | "prompt-idle-timeout"
  | "config-option-rejected"
  | "not-installed"
  | "elicitation-refused-ended"
  | "internal";

/** Exit codes from docs/architecture.md 7.11: ok | failure | usage | not installed. */
export type ExitCode = 1 | 2 | 3;

export interface AppErrorOptions {
  readonly detail?: string;
  readonly cause?: unknown;
  readonly exitCode?: ExitCode;
}

const DEFAULT_EXIT_CODES: Readonly<Record<AppErrorCode, ExitCode>> = {
  usage: 2,
  config: 2,
  capability: 1,
  "path-escape": 1,
  "connection-closed": 1,
  "startup-timeout": 1,
  protocol: 1,
  "auth-required": 1,
  "prompt-idle-timeout": 1,
  "config-option-rejected": 1,
  "not-installed": 3,
  "elicitation-refused-ended": 1,
  internal: 1,
};

export class AppError extends Error {
  readonly code: AppErrorCode;
  readonly detail: string | null;
  readonly exitCode: ExitCode;

  constructor(input: {
    code: AppErrorCode;
    message: string;
    detail?: string;
    cause?: unknown;
    exitCode?: ExitCode;
  }) {
    super(input.message, input.cause === undefined ? undefined : { cause: input.cause });
    this.name = new.target.name;
    this.code = input.code;
    this.detail = input.detail ?? null;
    this.exitCode = input.exitCode ?? DEFAULT_EXIT_CODES[input.code];
  }
}

export class UsageError extends AppError {
  constructor(message: string, options: Omit<AppErrorOptions, "exitCode"> = {}) {
    super({ code: "usage", message, ...options });
  }
}

export class ConfigError extends AppError {
  constructor(message: string, options: Omit<AppErrorOptions, "exitCode"> = {}) {
    super({ code: "config", message, ...options });
  }
}

export class CapabilityError extends AppError {
  constructor(message: string, options: Omit<AppErrorOptions, "exitCode"> = {}) {
    super({ code: "capability", message, ...options });
  }
}

export class PathEscapeError extends AppError {
  constructor(message: string, options: Omit<AppErrorOptions, "exitCode"> = {}) {
    super({ code: "path-escape", message, ...options });
  }
}

export class ConnectionClosedError extends AppError {
  constructor(message: string, options: Omit<AppErrorOptions, "exitCode"> = {}) {
    super({ code: "connection-closed", message, ...options });
  }
}

export class StartupTimeoutError extends AppError {
  constructor(message: string, options: Omit<AppErrorOptions, "exitCode"> = {}) {
    super({ code: "startup-timeout", message, ...options });
  }
}

export class ProtocolError extends AppError {
  constructor(message: string, options: Omit<AppErrorOptions, "exitCode"> = {}) {
    super({ code: "protocol", message, ...options });
  }
}

export class AuthRequiredError extends AppError {
  constructor(message: string, options: Omit<AppErrorOptions, "exitCode"> = {}) {
    super({ code: "auth-required", message, ...options });
  }
}

/**
 * A long-lived session/prompt produced no update for the configured
 * inactivity window. Distinct from a fixed request timeout: streaming
 * activity resets the window, so only a genuinely stalled agent trips it.
 */
export class PromptIdleTimeoutError extends AppError {
  constructor(message: string, options: Omit<AppErrorOptions, "exitCode"> = {}) {
    super({ code: "prompt-idle-timeout", message, ...options });
  }
}

/**
 * The agent rejected a `session/set_config_option` request. Distinct from
 * local choice validation and transport failures. The raw agent error text is
 * deliberately not carried: consumers only need the option id and value they
 * requested to apply the pin/fallback policy.
 */
export class ConfigOptionRejectedError extends AppError {
  readonly configId: string;
  readonly value: string;

  constructor(configId: string, value: string) {
    super({
      code: "config-option-rejected",
      message: `agent rejected config option '${configId}' value '${value}'`,
    });
    this.configId = configId;
    this.value = value;
  }
}

/**
 * The runtime refused the elicitation capability in `initialize` AND
 * ended the connection doing so (N7). The client cannot retry on the
 * dead connection; the owner may replace the child - but only after
 * the refused child's teardown is confirmed, never beside it.
 */
export class ElicitationRefusedConnectionEndedError extends AppError {
  constructor(message: string, options: Omit<AppErrorOptions, "exitCode"> = {}) {
    super({ code: "elicitation-refused-ended", message, ...options });
  }
}

export class NotInstalledError extends AppError {
  constructor(message: string, options: Omit<AppErrorOptions, "exitCode"> = {}) {
    super({ code: "not-installed", message, ...options });
  }
}

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}
