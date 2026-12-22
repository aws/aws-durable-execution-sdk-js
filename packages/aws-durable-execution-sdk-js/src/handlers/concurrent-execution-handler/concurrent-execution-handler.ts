import {
  type ExecutionContext,
  type DurableContext,
  BatchItemStatus,
  DurableExecutionMode,
  type ConcurrencyConfig,
  type ConcurrentExecutionItem,
  type ConcurrentExecutor,
  type BatchResult,
  type BatchItem,
  type CompletionReason,
  type CompletionStatus,
  type CompletionItemStatus,
  type CompletionConfig,
  CompletionOutcome,
  DurablePromise,
  type DurableLogger,
  NestingType,
} from "../../types";
import {
  type Operation,
  OperationStatus,
  OperationType,
} from "../../types/wire";
import { log } from "../../utils/logger/logger";
import type { Serdes } from "../../utils/serdes/serdes";
import {
  BatchResultImpl,
  restoreBatchResult,
  createBatchResultSerdes,
} from "./batch-result";
import {
  ChildContextError,
  VALID_COMPLETION_REASONS,
} from "../../errors/durable-error/durable-error";
import { TerminationManager } from "../../termination-manager/termination-manager";
import { TerminationReason } from "../../termination-manager/types";

/**
 * Whether an operation record is final for the replay probe. Replay re-drives
 * a finished item in ReplaySucceededContext, so only SUCCEEDED and FAILED,
 * which every handler returns from cache, count.
 */
const isFinalForReplay = (op: Operation): boolean =>
  op.Status === OperationStatus.SUCCEEDED ||
  op.Status === OperationStatus.FAILED;

/**
 * Whether an operation record is final on resume of a FLAT batch.
 *
 * SUCCEEDED and FAILED are final for every operation. A callback, invoke or
 * wait also settles from a TIMED_OUT, STOPPED or CANCELLED record: its
 * handler waits for a status change, which resolves at once for those
 * statuses, and then returns or throws. A step or a nested child context in
 * such a status runs again, so for them only SUCCEEDED and FAILED count.
 */
const isFinalForResume = (op: Operation): boolean => {
  if (isFinalForReplay(op)) return true;
  if (
    op.Type === OperationType.CALLBACK ||
    op.Type === OperationType.CHAINED_INVOKE ||
    op.Type === OperationType.WAIT
  ) {
    return (
      op.Status === OperationStatus.TIMED_OUT ||
      op.Status === OperationStatus.STOPPED ||
      op.Status === OperationStatus.CANCELLED
    );
  }
  return false;
};

/**
 * Whether `failureCount` of `totalCount` items is more than
 * `toleratedPercentage` percent. Multiplies instead of dividing, so a failure
 * count exactly at the limit is not pushed over it by floating-point error:
 * `(7 / 100) * 100` is `7.000000000000001`, but `7 * 100 > 7 * 100` is false.
 */
function exceedsFailurePercentage(
  failureCount: number,
  totalCount: number,
  toleratedPercentage: number,
): boolean {
  return failureCount * 100 > toleratedPercentage * totalCount;
}

/**
 * Validates that a custom `shouldComplete` predicate is not combined with the
 * threshold fields (the two completion mechanisms are mutually exclusive). The
 * public {@link CompletionConfig} type expresses this at compile time; this
 * guard protects plain-JavaScript callers.
 *
 * A configuration error is not retryable, so rather than throwing (which the
 * durable runtime could treat as a customer error), it terminates the
 * execution with a validation reason — mirroring how `validateContextUsage`
 * reports context misuse. Returns `true` when the config is valid, or `false`
 * when it terminated the execution (the caller must then stop).
 */
function validateCompletionConfig(
  completion: CompletionConfig | undefined,
  terminationManager: TerminationManager,
): boolean {
  if (
    completion?.shouldComplete !== undefined &&
    (completion.minSuccessful !== undefined ||
      completion.toleratedFailureCount !== undefined ||
      completion.toleratedFailurePercentage !== undefined)
  ) {
    const message =
      "completionConfig.shouldComplete is mutually exclusive with " +
      "minSuccessful, toleratedFailureCount, and toleratedFailurePercentage";
    terminationManager.terminate({
      reason: TerminationReason.CONFIG_VALIDATION_ERROR,
      message,
      error: new Error(message),
    });
    return false;
  }
  return true;
}

/**
 * Validates `maxConcurrency` is a positive number (or unset, for unlimited
 * concurrency). An invalid value is a deterministic, non-retryable
 * configuration error: terminates the execution rather than throwing, so a
 * misconfigured call fails cleanly instead of being retried by Lambda only
 * to fail identically again. Returns `true` when the config is valid, or
 * `false` when it terminated the execution (the caller must then stop).
 */
function validateMaxConcurrency(
  maxConcurrency: number | undefined | null,
  terminationManager: TerminationManager,
): boolean {
  if (
    maxConcurrency !== undefined &&
    maxConcurrency !== null &&
    maxConcurrency <= 0
  ) {
    const message = `Invalid maxConcurrency: ${maxConcurrency}. Must be a positive number or undefined for unlimited concurrency.`;
    terminationManager.terminate({
      reason: TerminationReason.CONFIG_VALIDATION_ERROR,
      message,
      error: new Error(message),
    });
    return false;
  }
  return true;
}

export class ConcurrencyController<Logger extends DurableLogger> {
  constructor(private readonly operationName: string) {}

