import type { DurableLogger } from "../../types/durable-logger";
import { createDefaultLogger } from "../logger/default-logger";

/**
 * Logger for a caller that passes none. A default logger with no execution context
 * throws on every write, so this one carries an empty context and the warning is still written.
 */
export function fallbackDiagnosticLogger(): DurableLogger {
  return createDefaultLogger({
    durableExecutionArn: "",
    requestId: "",
    tenantId: undefined,
  });
}

/** Names a plugin or factory for a diagnostic, without letting the lookup throw. */
export function pluginIdentity(
  plugin: object,
  index: number,
  list: "plugins" | "factories" = "plugins",
): string {
  try {
    return `${plugin.constructor.name || "Plugin"} (${list}[${index}])`;
  } catch {
    return `${list}[${index}]`;
  }
}

/** Writes a developer diagnostic through the SDK logger; a failure to write it never changes the invocation outcome. */
export function warn(
  logger: Pick<DurableLogger, "warn">,
  message: string,
  details: Record<string, string | number>,
): void {
  try {
    logger.warn(message, details);
  } catch {
    // A diagnostic failure must not change the invocation outcome.
  }
}

/**
 * Describes any thrown value. An Error gives its stack, which names the line that threw;
 * other values, including ones that cannot be converted to a string, get a short form.
 */
export function describeThrown(reason: unknown): string {
  try {
    if (reason instanceof Error && typeof reason.stack === "string") {
      return reason.stack;
    }
    return String(reason);
  } catch {
    return "unprintable value";
  }
}
