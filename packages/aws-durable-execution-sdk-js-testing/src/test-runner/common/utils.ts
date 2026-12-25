/**
 * Keep in sync with the SDK's `replay-payload-marker.ts`. The SDK prefixes a
 * ReplayChildren full-result payload with this marker so replay can tell it
 * from a summary. The testing library removes it before showing the result.
 */
export const BATCH_FULL_RESULT_MARKER = "DURABLE_BATCH_FULL_RESULT_V1:";

export function stripBatchFullResultMarker(
  payload: string | undefined,
): string | undefined {
  if (payload?.startsWith(BATCH_FULL_RESULT_MARKER)) {
    return payload.slice(BATCH_FULL_RESULT_MARKER.length);
  }
  return payload;
}

// Reviewed `@typescript-eslint/no-unnecessary-type-parameters` disable before the migration -- no Biome equivalent (see biome.jsonc gap 1). ResultType appears once but is deliberate: it lets a caller name the expected parse shape, which this helper then asserts on the return.
export function tryJsonParse<ResultType>(
  obj: string | undefined,
): ResultType | undefined {
  if (obj === undefined) {
    return obj;
  }

  try {
    return JSON.parse(obj) as unknown as ResultType;
  } catch {
    return obj as ResultType;
  }
}