  /**
   * Advance the step cursor of the context that {@link replayItems} re-drives
   * child operations on, for a non-terminal item that is NOT re-executed on
   * replay (one that was in flight at suspension, or never started).
   *
   * This MUST advance the SAME context that runInChildContext runs on
   * (`parentContext` — the map/parallel child context), not the outer context
   * that owns the map/parallel call. If a skipped in-flight item does not
   * advance this cursor, the next terminal item's runInChildContext peeks the
   * pending non-terminal step, `checkForNonResolvingPromise` returns a
   * never-resolving promise, and replay hangs (issue #751). `skipNextOperation`
   * is internal to the durable context, so it is reached through a narrow cast
   * (the same pattern used to read `_stepPrefix`/`durableExecutionMode`).
   */
  private skipReplayStep(parentContext: DurableContext<Logger>): void {
    (
      parentContext as unknown as { skipNextOperation: () => void }
    ).skipNextOperation();
  }

  private getCompletionReason<T, R>(
    failureCount: number,
    successCount: number,
    completedCount: number,
    items: ConcurrentExecutionItem<T>[],
    config: ConcurrencyConfig<R>,
    itemStatuses: readonly CompletionItemStatus[],
  ): CompletionReason {
    // Check tolerance first, before checking if all completed
    const completion = config.completionConfig;

    // A custom shouldComplete predicate owns the completion decision. Its
    // returned outcome determines whether the early completion is reported as
    // a success or a failure. If the predicate does not complete the batch,
    // the batch is ending because every item finished (ALL_COMPLETED).
    if (completion?.shouldComplete) {
      const decision = completion.shouldComplete({
        successCount,
        failureCount,
        completedCount,
        totalCount: items.length,
        items: itemStatuses,
      });
      if (decision.complete) {
        return decision.outcome === CompletionOutcome.FAILED
          ? "CUSTOM_COMPLETION_FAILED"
          : "CUSTOM_COMPLETION_SUCCEEDED";
      }
      return "ALL_COMPLETED";
    }

    // Handle fail-fast behavior (no completion config or empty completion config)
    if (!completion) {
      if (failureCount > 0) return "FAILURE_TOLERANCE_EXCEEDED";
    } else {
      const hasAnyCompletionCriteria = Object.values(completion).some(
        (value) => value !== undefined,
      );
      if (!hasAnyCompletionCriteria) {
        if (failureCount > 0) return "FAILURE_TOLERANCE_EXCEEDED";
      } else {
        // Check specific tolerance thresholds
        if (
          completion.toleratedFailureCount !== undefined &&
          failureCount > completion.toleratedFailureCount
        ) {
          return "FAILURE_TOLERANCE_EXCEEDED";
        }
        if (
          completion.toleratedFailurePercentage !== undefined &&
          exceedsFailurePercentage(
            failureCount,
            items.length,
            completion.toleratedFailurePercentage,
          )
        ) {
          return "FAILURE_TOLERANCE_EXCEEDED";
        }
      }
    }

    // Check other completion reasons
    if (completedCount === items.length) return "ALL_COMPLETED";
    if (
      config.completionConfig?.minSuccessful !== undefined &&
      successCount >= config.completionConfig.minSuccessful
    )
      return "MIN_SUCCESSFUL_REACHED";

    return "ALL_COMPLETED";
  }

  async executeItems<T, R>(
    items: ConcurrentExecutionItem<T>[],
    executor: ConcurrentExecutor<T, R, Logger>,
    parentContext: DurableContext<Logger>,
    config: ConcurrencyConfig<R>,
    durableExecutionMode: DurableExecutionMode = DurableExecutionMode.ExecutionMode,
    entityId?: string,
    executionContext?: ExecutionContext,
  ): Promise<BatchResult<R>> {
    // In replay mode, we're reconstructing the result from child contexts
    if (durableExecutionMode === DurableExecutionMode.ReplaySucceededContext) {
      log("🔄", `Replay mode: Reconstructing ${this.operationName} result:`, {
        itemCount: items.length,
      });

      // Recover the recorded completion reason from the checkpointed summary.
      // This is the ONLY field read back from the summary: counts, the started
      // set, and per-item status are all derived from the child checkpoints in
      // replayItems (the items array is the same deterministic input, so
      // items.length is the authoritative total). The completion reason is the
      // one value that cannot be safely re-derived — for a custom
      // `shouldComplete` predicate, re-invoking it on the reconstructed
      // (terminal-only) set is exactly what produced non-deterministic replay,
      // so we read the value the live run recorded instead.
      let recordedCompletionReason: CompletionReason | undefined;
      let recordedItemStatuses: string | undefined;
      if (entityId && executionContext) {
        const stepData = executionContext.getStepData(entityId);
        const summaryPayload = stepData?.ContextDetails?.Result;
        if (summaryPayload) {
          recordedCompletionReason =
            this.parseRecordedCompletionReason(summaryPayload);
          recordedItemStatuses = this.parseRecordedItemStatuses(summaryPayload);
          // Under childOperationsDepth the payload is the FULL result written
          // by the configured serdes, which need not be JSON (compressed,
          // encrypted, or a pointer to external storage). JSON.parse then
          // finds neither field, so the payload is read back through that
          // serdes. A payload that is already a JSON batch record (an empty
          // batch, or one whose fields failed validation) is not read again.
          if (
            recordedCompletionReason === undefined &&
            recordedItemStatuses === undefined &&
            config.serdes &&
            !this.isJsonBatchRecord(summaryPayload)
          ) {
            const recorded = await this.deserializeRecordedResult(
              config.serdes,
              summaryPayload,
              entityId,
              executionContext.durableExecutionArn,
            );
            if (recorded) {
              recordedCompletionReason = recorded.completionReason;
              recordedItemStatuses = recorded.itemStatuses;
            }
          }
          log("📊", "Recovered completion reason from summary:", {
            recordedCompletionReason,
            hasRecordedItemStatuses: recordedItemStatuses !== undefined,
          });
        }
      }

      // Always reconstruct from child checkpoints when we have the context to
      // do so. Deriving from checkpoints — rather than falling back to
      // concurrent execution while the context is in ReplaySucceededContext
      // mode — is what prevents the replay hang: in that mode a non-terminal
      // child yields a never-resolving promise, so any batch with a live
      // in-flight item could never settle. The fallback below only applies
      // when there is no context to reconstruct from (which does not happen for
      // map/parallel).
      if (entityId && executionContext) {
        return await this.replayItems(
          items,
          executor,
          parentContext,
          config,
          recordedCompletionReason,
          recordedItemStatuses,
          executionContext,
          entityId,
        );
      } else {
        log(
          "⚠️",
          "No entity id or execution context found, falling back to concurrent execution",
        );
      }
    }

    // First-time execution or fallback: use normal concurrent execution logic
    return await this.executeItemsConcurrently(
      items,
      executor,
      parentContext,
      config,
      entityId,
      executionContext,
    );
  }

