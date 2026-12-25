/**
 * Controls whether a preview field is matched by name anywhere in the object
 * tree, or by exact dot-notation path from the root.
 *
 * @public
 */
export enum FieldMatchMode {
  /** Match the field name at any depth in the object tree (default). */
  ANYWHERE = "ANYWHERE",
  /**
   * Match by exact dot-notation path from root.
   * A single segment (e.g. `"email"`) matches only the root-level field.
   * A dotted path (e.g. `"user.email"`) matches that exact nested location.
   */
  PATH = "PATH",
}

/**
 * Controls which fields are included in the preview by default.
 *
 * @public
 */
export enum PreviewMode {
  /** Include all fields, then apply `exclude` and `mask` rules. */
  INCLUDE_ALL = "INCLUDE_ALL",
  /** Exclude all fields, then apply `include` and `mask` rules. */
  EXCLUDE_ALL = "EXCLUDE_ALL",
}

/**
 * A field selector used in preview include/exclude/mask lists.
 *
 * @public
 */
export interface PreviewField {
  /** Field name or dot-notation path. */
  name: string;
  /** How to match the field. Defaults to `FieldMatchMode.ANYWHERE`. */
  match?: FieldMatchMode;
}

/**
 * Configuration for {@link buildPreview}.
 *
 * @public
 */
export interface PreviewConfig {
  /** Whether to start with all fields included or all excluded. */
  mode: PreviewMode;
  /** Fields to include (used with `EXCLUDE_ALL` mode, or to override `INCLUDE_ALL`). */
  include?: PreviewField[];
  /** Fields to exclude (used with `INCLUDE_ALL` mode, or to override `EXCLUDE_ALL`). */
  exclude?: PreviewField[];
  /** Fields to mask — if visible, their value is replaced with `maskString`. */
  mask?: PreviewField[];
  /**
   * String used to replace masked field values.
   * @defaultValue `"***"`
   */
  maskString?: string;
  /**
   * Maximum size in bytes for the preview object (JSON-serialized).
   * Fields are added until this limit is reached.
   * @defaultValue `4096`
   */
  maxPreviewBytes?: number;
}

/** Returns true if the field at `path` (dot-notation) matches the given PreviewField rule. */
function fieldMatches(path: string, field: PreviewField): boolean {
  const mode = field.match ?? FieldMatchMode.ANYWHERE;
  if (mode === FieldMatchMode.PATH) {
    return path === field.name;
  }
  return path.split(".").includes(field.name);
}

function isMatched(path: string, fields: PreviewField[] | undefined): boolean {
  return fields?.some((f) => fieldMatches(path, f)) ?? false;
}

/**
 * Builds a preview object from `value` according to `config`.
 *
 * Traverses the object tree and collects fields based on the include/exclude/mask
 * rules in `config`. The result is a nested object mirroring the original structure,
 * capped at `config.maxPreviewBytes` (default 4096 bytes).
 *
 * Priority rules:
 * - `exclude` always wins — excluded fields are never shown, even if in `mask`
 * - `mask` implies visibility — masked fields are shown (with `maskString`) unless excluded
 *
 * Limitations:
 * - Field names containing dots are not supported (indistinguishable from path separators)
 * - Array structure is not preserved — fields from array elements are merged into a plain object
 * - When array elements have heterogeneous shapes at the same field path, later elements
 *   overwrite earlier primitives in the preview (e.g. `[{ user: "arb" }, { user: { email: "x" } }]`
 *   produces `{ user: { email: "x" } }` — `"arb"` is lost)
 * - Values are read the way JSON.stringify reads them: toJSON is applied and
 *   circular references are skipped
 *
 * Field paths come from the `toJSON` output, so `include`, `exclude` and `mask` rules
 * match the keys that `toJSON` returns, not the raw property names. Write the rules
 * against the `toJSON` output: if `toJSON` returns the private `ssn` property as
 * `taxId`, a rule must name `taxId` to exclude or mask it.
 *
 * @example
 * ```typescript
 * const preview = buildPreview(order, {
 *   mode: PreviewMode.EXCLUDE_ALL,
 *   include: [{ name: "id" }, { name: "status" }],
 *   mask: [{ name: "email" }],
 * });
 * // { id: "order-123", status: "pending", user: { email: "***" } }
 * ```
 *
 * @public
 */

