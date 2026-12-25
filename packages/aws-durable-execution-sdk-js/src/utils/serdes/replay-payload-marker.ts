/**
 * Marks a ReplayChildren payload that holds the full serialized BatchResult.
 *
 * A ReplayChildren payload can also hold a summary, and old checkpoints have
 * no marker. The marker lets replay tell the two apart without running a
 * summary through the batch serdes. It is internal and is never returned to
 * the caller.
 *
 * Keep the value in sync with the testing package's copy in
 * `test-runner/common/utils.ts`.
 */
export const BATCH_FULL_RESULT_MARKER = "DURABLE_BATCH_FULL_RESULT_V1:";

export function markBatchFullResultPayload(payload: string): string {
  return `${BATCH_FULL_RESULT_MARKER}${payload}`;
}

export function stripBatchFullResultPayload(payload: string): string {
  return payload.startsWith(BATCH_FULL_RESULT_MARKER)
    ? payload.slice(BATCH_FULL_RESULT_MARKER.length)
    : payload;
}

export function readBatchFullResultPayload(payload: string): {
  fullResult: boolean;
  payload: string;
} {
  if (!payload.startsWith(BATCH_FULL_RESULT_MARKER)) {
    return { fullResult: false, payload };
  }
  return {
    fullResult: true,
    payload: payload.slice(BATCH_FULL_RESULT_MARKER.length),
  };
}