  /**
   * Extracts a recorded `completionReason` from a checkpointed batch summary.
   *
   * The summary is stored as a raw JSON string (written by the composed summary
   * generator), so it is parsed directly rather than routed through a
   * BatchResult serdes. Returns `undefined` when the payload is missing,
   * unparseable, or does not carry a string `completionReason` (e.g. an old
   * checkpoint written by a pre-fix custom generator that returned a free-form
   * string) — in that case replayItems re-infers the reason from the
   * reconstructed items.
   */
  private parseRecordedCompletionReason(
    summaryPayload: unknown,
  ): CompletionReason | undefined {
    if (typeof summaryPayload !== "string") {
      return undefined;
    }
    try {
      const parsed = JSON.parse(summaryPayload);
      if (parsed && typeof parsed === "object") {
        const reason = (parsed as Record<string, unknown>).completionReason;
        // Only trust a recognised CompletionReason. An unknown/arbitrary value
        // (malformed or hand-authored summary) is ignored so it cannot leak
        // into BatchResult.completionReason; replayItems re-infers instead.
        // hasOwnProperty (not `in`) so inherited keys like "constructor" or
        // "toString" from a crafted summary are not treated as valid.
        if (
          typeof reason === "string" &&
          Object.hasOwn(VALID_COMPLETION_REASONS, reason)
        ) {
          return reason as CompletionReason;
        }
      }
    } catch {
      // Unparseable summary (e.g. a legacy free-form custom-generator string):
      // fall through and let replayItems re-infer from child checkpoints.
      log("⚠️", "Could not parse batch summary for completion reason");
    }
    return undefined;
  }

  /**
   * Extracts the recorded per-item completion markers from a checkpointed batch
   * payload. One character per item in index order (`S`/`F`/`-`).
   *
   * Two payload shapes are recognised, because ReplayChildren is reached two
   * ways:
   *
   *  - The summary written when the result exceeded the checkpoint size limit,
   *    which carries `itemStatuses` directly.
   *  - The FULL serialized BatchResult written when `childOperationsDepth` opts
   *    a context into child preservation. That path sets ReplayChildren while
   *    checkpointing the whole result, so the summary generator never runs and
   *    there is no `itemStatuses` — but the payload already contains
   *    `all: [{ index, status }]`, which carries the same information.
   *
   * Validated as strictly as `parseRecordedCompletionReason`: legacy checkpoints
   * can carry arbitrary JSON (including free-form strings from pre-fix custom
   * generators), and the consequence here is terminality decisions rather than a
   * display field. `Object.hasOwn` keeps inherited keys like `constructor` out,
   * and the marker alphabet is checked so a crafted value cannot be read as
   * terminality.
   *
   * Returns undefined when the payload is absent, unparseable, or carries
   * neither shape — in which case replay falls back to probing.
   */
  private parseRecordedItemStatuses(
    summaryPayload: unknown,
  ): string | undefined {
    if (typeof summaryPayload !== "string") {
      return undefined;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(summaryPayload);
    } catch {
      // Unparseable payload; fall through to probing.
      return undefined;
    }
    if (!parsed || typeof parsed !== "object") {
      return undefined;
    }
    const record = parsed as Record<string, unknown>;

    // Shape 1: the summary envelope's encoded markers.
    if (Object.hasOwn(record, "itemStatuses")) {
      const statuses = record.itemStatuses;
      if (
        typeof statuses === "string" &&
        statuses.length > 0 &&
        /^[SF-]+$/.test(statuses)
      ) {
        return statuses;
      }
      return undefined;
    }

    // Shape 2: a full BatchResult payload (childOperationsDepth path).
    if (Object.hasOwn(record, "all") && Array.isArray(record.all)) {
      return this.encodeStatusesFromBatchItems(record.all);
    }

    return undefined;
  }