export function buildPreview(
  value: unknown,
  config: PreviewConfig,
): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object") return undefined;

  const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
  const maskString = config.maskString ?? "***";
  const maxBytes = config.maxPreviewBytes ?? 4096;

  const pairs: Array<[string, unknown]> = [];

  // JSON.stringify calls toJSON once per value, with the property key. The
  // preview follows the same rule, so it sees what the stored JSON holds.
  function applyToJSON(val: unknown, key: string): unknown {
    if (val === null || typeof val !== "object") return val;
    const toJSON = (val as { toJSON?: unknown }).toJSON;
    return typeof toJSON === "function" ? toJSON.call(val, key) : val;
  }

  function collect(
    obj: unknown,
    pathPrefix: string,
    ancestors: Set<object>,
  ): void {
    if (obj === null || typeof obj !== "object") return;
    // A live value can be circular even when toJSON hides the cycle from the
    // stored JSON. Walk each object once per branch.
    if (ancestors.has(obj)) return;

    if (Array.isArray(obj)) {
      ancestors.add(obj);
      for (let index = 0; index < obj.length; index++) {
        collect(applyToJSON(obj[index], String(index)), pathPrefix, ancestors);
      }
      ancestors.delete(obj);
      return;
    }

    ancestors.add(obj);
    const record = obj as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (DANGEROUS_KEYS.has(key)) continue;
      if (key.includes(".")) continue;
      const path = pathPrefix ? `${pathPrefix}.${key}` : key;
      const masked = isMatched(path, config.mask);
      const excluded = isMatched(path, config.exclude);
      const visible =
        !excluded &&
        (masked ||
          (config.mode === PreviewMode.INCLUDE_ALL
            ? true
            : isMatched(path, config.include)));
      const fieldValue = applyToJSON(record[key], key);

      // JSON.stringify omits object properties whose value is undefined,
      // a function or a symbol. Skip them so the preview matches the stored
      // JSON and never copies a callable into the envelope.
      if (
        fieldValue === undefined ||
        typeof fieldValue === "function" ||
        typeof fieldValue === "symbol"
      ) {
        continue;
      }

      if (!visible) {
        if (!excluded) {
          collect(fieldValue, path, ancestors);
        }
        continue;
      }

      if (masked) {
        pairs.push([path, maskString]);
        continue;
      }

      if (fieldValue !== null && typeof fieldValue === "object") {
        collect(fieldValue, path, ancestors);
      } else {
        pairs.push([path, fieldValue]);
      }
    }
    ancestors.delete(obj);
  }

  const root = applyToJSON(value, "");
  if (root === null || typeof root !== "object") return undefined;
  collect(root, "", new Set());
  if (pairs.length === 0) return undefined;

  const accepted: Array<[string, unknown]> = [];
  let estimatedSize = 2; // "{}"
  for (const [path, val] of pairs) {
    const entrySize = Buffer.byteLength(
      `"${path}":${JSON.stringify(val)},`,
      "utf-8",
    );
    if (estimatedSize + entrySize > maxBytes) break;
    accepted.push([path, val]);
    estimatedSize += entrySize;
  }

  if (accepted.length === 0) return undefined;

  const result: Record<string, unknown> = {};
  for (const [path, val] of accepted) {
    const parents = path.split(".");
    // split() always returns at least one item.
    const leaf = parents.pop() as string;
    let node = result;
    for (const key of parents) {
      if (typeof node[key] !== "object" || node[key] === null) {
        node[key] = {};
      }
      node = node[key] as Record<string, unknown>;
    }
    node[leaf] = val;
  }

  return Object.keys(result).length > 0 ? result : undefined;
}
