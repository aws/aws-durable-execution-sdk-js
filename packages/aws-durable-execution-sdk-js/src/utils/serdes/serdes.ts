/**
 * Context information passed to Serdes for external storage operations
 *
 * @public
 */
export interface SerdesContext {
  /** Unique identifier for the step/entity being serialized */
  entityId: string;
  /** ARN of the durable execution to avoid collisions between executions */
  durableExecutionArn: string;
}

/**
 * Serdes (Serialization/Deserialization) interface for durable functions.
 * This interface allows customizing how data is serialized and deserialized
 * when persisting state in durable functions.
 *
 * Both methods are async to support custom implementations that need to
 * interact with external services (e.g., AWS S3, DynamoDB, etc.)
 *
 * @public
 */
export interface Serdes<T> {
  /**
   * Serializes a value to a string representation
   * @param value - The value to serialize
   * @param context - Context information for external storage (entityId, durableExecutionArn)
   * @returns A Promise that resolves to a string representation of the value or pointer
   */
  serialize: (
    value: T | undefined,
    context: SerdesContext,
  ) => Promise<string | undefined>;

  /**
   * Deserializes a string back to the original value
   * @param data - The string to deserialize (could be actual data or a pointer)
   * @param context - Context information for external storage (entityId, durableExecutionArn)
   * @returns A Promise that resolves to the deserialized value
   */
  deserialize: (
    data: string | undefined,
    context: SerdesContext,
  ) => Promise<T | undefined>;
}

/**
 * Serdes typed for arbitrary values. Used where the concrete type is unknown.
 * @public
 */
// biome-ignore lint/suspicious/noExplicitAny: public type that must fit every Serdes<T>; unknown would not.
export type AnySerdes = Serdes<any>;

/**
 * Deserialize-only Serdes typed for arbitrary values. Used for callback deserializers.
 * @public
 */
export type AnySerdesDeserializer = Pick<AnySerdes, "deserialize">;

/**
 * Configuration for default serdes behavior on a DurableContext.
 *
 * @public
 */
export interface SerdesConfig {
  /**
   * Default serdes used for step, runInChildContext, invoke, and waitForCondition results.
   * Falls back to the built-in JSON serdes if not provided.
   *
   * An invoke sends its payload to the invoked function as the event and reads
   * the function's plain JSON result. When this default is not plain JSON, for
   * example `createFileSystemSerdes`, set `payloadSerdes` and `resultSerdes` on
   * the invoke call to a plain JSON serdes.
   */
  defaultSerdes?: AnySerdes;

  /**
   * Default deserializer used for createCallback and waitForCallback results.
   * If not provided, falls back to the built-in passthrough (raw string) deserializer,
   * regardless of whether defaultSerdes is set.
   * Must be set explicitly to use a custom deserializer for callbacks.
   */
  defaultCallbackDeserializer?: AnySerdesDeserializer;
}

/**
 * Default Serdes implementation using JSON.stringify and JSON.parse
 * Wrapped in Promise.resolve() to maintain async interface compatibility
 * Ignores context parameter since it uses inline JSON serialization
 *
 * Note: Uses 'any' type intentionally as this is a generic serializer that must
 * handle arbitrary JavaScript values. JSON.stringify/parse work with any type,
 * and using more restrictive types would break compatibility with the generic
 * Serdes<T> interface when T can be any type.
 *
 * @public
 */
// biome-ignore lint/suspicious/noExplicitAny: public value that must fit every Serdes<T>; unknown would not.
export const defaultSerdes: Serdes<any> = {
  serialize: async (
    value: unknown,
    _context: SerdesContext,
  ): Promise<string | undefined> =>
    value !== undefined ? JSON.stringify(value) : undefined,
  deserialize: async (
    data: string | undefined,
    _context: SerdesContext,
  ): Promise<unknown> => (data !== undefined ? JSON.parse(data) : undefined),
};

/**
 * Creates a Serdes for a specific class that preserves the class type. This implementation
 * is a basic class wrapper and does not support any complex class structures. If you need
 * custom serialization, it is recommended to create your own custom serdes.
 *
 * @param cls - The class constructor (must have no required parameters)
 * @returns A Serdes that maintains the class type during serialization/deserialization
 *
 * @example
 * ```typescript
 * class User {
 *   name: string = "";
 *   age: number = 0;
 *
 *   greet() {
 *     return `Hello, ${this.name}`;
 *   }
 * }
 *
 * const userSerdes = createClassSerdes(User);
 *
 * // In a durable function:
 * const user = await context.step("create-user", async () => {
 *   const u = new User();
 *   u.name = "Alice";
 *   u.age = 30;
 *   return u;
 * }, { serdes: userSerdes });
 *
 * console.log(user.greet()); // "Hello, Alice" - methods are preserved
 * ```
 *
 * Limitations:
 * - Class instances becomes plain objects and loses all class information
 * - Constructor must have no parameters
 * - Constructor side-effects will re-run during deserialization
 * - Private fields (#field) cannot be serialized
 * - Getters/setters are not preserved
 * - Nested class instances lose their prototype
 * - A saved null is returned as null, not as a class instance
 *
 * For classes with Date properties, use createClassSerdesWithDates instead.
 *
 * @beta
 */