  /**
   * Whether the payload is a JSON object with a field the SDK writes for a
   * batch: the summary's `completionReason` or `itemStatuses`, or a full
   * result's `all`. Such a payload was not written by a non-JSON serdes.
   */
  private isJsonBatchRecord(payload: string): boolean {
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return false;
    }
    return (
      !!parsed &&
      typeof parsed === "object" &&
      (Object.hasOwn(parsed, "completionReason") ||
        Object.hasOwn(parsed, "itemStatuses") ||
        Object.hasOwn(parsed, "all"))
    );
  }

  /**
   * Reads the completion reason and per-item markers from a full BatchResult
   * that the configured batch serdes wrote. Returns undefined when the serdes
   * cannot read the payload or it holds no non-empty `all` array (for example
   * a legacy free-form summary), so replay falls back as before.
   */
  private async deserializeRecordedResult<R>(
    serdes: Serdes<BatchResult<R>>,
    payload: string,
    entityId: string,
    durableExecutionArn: string,
  ): Promise<
    | {
        completionReason: CompletionReason | undefined;
        itemStatuses: string | undefined;
      }
    | undefined
  > {
    let value: unknown;
    try {
      value = await serdes.deserialize(payload, {
        entityId,
        durableExecutionArn,
      });
    } catch {
      log("⚠️", "Could not deserialize batch result for completion reason");
      return undefined;
    }
    if (!value || typeof value !== "object") {
      return undefined;
    }
    const record = value as { all?: unknown; completionReason?: unknown };
    // An empty `all` is not trusted. A serdes built on restoreBatchResult
    // returns an empty ALL_COMPLETED result for a payload it does not
    // recognise, such as a custom summary. A batch with no started item
    // re-infers the same reason anyway.
    if (!Array.isArray(record.all) || record.all.length === 0) {
      return undefined;
    }
    const reason = record.completionReason;
    return {
      completionReason:
        typeof reason === "string" &&
        Object.hasOwn(VALID_COMPLETION_REASONS, reason)
          ? (reason as CompletionReason)
          : undefined,
      itemStatuses: this.encodeStatusesFromBatchItems(record.all),
    };
  }

  /**
   * Derives the per-item markers from a checkpointed `all` array, so the
   * `childOperationsDepth` path (which checkpoints the full result and therefore
   * has no summary envelope) gets the same treatment as a summarized batch.
   */
  private encodeStatusesFromBatchItems(items: unknown[]): string | undefined {
    let maxIndex = -1;
    for (const entry of items) {
      if (!entry || typeof entry !== "object") {
        continue;
      }
      const index = (entry as Record<string, unknown>).index;
      if (typeof index === "number" && index > maxIndex) {
        maxIndex = index;
      }
    }
    if (maxIndex < 0) {
      return undefined;
    }

    const encoded = new Array<string>(maxIndex + 1).fill("-");
    for (const entry of items) {
      if (!entry || typeof entry !== "object") {
        continue;
      }
      const item = entry as Record<string, unknown>;
      if (typeof item.index !== "number") {
        continue;
      }
      if (item.status === BatchItemStatus.SUCCEEDED) {
        encoded[item.index] = "S";
      } else if (item.status === BatchItemStatus.FAILED) {
        encoded[item.index] = "F";
      }
    }
    return encoded.join("");
  }

  /**
   * Used for summaries written before per-item statuses were recorded, and for
   * the resume path of a FLAT batch: a FLAT item has no context record, so its
   * own operations are the only evidence that an earlier invocation finished
   * it.
   *
   * A virtual (FLAT) item has no context checkpoint, so its operations are
   * probed directly. Probing only the first operation would be unsound: an item
   * that was still in flight can have a SUCCEEDED first operation and would be
   * misread as finished. Every recorded operation is therefore walked, and the
   * item counts as finished only if all of them are terminal.
   *
   * Step ids come from a per-context counter starting at 1 and increasing by one
   * per operation, so the recorded ids are contiguous and the walk stops at the
   * first gap.
   *
   * Residual limitation, unavoidable without recorded statuses: an item whose
   * body creates no durable operation leaves nothing to probe and is
   * indistinguishable from one that never started, so it reads as unfinished and
   * is not rebuilt.
   */
  private isVirtualItemTerminalByProbe(
    executionContext: ExecutionContext,
    childEntityId: string,
    isFinal: (op: Operation) => boolean = isFinalForReplay,
  ): boolean {
    let found = false;
    for (let opIndex = 1; ; opIndex++) {
      const op = executionContext.getStepData(`${childEntityId}-${opIndex}`);
      if (!op) {
        break;
      }
      found = true;
      if (!isFinal(op)) {
        return false;
      }
    }
    return found;
  }

  private async replayItems<T, R>(
    items: ConcurrentExecutionItem<T>[],
    executor: ConcurrentExecutor<T, R, Logger>,
    parentContext: DurableContext<Logger>,
    config: ConcurrencyConfig<R>,
    recordedCompletionReason: CompletionReason | undefined,
    recordedItemStatuses: string | undefined,
    executionContext: ExecutionContext,
    parentEntityId: string,
  ): Promise<BatchResult<R>> {
    const resultItems: Array<BatchItem<R>> = [];

    log("🔄", `Replaying ${items.length} items from child checkpoints`, {
      recordedCompletionReason,
    });

    let stepCounter = 0;

    // Reconstruct the completed items from the child checkpoints. Items are
    // started in strict index order (tryStartNext), so each item at position
    // `stepCounter` maps to the child entity `${parent}-{n}`. A child that
    // finished has a terminal checkpoint (its result/error is returned from
    // cache); any non-terminal child (in flight at suspension, or never
    // started) is skipped. The recorded completionReason carries the batch
    // outcome, so the started set does not need to be persisted or rebuilt.
    for (const item of items) {
      const childEntityId = `${parentEntityId}-${stepCounter + 1}`;
      const childStepData = executionContext.getStepData(childEntityId);

      // Terminality is resolved in order of authority:
      //
      //  1. The per-item statuses recorded on the batch payload, AND any context
      //     record the item has, which must agree. The statuses are by
      //     construction what the live BatchResult contained, which is what
      //     replay has to reproduce, so a "-" marker overrides even a terminal
      //     context record: a child that settles after the batch completed early
      //     has a terminal record but was never part of the live result, and
      //     rebuilding it would add an item the live run never reported.
      //
      //     The agreement requirement is not symmetric with that, deliberately.
      //     The two directions fail very differently:
      //
      //       - marker says unfinished, record says terminal -> skip. Benign: the
      //         item is left out of the rebuild, which is what the live result
      //         did.
      //       - marker says terminal, record says unfinished -> re-driving would
      //         HANG. In ReplaySucceededContext, runInChildContext goes through
      //         checkForNonResolvingPromise, which returns a never-resolving
      //         promise when the pending step id has a non-terminal checkpoint.
      //         replayItems awaits it, the reconstruction never settles, the
      //         invocation times out and retries into the same state (issue
      //         #751).
      //
      //     So a terminal marker is only honoured when the checkpoints do not
      //     contradict it. FLAT items have no context record at all, so this
      //     costs them nothing.
      //
      //     Recording the statuses is what makes the two cases no probe can
      //     settle decidable: a multi-operation item that was mid-flight (its
      //     first operation can be SUCCEEDED while the item never finished), and
      //     an item whose body creates no durable operation and so leaves no
      //     trace at all.
      //
      //  2. The item's own CONTEXT checkpoint, for payloads with no recorded
      //     statuses. NESTED items have one; virtual (FLAT) items never do, which
      //     is the original bug — the probe below found nothing for every item,
      //     all were skipped, and the rebuilt batch came back EMPTY even though
      //     they had all succeeded.
      //
      //  3. Probing the item's operations, for payloads predating the recorded
      //     statuses. See isVirtualItemTerminalByProbe for its limits.
      //
      // Only terminality is decided here. An item's SUCCEEDED/FAILED outcome
      // comes from re-driving it below.
      const childRecordIsTerminal =
        !childStepData ||
        childStepData.Status === OperationStatus.SUCCEEDED ||
        childStepData.Status === OperationStatus.FAILED;

      let isTerminal: boolean;
      if (recordedItemStatuses !== undefined) {
        const marker = recordedItemStatuses[item.index];
        isTerminal =
          (marker === "S" || marker === "F") && childRecordIsTerminal;
      } else if (childStepData) {
        isTerminal =
          childStepData.Status === OperationStatus.SUCCEEDED ||
          childStepData.Status === OperationStatus.FAILED;
      } else {
        isTerminal = this.isVirtualItemTerminalByProbe(
          executionContext,
          childEntityId,
        );
      }

      if (isTerminal) {
        // Terminal child: re-drive runInChildContext so it returns the cached
        // checkpointed result (it is not re-executed) and consumes its step id.
        try {
          const result = await parentContext.runInChildContext(
            item.name || item.id,
            (childContext) => executor(item, childContext),
            {
              subType: config.iterationSubType,
              serdes: config.itemSerdes,
              virtualContext: config.nesting === NestingType.FLAT,
            },
          );

          resultItems.push({
            result,
            index: item.index,
            status: BatchItemStatus.SUCCEEDED,
          });

          log("✅", `Replayed ${this.operationName} item:`, {
            index: item.index,
            itemId: item.id,
          });
        } catch (error) {
          const err =
            error instanceof ChildContextError
              ? error
              : new ChildContextError(
                  error instanceof Error ? error.message : String(error),
                  error instanceof Error ? error : undefined,
                );
          resultItems.push({
            error: err,
            index: item.index,
            status: BatchItemStatus.FAILED,
          });

          log("❌", `Replay failed for ${this.operationName} item:`, {
            index: item.index,
            itemId: item.id,
            error: err.message,
          });
        }
        stepCounter++;
      } else {
        // Non-terminal child at suspension (in flight, or never started). It is
        // NOT re-executed and NOT added to the reconstructed result. Its step
        // is skipped on THIS context so the next terminal item's
        // runInChildContext peeks its own step rather than this pending one —
        // this is what keeps replay from hanging on the non-resolving-promise
        // gate (issue #751). In-flight items are intentionally not rebuilt as
        // STARTED placeholders: summarized replay reports the completed items,
        // and the recorded completionReason is used for the batch outcome.
        this.skipReplayStep(parentContext);
        stepCounter++;

        log("⏭️", `Skipping non-terminal item during replay:`, {
          index: item.index,
          itemId: item.id,
          childEntityId,
        });
      }
    }

    const successCount = resultItems.filter(
      (item) => item.status === BatchItemStatus.SUCCEEDED,
    ).length;
    const failureCount = resultItems.filter(
      (item) => item.status === BatchItemStatus.FAILED,
    ).length;
    const completedCount = successCount + failureCount;

    log("🎉", `${this.operationName} replay completed:`, {
      successCount,
      failureCount,
      startedCount: resultItems.filter(
        (item) => item.status === BatchItemStatus.STARTED,
      ).length,
      totalCount: resultItems.length,
    });

    // Prefer the completion reason the live run recorded. Re-inferring it here
    // would re-invoke a custom shouldComplete predicate against the
    // reconstructed set, which is not guaranteed to match the live decision.
    // Only fall back to inference for legacy/malformed summaries that carry no
    // recorded reason.
    let completionReason = recordedCompletionReason;
    if (completionReason === undefined) {
      const statusByIndex = new Map<number, BatchItemStatus>();
      for (const r of resultItems) {
        statusByIndex.set(r.index, r.status);
      }
      const itemStatuses: CompletionItemStatus[] = items.map((item) => ({
        index: item.index,
        name: item.name,
        status: statusByIndex.get(item.index),
      }));
      completionReason = this.getCompletionReason(
        failureCount,
        successCount,
        completedCount,
        items,
        config,
        itemStatuses,
      );
    }

    return new BatchResultImpl(resultItems, completionReason);
  }

  /**
   * Runs the items and decides when the batch completes.
   *
   * A batch can resume after an earlier invocation ended between the item
   * checkpoints and the batch checkpoint. Then several items already have a
   * terminal record. Most of them finished before that invocation's
   * completion decision. Up to maxConcurrency - 1 of them can be racers: items
   * that recorded their outcome after the decision but before the batch
   * context finished, which the live result reported STARTED (issue #967). On
   * resume, the recorded items settle again in index order, not in their
   * original order. So an early recorded success could reach minSuccessful
   * before another recorded item settles, and that item would be reported
   * STARTED.
   *
   * So while any recorded item has not settled, the controller does not
   * resolve. During that time it starts items only up to the last recorded
   * index, because each recorded item needs its own start to get its id. It
   * starts no later item, because the original invocation may have stopped
   * before it.
   *
   * The built-in rules stay met once they are met, because the counts only
   * grow. So for them the controller decides on the full set, once every
   * recorded item has settled. A custom shouldComplete predicate need not stay
   * met. So the controller keeps the first complete decision the predicate
   * returns while recorded items settle, and resolves with it. Once every
   * recorded item has settled, the controller evaluates completion before it
   * starts later items.
   *
   * A gap item is an item below the last recorded index that has no terminal
   * record. Once the outcome is known while recorded items settle, the
   * controller reserves a gap item's child id without running it, so its code
   * does not run again for a result the batch will not use.
   *
   * So every recorded outcome is kept. For the built-in rules, and for a
   * predicate that stays complete once it is complete as the counts grow, no
   * item starts that the completion rule would not start. Other predicates can
   * decide differently on resume, because the original settle order is not
   * recorded, and the resumed order can differ: a cached failure settles
   * faster than a cached success. For example, `successCount === 1 &&
   * failureCount === 0` can see (0, 1) and then (1, 1) on resume, and never
   * complete.
   *
   * A FLAT item has no context record. Its terminal state comes from its own
   * operations, walked by step id from 1 until the first missing id: an item
   * whose recorded operations are all final counts as recorded. This has
   * limits:
   *
   *  - An item that was still running, with its recorded operations final,
   *    also counts as recorded. It runs again and finishes its remaining
   *    operations, even when the outcome is already decided, so early
   *    completion waits for it and its final outcome can change
   *    completionReason or hasFailure.
   *  - An item whose body creates no durable operation leaves nothing to
   *    probe, so it is not recorded.
   *  - A virtual context inside the item (a FLAT map or parallel, or a
   *    virtual child context) writes no record at its own id, so the walk
   *    stops there. An item whose first operation is such a context is not
   *    recorded. Operations with explicit ids are not walked.
   */
  private async executeItemsConcurrently<T, R>(
    items: ConcurrentExecutionItem<T>[],
    executor: ConcurrentExecutor<T, R, Logger>,
    parentContext: DurableContext<Logger>,
    config: ConcurrencyConfig<R>,
    batchEntityId?: string,
    executionContext?: ExecutionContext,
  ): Promise<BatchResult<R>> {
    const maxConcurrency = config.maxConcurrency || Infinity;
    const resultItems: Array<BatchItem<R> | undefined> = new Array(
      items.length,
    );
    const startedItems = new Set<number>();

    let activeCount = 0;
    let currentIndex = 0;
    let completedCount = 0;
    let successCount = 0;
    let failureCount = 0;

    // Items that already have a recorded outcome from an earlier invocation.
    // Items start in index order, so item i is the child entity
    // `${batchEntityId}-${i + 1}`, as in replayItems. A NESTED item has its own
    // context record. A FLAT item has no context record, so its own operations
    // are probed instead. An item with no recorded operation is left out: it
    // never started, or its body created no durable operation and so left no
    // trace.
    const recordedTerminal = new Set<number>();
    let lastRecorded = -1;
    if (batchEntityId !== undefined && executionContext !== undefined) {
      const flat = config.nesting === NestingType.FLAT;
      for (let i = 0; i < items.length; i++) {
        const childEntityId = `${batchEntityId}-${i + 1}`;
        let recorded: boolean;
        if (flat) {
          recorded = this.isVirtualItemTerminalByProbe(
            executionContext,
            childEntityId,
            isFinalForResume,
          );
        } else {
          const status = executionContext.getStepData(childEntityId)?.Status;
          recorded =
            status === OperationStatus.SUCCEEDED ||
            status === OperationStatus.FAILED;
        }
        if (recorded) {
          recordedTerminal.add(i);
          lastRecorded = i;
        }
      }
    }
    // The recorded items that have not settled yet.
    let unsettledRecorded = recordedTerminal.size;
    const reconciling = (): boolean => unsettledRecorded > 0;
    // The first complete decision of a custom shouldComplete predicate while
    // recorded items settle. See the doc comment above.
    let latchedReason: CompletionReason | undefined;
    // Set when the batch resolves. Items still running settle later. They must
    // not start more items, because the batch has already returned.
    let resolved = false;
    // Whether the batch's outcome is already decided while recorded items
    // settle. The built-in rules stay met once met. A custom predicate counts
    // only once its decision is latched. Defined after isComplete and
    // shouldContinue, which it calls.
    let outcomeKnown = (): boolean => false;

    log("🚀", `Starting ${this.operationName} with concurrency control:`, {
      itemCount: items.length,
      maxConcurrency,
    });

    return new Promise<BatchResult<R>>((resolve) => {
      // Snapshot of every item/branch ordered by original index, so a custom
      // predicate can reason about which specific items finished (not just how
      // many). Only built when a shouldComplete predicate is configured.
      const buildItemStatuses = (): CompletionItemStatus[] =>
        items.map((item) => ({
          index: item.index,
          name: item.name,
          status: resultItems[item.index]?.status,
        }));

      // The predicate runs about three times per item. Building the N-item
      // snapshot on every call made a large batch O(N^2), even for a
      // predicate that reads only the counts. So the snapshot is built on the
      // first read of `items` and cached for that call.
      const buildCompletionStatus = (): CompletionStatus => {
        let itemStatuses: CompletionItemStatus[] | undefined;
        return {
          successCount,
          failureCount,
          completedCount,
          totalCount: items.length,
          get items(): readonly CompletionItemStatus[] {
            itemStatuses ??= buildItemStatuses();
            return itemStatuses;
          },
        };
      };

      const shouldContinue = (): boolean => {
        const completion = config.completionConfig;
        if (!completion) return failureCount === 0;

        // A custom predicate fully owns the "keep going?" decision: stop
        // starting new items as soon as it signals completion.
        if (completion.shouldComplete) {
          return !completion.shouldComplete(buildCompletionStatus()).complete;
        }

        // Default to fail-fast when no completion criteria are defined
        const hasAnyCompletionCriteria = Object.values(completion).some(
          (value) => value !== undefined,
        );
        if (!hasAnyCompletionCriteria) {
          return failureCount === 0;
        }

        if (
          completion.toleratedFailureCount !== undefined &&
          failureCount > completion.toleratedFailureCount
        )
          return false;

        if (
          completion.toleratedFailurePercentage !== undefined &&
          exceedsFailurePercentage(
            failureCount,
            items.length,
            completion.toleratedFailurePercentage,
          )
        )
          return false;

        return true;
      };

      const isComplete = (): boolean => {
        // Always complete when all items are done (matches BatchResult inference)
        if (completedCount === items.length) {
          return true;
        }

        const completion = config.completionConfig;

        // A custom predicate takes precedence over minSuccessful.
        if (completion?.shouldComplete) {
          return completion.shouldComplete(buildCompletionStatus()).complete;
        }

        if (
          completion?.minSuccessful !== undefined &&
          successCount >= completion.minSuccessful
        ) {
          return true;
        }

        return false;
      };

      const getCompletionReason = (failureCount: number): CompletionReason => {
        return this.getCompletionReason(
          failureCount,
          successCount,
          completedCount,
          items,
          config,
          buildItemStatuses(),
        );
      };

      outcomeKnown = (): boolean =>
        latchedReason !== undefined ||
        (!config.completionConfig?.shouldComplete &&
          (isComplete() || !shouldContinue()));

      const tryStartNext = (): void => {
        while (
          activeCount < maxConcurrency &&
          currentIndex < items.length &&
          (reconciling() ? currentIndex <= lastRecorded : shouldContinue())
        ) {
          const index = currentIndex++;
          // The loop runs only while currentIndex < items.length.
          const item = items[index] as ConcurrentExecutionItem<T>;

          // A gap item has no terminal record, so it was still running when
          // the earlier invocation ended. Once the outcome is already known,
          // starting it would run its code again although the batch will not
          // use it. So its child id is reserved without running it. It stays
          // out of the result, as in replayItems.
          if (reconciling() && !recordedTerminal.has(index) && outcomeKnown()) {
            this.skipReplayStep(parentContext);
            log("⏭", `Skipping unfinished ${this.operationName} item:`, {
              index,
              itemId: item.id,
            });
            continue;
          }

          startedItems.add(index);
          activeCount++;

          // Set STARTED status immediately in result array
          resultItems[index] = { index, status: BatchItemStatus.STARTED };

          log("▶️", `Starting ${this.operationName} item:`, {
            index,
            itemId: item.id,
            itemName: item.name,
          });

          parentContext
            .runInChildContext(
              item.name || item.id,
              (childContext) => executor(item, childContext),
              {
                subType: config.iterationSubType,
                serdes: config.itemSerdes,
                virtualContext: config.nesting === NestingType.FLAT,
              },
            )
            .then(
              (result) => {
                resultItems[index] = {
                  result,
                  index,
                  status: BatchItemStatus.SUCCEEDED,
                };
                successCount++;
                log("✅", `${this.operationName} item completed:`, {
                  index,
                  itemId: item.id,
                  itemName: item.name,
                });
                onComplete(index);
              },
              (error) => {
                const err =
                  error instanceof ChildContextError
                    ? error
                    : new ChildContextError(
                        error instanceof Error ? error.message : String(error),
                        error instanceof Error ? error : undefined,
                      );
                resultItems[index] = {
                  error: err,
                  index,
                  status: BatchItemStatus.FAILED,
                };
                failureCount++;
                log("❌", `${this.operationName} item failed:`, {
                  index,
                  itemId: item.id,
                  itemName: item.name,
                  error: err.message,
                });
                onComplete(index);
              },
            );
        }
      };

      const onComplete = (index: number): void => {
        activeCount--;
        completedCount++;
        if (recordedTerminal.has(index)) {
          unsettledRecorded--;
        }
        if (resolved) {
          return;
        }

        if (reconciling()) {
          if (
            latchedReason === undefined &&
            config.completionConfig?.shouldComplete &&
            isComplete()
          ) {
            latchedReason = getCompletionReason(failureCount);
          }
          tryStartNext();
          return;
        }

        if (latchedReason !== undefined || isComplete() || !shouldContinue()) {
          resolved = true;
          // Convert sparse array to dense array - items are already in correct order by index
          // Include all items that were started (have a value in resultItems)
          // Create shallow copy to prevent mutations from affecting the returned result
          const finalBatchItems: BatchItem<R>[] = [];
          for (let i = 0; i < resultItems.length; i++) {
            const item = resultItems[i];
            if (item !== undefined) {
              finalBatchItems.push({ ...item });
            }
          }

          log("🎉", `${this.operationName} completed:`, {
            successCount,
            failureCount,
            startedCount: finalBatchItems.filter(
              (item) => item.status === BatchItemStatus.STARTED,
            ).length,
            totalCount: finalBatchItems.length,
          });

          const result = new BatchResultImpl(
            finalBatchItems,
            latchedReason ?? getCompletionReason(failureCount),
          );
          resolve(result);
        } else {
          tryStartNext();
        }
      };

      if (items.length === 0) {
        log("🎉", `${this.operationName} completed with no items`);
        resolve(new BatchResultImpl([], getCompletionReason(0)));
      } else {
        tryStartNext();
        // A custom shouldComplete predicate can signal completion before any
        // item is started (e.g. it returns true at zero progress). In that
        // case no item will ever call onComplete, so resolve here to avoid
        // hanging forever.
        if (activeCount === 0 && completedCount === 0) {
          resolve(new BatchResultImpl([], getCompletionReason(0)));
        }
      }
    });
  }
}

