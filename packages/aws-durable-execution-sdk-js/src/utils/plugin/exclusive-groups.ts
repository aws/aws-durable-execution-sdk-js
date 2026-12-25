import { PluginLoadError } from "../../errors/plugin-load-error/plugin-load-error";
import {
  DURABLE_INSTRUMENTATION_PLUGIN_REGISTRATION,
  type RegisteredDurableInstrumentationPlugin,
} from "../../types/plugin";

type Registration =
  RegisteredDurableInstrumentationPlugin[typeof DURABLE_INSTRUMENTATION_PLUGIN_REGISTRATION];

function getRegistrations(plugin: object): readonly Registration[] {
  // Object() because an untyped createPlugin can return a primitive.
  if (!(DURABLE_INSTRUMENTATION_PLUGIN_REGISTRATION in Object(plugin)))
    return [];
  const registrations: Registration[] = [];
  const visited = new Set<unknown>();
  // Factories and plugins are objects or functions. Their own metadata adds a
  // constraint without hiding declarations inherited through their prototype
  // chain.
  for (
    let current: unknown = plugin;
    current !== null &&
    (typeof current === "object" || typeof current === "function") &&
    !visited.has(current);
    current = Object.getPrototypeOf(current)
  ) {
    visited.add(current);
    if (!Object.hasOwn(current, DURABLE_INSTRUMENTATION_PLUGIN_REGISTRATION))
      continue;
    const registration = Reflect.get(
      current,
      DURABLE_INSTRUMENTATION_PLUGIN_REGISTRATION,
      plugin,
    ) as Registration | undefined;
    if (registration) registrations.push(registration);
  }
  return registrations;
}

/**
 * Rejects two entries declaring the same exclusive group. Applied to the
 * configured factories at load time, and to the plugins they create, which a
 * wrapper around a factory cannot hide.
 */
export function validateExclusiveGroups(plugins: readonly object[]): void {
  const groups = new Map<string, string>();
  for (const plugin of plugins) {
    const registrations = getRegistrations(plugin);
    const [nearest] = registrations;
    if (!nearest) continue;
    const registeredGroups = new Set<string>();
    for (const registration of registrations) {
      const group = registration.exclusiveGroup;
      if (!group || registeredGroups.has(group)) continue;
      registeredGroups.add(group);
      const previous = groups.get(group);
      if (previous !== undefined) {
        throw new PluginLoadError(
          `Plugins '${previous}' and '${nearest.name}' are mutually exclusive in group '${group}'. Configure only one.`,
        );
      }
      groups.set(group, nearest.name);
    }
  }
}
