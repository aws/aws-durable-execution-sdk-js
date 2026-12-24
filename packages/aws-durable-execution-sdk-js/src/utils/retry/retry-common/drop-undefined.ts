/**
 * Returns a copy of `config` without keys whose value is `undefined`.
 *
 * @param config - The user-supplied configuration object
 * @returns The same own keys with `undefined` values removed
 *
 * @remarks
 * Spreading a config object with an explicit `undefined` value over defaults
 * would replace the default with `undefined`. Removing those keys first keeps
 * the documented default, matching the SDK's usual treatment of `undefined`
 * as "not set".
 *
 * @internal
 */
export const dropUndefined = <T extends object>(config: T): Partial<T> =>
  Object.fromEntries(
    Object.entries(config).filter(([, value]) => value !== undefined),
  ) as Partial<T>;