export const createConcurrentExecutionHandler = <Logger extends DurableLogger>(
  context: ExecutionContext,
  runInChildContext: DurableContext<Logger>["runInChildContext"],
) => {
  return <TItem, TResult>(
    nameOrItems: string | undefined | ConcurrentExecutionItem<TItem>[],
    itemsOrExecutor?:
      | ConcurrentExecutionItem<TItem>[]
      | ConcurrentExecutor<TItem, TResult, Logger>,
    executorOrConfig?:
      | ConcurrentExecutor<TItem, TResult, Logger>
      | ConcurrencyConfig<TResult>,
    maybeConfig?: ConcurrencyConfig<TResult>,
  ): DurablePromise<BatchResult<TResult>> => {
    // Phase 1: Start execution immediately
    const phase1Promise = (async (): Promise<BatchResult<TResult>> => {
      let name: string | undefined;
      let items: ConcurrentExecutionItem<TItem>[];
      let executor: ConcurrentExecutor<TItem, TResult, Logger>;
      let config: ConcurrencyConfig<TResult> | undefined;

      if (typeof nameOrItems === "string" || nameOrItems === undefined) {
        name = nameOrItems;
        items = itemsOrExecutor as ConcurrentExecutionItem<TItem>[];
        executor = executorOrConfig as ConcurrentExecutor<
          TItem,
          TResult,
          Logger
        >;
        config = maybeConfig;
      } else {
        items = nameOrItems;
        executor = itemsOrExecutor as ConcurrentExecutor<
          TItem,
          TResult,
          Logger
        >;
        config = executorOrConfig as ConcurrencyConfig<TResult>;
      }

      log("🔄", "Starting concurrent execution:", {
        name,
        itemCount: items.length,
        maxConcurrency: config?.maxConcurrency,
      });

      if (!Array.isArray(items)) {
        throw new TypeError("Concurrent execution requires an array of items");
      }

      if (typeof executor !== "function") {
        throw new TypeError(
          "Concurrent execution requires an executor function",
        );
      }

      // Invalid maxConcurrency is a deterministic, non-retryable
      // configuration error: terminate the execution rather than throwing.
      // If it terminated, stop here with a never-resolving promise so we
      // don't proceed.
      if (
        !validateMaxConcurrency(
          config?.maxConcurrency,
          context.terminationManager,
        )
      ) {
        return new Promise<BatchResult<TResult>>(() => {});
      }

      // Mutually-exclusive completion config is a non-retryable configuration
      // error: terminate the execution rather than throwing. If it terminated,
      // stop here with a never-resolving promise so we don't proceed.
      if (
        !validateCompletionConfig(
          config?.completionConfig,
          context.terminationManager,
        )
      ) {
        return new Promise<BatchResult<TResult>>(() => {});
      }

      const executeOperation = async (
        executionContext: DurableContext<Logger>,
      ): Promise<BatchResult<TResult>> => {
        const concurrencyController = new ConcurrencyController<Logger>(
          "concurrent-execution",
        );

        // Access durableExecutionMode from the context - it's set by runInChildContext
        // based on determineChildReplayMode logic
        const durableExecutionMode = (
          executionContext as unknown as {
            durableExecutionMode: DurableExecutionMode;
          }
        ).durableExecutionMode;

        // Get the entity ID (step prefix) from the child context
        const entityId = (
          executionContext as unknown as {
            _stepPrefix?: string;
          }
        )._stepPrefix;

        log("🔄", "Concurrent execution mode:", {
          mode: durableExecutionMode,
          itemCount: items.length,
          entityId,
        });

        return await concurrencyController.executeItems(
          items,
          executor,
          executionContext,
          config || {},
          durableExecutionMode,
          entityId,
          context,
        );
      };

      const result = await runInChildContext(name, executeOperation, {
        subType: config?.topLevelSubType,
        summaryGenerator: config?.summaryGenerator,
        // Use BatchResult serdes to preserve Error types through serialization.
        serdes: config?.serdes || createBatchResultSerdes(),
      });

      // Restore BatchResult methods if the result came from deserialized data
      if (
        result &&
        typeof result === "object" &&
        "all" in result &&
        Array.isArray(result.all)
      ) {
        return restoreBatchResult<TResult>(result);
      }
      return result as BatchResult<TResult>;
    })();

    // Attach catch handler to prevent unhandled promise rejections
    // The error will still be thrown when the DurablePromise is awaited
    phase1Promise.catch(() => {});

    // Phase 2: Return DurablePromise that returns Phase 1 result when awaited
    return new DurablePromise(async () => {
      return await phase1Promise;
    });
  };
};
