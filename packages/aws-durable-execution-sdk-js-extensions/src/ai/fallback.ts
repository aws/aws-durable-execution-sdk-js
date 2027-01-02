import { topOptionScore } from "./decider";
import type { DeciderTransport, FallbackTransportConfig } from "./types";

/**
 * Uses a primary decision-model transport first, and a fallback transport
 * when the primary reply's top option score is below `minScore`.
 *
 * @remarks
 * Pass the result to `decider()` as its `transport`. The primary and fallback
 * transports receive the same request, including its `model`. Both calls run
 * inside the one decider step, so a replay returns the saved answer and calls
 * neither transport.
 *
 * The top option score is read from the primary reply. A `noul` answer uses
 * `max(noul, 1 - noul)`. A `choice` or `score` answer uses the largest value
 * in its non-empty `probabilities` object. A `label` reply uses the smallest
 * top option score of its answers. The fallback runs only when that score is
 * strictly below `minScore`, which is documented as a number from 0 to 1 and
 * is not checked. A score equal to `minScore` keeps the primary reply.
 *
 * A primary reply with a missing or invalid score field is returned to the
 * decider unchanged. The decider then applies its normal reply checks. It
 * does not call the fallback. A fallback reply is returned as it is, whatever
 * its score.
 *
 * A primary error stops the call, and the fallback is not tried. A fallback
 * error is returned as it is. The wrapper adds no retry; the decider step's
 * retry strategy can repeat the step attempt, which calls both transports
 * again.
 *
 * @param config - The primary transport, fallback transport, and score
 * threshold.
 *
 * @public
 */
export function fallbackTransport(
  config: FallbackTransportConfig,
): DeciderTransport {
  return async (request, options) => {
    const response = await config.primary(request, options);
    const score = topOptionScore(request, response);
    if (score !== undefined && score < config.minScore) {
      return config.fallback(request, options);
    }
    return response;
  };
}
