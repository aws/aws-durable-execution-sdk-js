import type {
  DurableInstrumentationPlugin,
  DurableInstrumentationPluginFactory,
  InvocationInfo,
} from "../../types/plugin";
import { validateExclusiveGroups } from "./exclusive-groups";
import {
  describeThrown,
  fallbackDiagnosticLogger,
  pluginIdentity,
  warn,
} from "./plugin-diagnostic";
import { createPluginRunner, type PluginRunnerOptions } from "./plugin-runner";

/**
 * Builds the composite plugin runner for one invocation.
 *
 * Calling `createPlugin` here is what bounds a plugin instance's lifetime: each
 * instance is created before the invocation's first hook fires, it is reachable
 * only from the runner this returns, and the SDK keeps that runner in a local of
 * the invocation — never in module state and never in a map keyed by execution —
 * so both become garbage once the invocation returns. Nothing an instance holds
 * is visible to the next invocation, or to a concurrent one sharing the
 * execution environment.
 *
 * `info` is the same object the runner then passes to `onInvocationStart`, so a
 * plugin can take its identity at construction instead of waiting for the first
 * hook.
 *
 * A `createPlugin` that throws, or that hands back nothing, is contained the way
 * a failing plugin hook is contained: that plugin sits out this invocation and
 * the remaining plugins keep their relative order and behaviour. Factories are
 * synchronous; unsupported Promise-like results are skipped, with rejections
 * observed so a JavaScript factory result cannot leak an unhandled rejection.
 *
 * Two created plugins in the same exclusive group are a configuration error, not
 * a plugin failure: it throws `PluginLoadError` before any hook runs.
 *
 * Not exported from the package entry point. Its declaration stays in
 * `dist-types` on purpose: the OTel package tests take its type from there.
 */
export function createInvocationPluginRunner(
  factories: readonly DurableInstrumentationPluginFactory[],
  info: InvocationInfo,
  options: PluginRunnerOptions = {},
): DurableInstrumentationPlugin {
  const plugins: DurableInstrumentationPlugin[] = [];
  const logger = options.logger ?? fallbackDiagnosticLogger();

  for (const [index, factory] of factories.entries()) {
    let plugin: DurableInstrumentationPlugin | null | undefined;
    try {
      plugin = factory.createPlugin(info);
      if (
        plugin != null &&
        typeof (plugin as { then?: unknown }).then === "function"
      ) {
        // Do not wait for or dispatch an async result: the factory contract is
        // synchronous. A rejection from an untyped JavaScript provider is reported
        // too, so it is never silent and never an unhandled rejection.
        warn(
          logger,
          "Ignoring plugin: createPlugin returned a Promise. It must return the plugin synchronously.",
          { factory: pluginIdentity(factory, index, "factories") },
        );
        void Promise.resolve(plugin).catch((error: unknown) =>
          warn(logger, "Ignoring failure creating plugin.", {
            factory: pluginIdentity(factory, index, "factories"),
            error: describeThrown(error),
          }),
        );
        continue;
      }
    } catch (error) {
      // Contained for the same reason hook errors are: instrumentation must not
      // decide whether an execution runs. It is reported, so the customer can
      // tell that instrumentation failed.
      warn(logger, "Ignoring failure creating plugin.", {
        factory: pluginIdentity(factory, index, "factories"),
        error: describeThrown(error),
      });
      continue;
    }

    if (plugin != null) {
      plugins.push(plugin);
    }
  }

  validateExclusiveGroups(plugins);
  return createPluginRunner(plugins, options);
}
