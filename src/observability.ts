// Structured diagnostics for opencode-agent-memory. Off by default: nothing is
// written to stdout/stderr unless observability.logs is enabled in
// ~/.config/opencode/agent-memory.json.

export type LogLevel = "debug" | "info" | "warn" | "error";

export type ObservabilityConfig = {
  logs?: boolean;
  level?: LogLevel;
};

export type Logger = (level: LogLevel, event: string, fields?: Record<string, unknown>) => void;

const LEVELS: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

export function createLogger(config?: ObservabilityConfig): Logger {
  if (config?.logs !== true) return () => {};
  const min = LEVELS[config.level ?? "info"];
  return (level, event, fields) => {
    if (LEVELS[level] < min) return;
    const record = {
      ts: new Date().toISOString(),
      source: "opencode-agent-memory",
      level,
      event,
      ...fields,
    };
    console.warn(
      `[opencode-agent-memory] ${JSON.stringify(record, (_key, value) => {
        if (value instanceof Error) return value.message;
        if (typeof value === "bigint") return value.toString();
        return value;
      })}`,
    );
  };
}