export function createClassSerdes<T extends object>(
  cls: new () => T,
): Serdes<T> {
  return {
    serialize: async (
      value: T | undefined,
      _context: SerdesContext,
    ): Promise<string | undefined> =>
      value !== undefined ? JSON.stringify(value) : undefined,
    deserialize: async (
      data: string | undefined,
      _context: SerdesContext,
    ): Promise<T | undefined> => {
      if (data === undefined) return undefined;
      const parsed = JSON.parse(data) as T | null;
      if (parsed === null) {
        // A saved null is a value, not a class instance.
        return null as unknown as T;
      }
      return Object.assign(new cls(), parsed);
    },
  };
}

/**
 * Creates a custom Serdes for a class with special handling for Date properties. This implementation
 * is a basic class wrapper and does not support any complex class structures. If you need
 * custom serialization, it is recommended to create your own custom serdes.
 *
 * @param cls - The class constructor (must have no required parameters)
 * @param dateProps - Array of property paths that should be converted to Date objects (supports nested paths like "metadata.createdAt")
 * @returns A Serdes that maintains the class type and converts specified properties to Date objects
 *
 * @example
 * ```typescript
 * class Article {
 *   title: string = "";
 *   createdAt: Date = new Date();
 *   metadata: {
 *     publishedAt: Date;
 *     updatedAt: Date;
 *   } = {
 *     publishedAt: new Date(),
 *     updatedAt: new Date()
 *   };
 *
 *   getAge() {
 *     return Date.now() - this.createdAt.getTime();
 *   }
 * }
 *
 * const articleSerdes = createClassSerdesWithDates(Article, [
 *   "createdAt",
 *   "metadata.publishedAt",
 *   "metadata.updatedAt"
 * ]);
 *
 * // In a durable function:
 * const article = await context.step("create-article", async () => {
 *   const a = new Article();
 *   a.title = "My Article";
 *   return a;
 * }, { serdes: articleSerdes });
 *
 * console.log(article.getAge()); // Works! Dates are properly restored
 * ```
 *
 * Limitations:
 * - Class instances becomes plain objects and loses all class information
 * - Constructor must have no parameters
 * - Constructor side-effects will re-run during deserialization
 * - Private fields (#field) cannot be serialized
 * - Getters/setters are not preserved
 * - Nested class instances lose their prototype
 * - A saved null is returned as null, not as a class instance
 *
 * @beta
 */
export function createClassSerdesWithDates<T extends object>(
  cls: new () => T,
  dateProps: string[],
): Serdes<T> {
  return {
    serialize: async (
      value: T | undefined,
      _context: SerdesContext,
    ): Promise<string | undefined> =>
      value !== undefined ? JSON.stringify(value) : undefined,
    deserialize: async (
      data: string | undefined,
      _context: SerdesContext,
    ): Promise<T | undefined> => {
      if (data === undefined) {
        return undefined;
      }

      const parsed = JSON.parse(data) as T | null;
      if (parsed === null) {
        // A saved null is a value, not a class instance.
        return null as unknown as T;
      }
      const instance = new cls();

      // Copy all properties from parsed object to the new instance
      Object.assign(instance, parsed);

      // Convert date strings back to Date objects (supports nested paths)
      for (const prop of dateProps) {
        const parents = prop.split(".");
        // split() always returns at least one item.
        const lastKey = parents.pop() as string;
        let obj: Record<string, unknown> = instance as Record<string, unknown>;
        let reachedPathEnd = true;

        // Navigate to parent of target property
        for (const key of parents) {
          const next = obj[key];
          if (!next || typeof next !== "object") {
            reachedPathEnd = false;
            break;
          }
          obj = next as Record<string, unknown>;
        }

        // Convert to Date only when the full path exists
        if (reachedPathEnd && obj[lastKey]) {
          obj[lastKey] = new Date(obj[lastKey] as string);
        }
      }

      return instance;
    },
  };
}
