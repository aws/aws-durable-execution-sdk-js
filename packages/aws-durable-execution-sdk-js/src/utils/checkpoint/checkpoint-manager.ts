import {
  type CheckpointDurableExecutionRequest,
  type OperationUpdate,
  type Operation,
  OperationStatus,
  OperationType,
  OperationAction,
} from "../../types/wire";
import type { DurableExecutionClient } from "../../types/durable-execution";
import { log } from "../logger/logger";
import { TerminationManager } from "../../termination-manager/termination-manager";
import { TerminationReason } from "../../termination-manager/types";
import { hashId } from "../step-id-utils/step-id-utils";
import { toOperationInfoMap } from "../operation/operation";
import { EventEmitter } from "events";
import {
  CheckpointUnrecoverableInvocationError,
  CheckpointUnrecoverableExecutionError,
} from "../../errors/checkpoint-errors/checkpoint-errors";
import { isNonRetryableCustomerError } from "../../errors/non-retryable-errors";
import {
  DurableExecutionClientErrorScope,
  isDurableExecutionClientError,
} from "../../errors/durable-execution-client-error/durable-execution-client-error";
import type { DurableLogger } from "../../types/durable-logger";
import type { Checkpoint, CheckpointOptions } from "./checkpoint-helper";
import {
  MAX_TIMER_DELAY_MS,
  MIN_REMAINING_TIME_TO_POLL_MS,
  INITIAL_POLL_DELAY_MS,
  POLL_INTERVAL_CEILING_MS,
  EXTENDED_POLL_INTERVAL_CEILING_MS,
  POLLS_BEFORE_EXTENDED_INTERVAL,
} from "../constants/constants";
import type {
  OperationInfo,
  OperationMetadata,
} from "../../types/operation-lifecycle";
import { OperationLifecycleState } from "../../types/operation-lifecycle-state";
import type { DurableInstrumentationPlugin } from "../../types/plugin";
import { normalizeOperations } from "../operation/normalize-operation";

export const STEP_DATA_UPDATED_EVENT = "stepDataUpdated";

const TERMINAL_STATUSES: OperationStatus[] = [
  OperationStatus.SUCCEEDED,
  OperationStatus.CANCELLED,
  OperationStatus.FAILED,
  OperationStatus.STOPPED,
  OperationStatus.TIMED_OUT,
];

interface QueuedCheckpoint {
  stepId: string;
  /**
   * Must not be mutated after enqueue: {@link QueuedCheckpoint.sizeBytes} is
   * computed from it once at enqueue time, so later mutation would let a
   * batch drift past MAX_PAYLOAD_SIZE.
   */
  data: Partial<OperationUpdate>;
  /** Approximate wire size, computed once at enqueue time. */
  sizeBytes: number;
  resolve: () => void;
  reject: (error: Error) => void;
  /**
   * Called instead of {@link QueuedCheckpoint.resolve} when the manager gives up on this
   * update, either by clearing the queue or by abandoning the batch it was sent in.
   *
   * Only {@link CheckpointManager.checkpointExecutionResult} sets it. Every other caller is
   * left unresolved on those paths, so that the termination decides the invocation.
   */
  onAbandon?: () => void;
}

/**
 * Whether an update reached the service.
 *
 * `"sent"` means the service accepted it. `"abandoned"` means the manager could not send it
 * and will not retry it in this invocation.
 */
export type CheckpointOutcome = "sent" | "abandoned";

export class CheckpointManager implements Checkpoint {
  private queue: QueuedCheckpoint[] = [];
  private isProcessing = false;
  private currentTaskToken: string;
  private forceCheckpointPromises: Array<{
    resolve: () => void;
    reject: (error: Error) => void;
  }> = [];
  private queueCompletionResolver: (() => void) | null = null;
  private readonly MAX_PAYLOAD_SIZE = 750 * 1024; // 750KB in bytes
  private readonly MAX_ITEMS_IN_BATCH = 250;
  private isTerminating = false;
  private disposed = false;
  /**
   * Set once the service answers a checkpoint without a token. See
   * {@link CheckpointManager.handleRevokedCheckpointToken}.
   */
  private checkpointTokenRevoked = false;

  // Operation lifecycle tracking
  private operations = new Map<string, OperationInfo>();
  // Reverse index: hashed step ID → original operations-map key. Keeps
  // resolveWaitingOperation O(1) instead of hashing every tracked operation.
  private hashedIdIndex = new Map<string, string>();
  // shouldTerminate runs on every lifecycle change. COMPLETED entries stay in the map for their
  // metadata, so scanning the map would cost O(N) per change and O(N^2) per invocation. These
  // track the only states it reads.
  private executingCount = 0;
  private waitingOps = new Set<OperationInfo>();
  // The cached stepData entry as it was when the RETRY request went out. A RETRY response
  // can omit the step or put it on a later page, leaving the previous attempt's READY
  // behind. Comparing identity tells that stale entry apart from one the response replaced.
  private retryWaitBaselines = new WeakMap<
    OperationInfo,
    { stepData: Operation | undefined }
  >();

  // Termination check scheduled for the next event-loop turn
  private terminationImmediate: NodeJS.Immediate | null = null;
  private terminationReason: TerminationReason | null = null;

  constructor(
    private durableExecutionArn: string,
    private stepData: Record<string, Operation>,
    private storage: DurableExecutionClient,
    private terminationManager: TerminationManager,
    initialTaskToken: string,
    private stepDataEmitter: EventEmitter,
    private logger: DurableLogger,
    private finishedAncestors: Set<string>,
    private plugin: DurableInstrumentationPlugin,
    private requestId: string,
    /**
     * How much longer the current invocation may run, in milliseconds.
     *
     * Deliberately a plain function rather than an invocation context: the caller supplies
     * `() => context.getRemainingTimeInMillis()`, and where no deadline is known,
     * `() => Infinity`. Nothing below this constructor needs the platform type to answer it.
     */
    private getRemainingTimeMs: () => number,
  ) {
    this.currentTaskToken = initialTaskToken;
  }

  setTerminating(): void {
    this.isTerminating = true;
    log("🛑", "Checkpoint manager marked as terminating");
  }

  /**
   * Whether the service has withdrawn this invocation's checkpoint token. Once it has, the
   * invocation can record nothing further, including its own result. See
   * {@link CheckpointManager.handleRevokedCheckpointToken}.
   */
  isCheckpointTokenRevoked(): boolean {
    return this.checkpointTokenRevoked;
  }

  /**
   * Clears currently armed timers and closes checkpoint admission.
   *
   * An already in-flight checkpoint retains its completion behavior. Its continuation can
   * still rearm a poll timer in forceRefreshAndCheckStatus. That pre-existing timer race is
   * outside this checkpoint admission fix; processQueue prevents subsequent dispatch and
   * checkAndTerminate prevents termination timers after disposal.
   *
   * Timers outlive the invocation that armed them. Nothing else clears them on the normal
   * path: cleanupAllOperations is only reached through executeTermination, and
   * setTerminating merely sets a flag, so a handler that completes without suspending
   * returns with its poll timers still pending. In a reused execution environment those
   * fire during a later invocation and checkpoint against a task token that has since been
   * replaced. Bounding timers by the reported deadline narrows this but cannot close it: a
   * timer armed for five minutes is legitimate right up until the handler returns after ten
   * seconds, and where no deadline is reported a timer can be armed for as long as
   * MAX_TIMER_DELAY_MS allows.
   *
   * Deliberately per-manager rather than a module-level "current invocation" marker. A
   * process-wide marker identifies the newest invocation rather than a particular execution,
   * and executions already run concurrently in one process -- the local test runner's factory
   * creates nested runners for exactly that. Such a marker would make an earlier execution's
   * manager stale, silently stopping its polling while leaving its operations awaited and
   * unresolved. State on the manager cannot conflate two executions, because each invocation
   * has its own.
   *
   * Idempotent.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    // Close admission while processQueue abandons queued work after any active batch.
    this.setTerminating();

    if (this.terminationImmediate) {
      clearImmediate(this.terminationImmediate);
      this.terminationImmediate = null;
      this.terminationReason = null;
    }

    this.cleanupAllOperations();
    log("🧹", "Checkpoint manager disposed");
  }

  /**
   * Mark an ancestor as finished (for run-in-child-context operations)
   */
  markAncestorFinished(stepId: string): void {
    this.finishedAncestors.add(stepId);
  }

  /**
   * Extract parent ID from hierarchical stepId (e.g., "1-2-3" -\> "1-2")
   */
  private getParentId(stepId: string): string | undefined {
    const lastDashIndex = stepId.lastIndexOf("-");
    return lastDashIndex > 0 ? stepId.substring(0, lastDashIndex) : undefined;
  }

  /**
   * Checks if any ancestor of the given stepId is finished
   * Only applies to operations that are descendants of run-in-child-context operations
   */
  hasFinishedAncestor(stepId: string): boolean {
    // Only use getParentId to avoid mixing hashed and original stepIds
    let currentParentId: string | undefined = this.getParentId(stepId);

    while (currentParentId) {
      // Check if this ancestor is finished
      if (this.finishedAncestors.has(currentParentId)) {
        return true;
      }

      // Move up to the next ancestor using hierarchical stepId
      currentParentId = this.getParentId(currentParentId);
    }
    return false;
  }

  async forceCheckpoint(): Promise<void> {
    if (this.isTerminating) {
      log("⚠️", "Force checkpoint skipped - manager is terminating or disposed");
      return new Promise(() => {}); // Never resumes work from an ended invocation
    }

    return new Promise<void>((resolve, reject) => {
      this.forceCheckpointPromises.push({ resolve, reject });

      if (!this.isProcessing) {
        setImmediate(() => {
          // processQueue catches a failed batch and terminates, so it does not reject.
          void this.processQueue();
        });
      }
    });
  }

  async waitForQueueCompletion(): Promise<void> {
    if (this.queue.length === 0 && !this.isProcessing) {
      return;
    }

    return new Promise<void>((resolve) => {
      this.queueCompletionResolver = resolve;
    });
  }

  public clearQueue(): void {
    // Silently clear queue - we're terminating so no need to reject promises
    const abandoned = this.queue;
    this.queue = [];
    this.forceCheckpointPromises = [];
    // Resolve any waiting queue completion promises since we're clearing
    this.notifyQueueCompletion();
    this.notifyAbandoned(abandoned);
  }

  /**
   * Tells the callers that asked to hear about it that their updates were never sent.
   *
   * Without this, such a caller waits for a promise nothing settles. That is the intended
   * outcome for handler code, because the termination ends the invocation instead. It is not
   * the outcome for a caller that runs after the handler has settled: nothing else will end
   * its wait, so the invocation would run until Lambda stops it.
   */
  private notifyAbandoned(items: QueuedCheckpoint[]): void {
    for (const item of items) {
      item.onAbandon?.();
    }
  }

  // Alias for backward compatibility with Checkpoint interface
  async force(): Promise<void> {
    return this.forceCheckpoint();
  }

  /**
   * Sends the execution's own terminal update and reports whether the service accepted it.
   *
   * For `withDurableExecution`'s oversized-result path, which checkpoints the handler's
   * result after the handler has returned. That caller is past the point where a termination
   * can end its wait, so it needs an answer in every case rather than a promise that another
   * path settles.
   *
   * Returns `"sent"` once the service has accepted the update. The execution is then
   * recorded as finished, whatever else has happened in this invocation, so the caller
   * reports success. A termination that arrived while the update was in flight does not
   * change that.
   *
   * Returns `"abandoned"` when the manager cannot send the update: it is already
   * terminating or disposed, the token is already withdrawn, or the queue was cleared before
   * the update went out. When terminating, the termination details are set by then, so the
   * caller decides its answer from the termination reason.
   */
  async checkpointExecutionResult(
    stepId: string,
    data: Partial<OperationUpdate>,
  ): Promise<CheckpointOutcome> {
    if (this.isTerminating || this.checkpointTokenRevoked) {
      log("⚠️", "Execution result not checkpointed - manager is inactive:", {
        stepId,
        checkpointTokenRevoked: this.checkpointTokenRevoked,
      });
      return "abandoned";
    }

    return new Promise<CheckpointOutcome>((resolve, reject) => {
      const queuedItem: QueuedCheckpoint = {
        stepId,
        data,
        sizeBytes: Buffer.byteLength(JSON.stringify({ stepId, data }), "utf8"),
        resolve: () => {
          resolve("sent");
        },
        reject: (error: Error) => {
          reject(error);
        },
        onAbandon: () => {
          log("⚠️", "Execution result was never sent:", { stepId });
          resolve("abandoned");
        },
      };

      this.queue.push(queuedItem);

      if (!this.isProcessing) {
        setImmediate(() => {
          // processQueue catches a failed batch and terminates, so it does not reject.
          void this.processQueue();
        });
      }
    });
  }

  async checkpoint(
    stepId: string,
    data: Partial<OperationUpdate>,
    options?: CheckpointOptions,
  ): Promise<void> {
    if (this.isTerminating) {
      log("⚠️", "Checkpoint skipped - manager is terminating or disposed:", {
        stepId,
      });
      return new Promise(() => {}); // Never resumes work from an ended invocation
    }

    // Check if any ancestor is finished - if so, don't queue and don't resolve
    if (this.hasFinishedAncestor(stepId)) {
      log("⚠️", "Checkpoint skipped - ancestor already finished:", { stepId });
      // A caller that does not wait keeps running, so it marks the operation itself.
      if (options?.awaited !== false) {
        this.releaseAbandonedOperation(stepId, data);
      }
      return new Promise(() => {}); // Never resolves when ancestor is finished
    }

    return new Promise<void>((resolve, reject) => {
      const queuedItem: QueuedCheckpoint = {
        stepId,
        data,
        // Same shape the previous per-batch estimation serialized (functions
        // were dropped by JSON.stringify), computed once instead of on every
        // processQueue pass. Buffer.byteLength avoids allocating an encoded
        // copy just to measure it.
        sizeBytes: Buffer.byteLength(JSON.stringify({ stepId, data }), "utf8"),
        resolve: () => {
          resolve();
        },
        reject: (error: Error) => {
          reject(error);
        },
      };

      this.queue.push(queuedItem);

      log("📥", "Checkpoint queued:", () => ({
        stepId,
        queueLength: this.queue.length,
        isProcessing: this.isProcessing,
      }));

      if (!this.isProcessing) {
        setImmediate(() => {
          // processQueue catches a failed batch and terminates, so it does not reject.
          void this.processQueue();
        });
      }
    });
  }

  private classifyCheckpointError(
    error: unknown,
  ):
    | CheckpointUnrecoverableInvocationError
    | CheckpointUnrecoverableExecutionError {
    const originalError =
      error instanceof Error ? error : new Error(String(error));

    // A transport that states its own classification is believed, so it does not have to
    // imitate the AWS SDK's error shape to be understood. Checked before the shape
    // inspection below, which only applies to transports that produce AWS-shaped errors.
    if (isDurableExecutionClientError(error)) {
      log("🔍", "Classifying checkpoint error from client-stated scope:", {
        scope: error.scope,
        errorName: error.name,
        errorMessage: error.message,
      });

      return error.scope === DurableExecutionClientErrorScope.EXECUTION
        ? new CheckpointUnrecoverableExecutionError(
            `Checkpoint failed: ${error.message}`,
            originalError,
          )
        : new CheckpointUnrecoverableInvocationError(
            `Checkpoint failed: ${error.message}`,
            originalError,
          );
    }

    // Everything below reads the AWS SDK's error shape -- HTTP status codes and Lambda
    // exception names -- and so only classifies failures from the Lambda transport. It
    // belongs in DurableExecutionApiClient, which would translate its own errors into
    // DurableExecutionClientError and leave this method with a single, neutral rule.
    // Moving it is deferred because it changes what propagates out of the Lambda client
    // (today the original AWS error is rethrown unchanged and preserved as
    // `originalError`), and misclassifying a checkpoint failure either fails an execution
    // that could have resumed or retries one that never will.
    const awsError = error as {
      name?: string;
      $metadata?: { httpStatusCode?: number };
      message?: string;
    };

    const statusCode = awsError.$metadata?.httpStatusCode;
    const errorName = awsError.name;
    const errorMessage = awsError.message || originalError.message;

    log("🔍", "Classifying checkpoint error:", {
      statusCode,
      errorName,
      errorMessage,
    });

    const is4xxStatusCode = statusCode && statusCode >= 400 && statusCode < 500;

    if (
      is4xxStatusCode &&
      errorName === "InvalidParameterValueException" &&
      errorMessage.startsWith("Invalid checkpoint token")
    ) {
      return new CheckpointUnrecoverableInvocationError(
        `Checkpoint failed: ${errorMessage}`,
        originalError,
      );
    }

    if (is4xxStatusCode && statusCode !== 429) {
      return new CheckpointUnrecoverableExecutionError(
        `Checkpoint failed: ${errorMessage}`,
        originalError,
      );
    }

    // For example: KMS errors from Lambda arrive as 502 errors. These indicate customer-caused
    // KMS key misconfiguration and should not be retried — treat as execution error.
    if (isNonRetryableCustomerError(error)) {
      return new CheckpointUnrecoverableExecutionError(
        `Checkpoint failed: ${errorMessage}`,
        originalError,
      );
    }

    return new CheckpointUnrecoverableInvocationError(
      `Checkpoint failed: ${errorMessage}`,
      originalError,
    );
  }

  private async processQueue(): Promise<void> {
    if (this.isProcessing) {
      return;
    }

    // Nothing can be sent once the token is gone, so drop whatever arrived after it was
    // withdrawn rather than making a call the service is certain to reject. Checked here
    // and not only in checkpoint(): the isTerminating flag that normally turns callers
    // away is set by the termination manager's callback, which a directly constructed
    // manager need not have wired, and forceCheckpoint() reaches processQueue without
    // enqueueing anything at all.
    // Disposal can happen after processing was scheduled or while an earlier batch was in
    // flight. Drop queued work on either path rather than sending it in a later invocation.
    if (this.checkpointTokenRevoked || this.disposed) {
      log(
        "⚠️",
        "Checkpoint skipped - checkpoint token withdrawn or manager disposed",
        {
          queueLength: this.queue.length,
        },
      );
      this.clearQueue();
      return;
    }

    const hasQueuedItems = this.queue.length > 0;
    const hasForceRequests = this.forceCheckpointPromises.length > 0;

    if (!hasQueuedItems && !hasForceRequests) {
      return;
    }

    this.isProcessing = true;

    const batch: QueuedCheckpoint[] = [];
    const baseSize = this.currentTaskToken.length + 100;
    let currentSize = baseSize;

    // Cursor-based drain: sizes were computed at enqueue time, and a single
    // slice() replaces O(n²) per-item shift().
    let consumed = 0;
    for (const nextItem of this.queue) {
      if (
        (currentSize + nextItem.sizeBytes > this.MAX_PAYLOAD_SIZE ||
          batch.length >= this.MAX_ITEMS_IN_BATCH) &&
        batch.length > 0
      ) {
        break;
      }

      batch.push(nextItem);
      currentSize += nextItem.sizeBytes;
      consumed++;
    }
    if (consumed > 0) {
      this.queue = this.queue.slice(consumed);
    }

    log("🔄", "Processing checkpoint batch:", () => ({
      batchSize: batch.length,
      remainingInQueue: this.queue.length,
      estimatedSize: currentSize,
      maxSize: this.MAX_PAYLOAD_SIZE,
    }));

    try {
      if (batch.length > 0 || this.forceCheckpointPromises.length > 0) {
        await this.processBatch(batch);
      }

      // The batch was accepted, but resolving its callers would let the handler run on past
      // the point where the service can be told anything -- the same reason the response's
      // NewExecutionState is not applied. Left unresolved, as on every other termination.
      if (this.checkpointTokenRevoked) {
        return;
      }

      // Terminated while this batch was in flight: leave its callers unresolved, as for new
      // checkpoints. A batch carrying the execution's own terminal update is the exception.
      if (
        this.isTerminating &&
        !batch.some((item) => item.data.Type === OperationType.EXECUTION)
      ) {
        return;
      }

      batch.forEach((item) => {
        item.resolve();
      });

      const forcePromises = this.forceCheckpointPromises.splice(0);
      forcePromises.forEach((promise) => {
        promise.resolve();
      });

      log("✅", "Checkpoint batch processed successfully:", {
        batchSize: batch.length,
        forceRequests: forcePromises.length,
        newTaskToken: this.currentTaskToken,
      });
    } catch (error) {
      log("❌", "Checkpoint batch failed:", {
        batchSize: batch.length,
        error,
      });

      const checkpointError = this.classifyCheckpointError(error);

      // Clear remaining queue silently - we're terminating
      this.clearQueue();

      this.terminationManager.terminate({
        reason: TerminationReason.CHECKPOINT_FAILED,
        message: checkpointError.message,
        error: checkpointError,
      });

      // This batch left the queue before it was sent, so clearQueue did not cover it.
      // Reported after the termination, so a caller that reads the termination details sees
      // them already set.
      this.notifyAbandoned(batch);
    } finally {
      this.isProcessing = false;

      if (this.queue.length > 0) {
        setImmediate(() => {
          // processQueue catches a failed batch and terminates, so it does not reject.
          void this.processQueue();
        });
      } else {
        // Queue is empty and processing is done - notify all waiting promises
        this.notifyQueueCompletion();
        // Re-evaluate termination now that the queue is empty, unless
        // a termination check is already scheduled.
        if (!this.terminationImmediate) {
          this.checkAndTerminate();
        }
      }
    }
  }

  private notifyQueueCompletion(): void {
    if (this.queueCompletionResolver) {
      this.queueCompletionResolver();
      this.queueCompletionResolver = null;
    }
  }

  private async processBatch(batch: QueuedCheckpoint[]): Promise<void> {
    const updates: OperationUpdate[] = batch.map((item) => {
      const hashedStepId = hashId(item.stepId);

      const update = {
        Type: item.data.Type || "STEP",
        Action: item.data.Action || "START",
        ...item.data,
        Id: hashedStepId,
        ...(item.data.ParentId && { ParentId: hashId(item.data.ParentId) }),
      };

      return update;
    });

    const checkpointData: CheckpointDurableExecutionRequest = {
      DurableExecutionArn: this.durableExecutionArn,
      CheckpointToken: this.currentTaskToken,
      Updates: updates,
    };

    log("⏺️", "Creating checkpoint batch:", () => ({
      batchSize: updates.length,
      checkpointToken: this.currentTaskToken,
      updates: updates.map((u) => ({
        Id: u.Id,
        Action: u.Action,
        Type: u.Type,
      })),
    }));

    // Capture the cache before this RETRY goes out. Its response may omit the step, so
    // the entry seen at wait time may still describe the previous attempt.
    for (const item of batch) {
      if (item.data.Action !== OperationAction.RETRY) continue;
      const op = this.operations.get(item.stepId);
      if (op) {
        this.retryWaitBaselines.set(op, {
          stepData: this.stepData[hashId(item.stepId)],
        });
      }
    }

    const response = await this.storage.checkpoint(checkpointData, this.logger);

    if (!response.CheckpointToken) {
      // A batch carrying the execution's own terminal update -- the oversized-result
      // EXECUTION/SUCCEED withDurableExecution sends after the handler returns -- finishes the
      // execution, so there is nothing a missing token could stop and no invocation left to
      // suspend. Returning normally resolves that checkpoint, and the invocation reports the
      // SUCCEEDED the service has already recorded. Treating it as revoked would answer
      // PENDING for a finished execution. Nothing further is sent after it; if something were,
      // the spent token is rejected as before.
      if (updates.some((update) => update.Type === OperationType.EXECUTION)) {
        log("ℹ️", "No CheckpointToken after the execution's terminal update");
        return;
      }

      this.handleRevokedCheckpointToken();
      return;
    }

    this.currentTaskToken = response.CheckpointToken;

    if (response.NewExecutionState?.Operations) {
      await this.updateStepDataFromCheckpointResponse(
        normalizeOperations(response.NewExecutionState.Operations),
      );
    }
  }

  /**
   * Ends the invocation when the service answers a checkpoint without a token.
   *
   * Each checkpoint response carries the token for the next one. A response without one
   * withdraws this invocation's ability to record anything further: the token just spent is
   * consumed, and sending it again earns `InvalidParameterValueException: Invalid checkpoint
   * token`. Before this, the manager kept the spent token and did exactly that, turning a
   * condition it could recognise into a Lambda error one call later.
   *
   * The checkpoint that prompted this response was accepted, so the updates in it are
   * durable. In-flight operations are not: they are abandoned rather than checkpointed, and
   * replay on the next invocation. That is correct for AT_LEAST_ONCE. An AT_MOST_ONCE step
   * whose START reached the last accepted checkpoint will not run again, which is what
   * AT_MOST_ONCE means.
   *
   * `NewExecutionState` from this response is deliberately not applied, and the callers of
   * the accepted batch are deliberately not resolved. Either one lets the handler run on --
   * start its next step, or reach a result -- past the point where the service can be told
   * about any of it, so that work runs for nothing and then again on the next invocation.
   * Terminating instead keeps the invocation's answer to PENDING, which is the only answer
   * left that is true.
   *
   * A batch carrying the execution's own terminal update never reaches here: see the
   * EXECUTION check in processBatch.
   */
  private handleRevokedCheckpointToken(): void {
    this.checkpointTokenRevoked = true;

    const message =
      "Checkpoint response contained no CheckpointToken: the service will accept no " +
      "further checkpoints from this invocation. Suspending; the execution continues on " +
      "the next invocation.";

    // Warned, not silent: an absent token is indistinguishable from a client that dropped
    // the field, and a suspend that leaves no trace gives nobody a way to tell which
    // happened.
    this.logger.warn(message, {
      durableExecutionArn: this.durableExecutionArn,
      requestId: this.requestId,
    });
    log("🛑", "Checkpoint token withdrawn by service - suspending invocation", {
      durableExecutionArn: this.durableExecutionArn,
    });

    // Silently, as on the checkpoint-failure path: callers awaiting a checkpoint that can
    // no longer be sent are left unresolved so the termination decides the invocation.
    this.clearQueue();

    this.terminationManager.terminate({
      reason: TerminationReason.EXECUTION_SUSPENDED_BY_SERVICE,
      message,
    });
  }

  private async updateStepDataFromCheckpointResponse(
    operations: Operation[],
  ): Promise<void> {
    log("🔄", "Updating stepData from checkpoint response:", () => ({
      operationCount: operations.length,
      operationIds: operations.map((op) => op.Id).filter(Boolean),
    }));

    const updatedOperations: Record<string, Operation> = {};

    operations.forEach((operation) => {
      if (operation.Id) {
        // Check if status changed
        const oldStatus = this.stepData[operation.Id]?.Status;
        const newStatus = operation.Status;

        this.stepData[operation.Id] = operation;

        log("📝", "Updated stepData entry:", operation);

        this.stepDataEmitter.emit(STEP_DATA_UPDATED_EVENT, operation.Id);

        // If status changed and we have a waiting promise, resolve it
        if (oldStatus !== newStatus) {
          this.resolveWaitingOperation(operation.Id);
          updatedOperations[operation.Id] = operation;
        }
      }
    });

    if (
      Object.keys(updatedOperations).length > 0 &&
      this.plugin.onOperationChange
    ) {
      await this.plugin.onOperationChange({
        executionArn: this.durableExecutionArn,
        updatedOperations: toOperationInfoMap(updatedOperations),
        operations: toOperationInfoMap(this.stepData),
      });
    }

    log("✅", "StepData update completed:", () => ({
      totalStepDataEntries: Object.keys(this.stepData).length,
    }));
  }
  private resolveWaitingOperation(hashedStepId: string): void {
    // O(1) lookup via reverse index instead of hashing every tracked operation
    const stepId = this.hashedIdIndex.get(hashedStepId);
    if (stepId === undefined) {
      return;
    }
    const op = this.operations.get(stepId);
    if (op?.resolver) {
      // PENDING is not a retry result. A stale READY can be replaced by PENDING when
      // the RETRY response omitted the step and a later refresh supplies it.
      if (
        op.state === OperationLifecycleState.RETRY_WAITING &&
        this.stepData[hashedStepId]?.Status === OperationStatus.PENDING
      ) {
        log("⏳", `Retry for ${stepId} is still PENDING`);
        return;
      }
      log("✅", `Resolving waiting operation ${stepId} due to status change`);
      op.resolver();
      op.resolver = undefined;
      if (op.timer) {
        clearTimeout(op.timer);
        op.timer = undefined;
      }
    }
  }

  getQueueStatus(): {
    queueLength: number;
    isProcessing: boolean;
  } {
    return {
      queueLength: this.queue.length,
      isProcessing: this.isProcessing,
    };
  }

  // ===== New Lifecycle & Termination Methods =====

  markOperationState(
    stepId: string,
    state: OperationLifecycleState,
    options?: {
      metadata?: OperationMetadata | undefined;
      endTimestamp?: Date | undefined;
    },
  ): void {
    let op = this.operations.get(stepId);
    const wasExecuting = op?.state === OperationLifecycleState.EXECUTING;

    if (!op) {
      // First call - create operation
      if (!options?.metadata) {
        throw new Error(`metadata required on first call for ${stepId}`);
      }
      op = {
        stepId,
        state,
        metadata: options.metadata,
        endTimestamp: options.endTimestamp,
      };
      this.operations.set(stepId, op);
      this.hashedIdIndex.set(hashId(stepId), stepId);
      this.countState(op, 1);
    } else {
      // Update existing operation
      this.countState(op, -1);
      op.state = state;
      this.countState(op, 1);
      if (options?.endTimestamp !== undefined) {
        op.endTimestamp = options.endTimestamp;
      }
    }

    // Cleanup if transitioning to COMPLETED
    if (state === OperationLifecycleState.COMPLETED) {
      this.cleanupOperation(stepId);
    }

    // Check if we should terminate
    // Don't check for IDLE_NOT_AWAITED - operation might be awaited later or intentionally not awaited.
    // Leaving EXECUTING is the exception: rule 4 may have held back a termination
    // that is now allowed. Only an awaited or retry-waiting operation needs that
    // re-check; an unawaited invoke or wait must not suspend user code.
    const heldBackByExecuting =
      wasExecuting &&
      // waitingOps is the set countState keeps, so this does not walk every
      // operation. Rule 5 is about to delete entries whose ancestor finished.
      // They must not trigger the re-check that an unawaited invoke then
      // turns into a suspension.
      Array.from(this.waitingOps).some(
        (other) =>
          (other.state === OperationLifecycleState.IDLE_AWAITED ||
            other.state === OperationLifecycleState.RETRY_WAITING) &&
          !this.hasFinishedAncestor(other.metadata.stepId),
      );
    if (
      state !== OperationLifecycleState.IDLE_NOT_AWAITED ||
      heldBackByExecuting
    ) {
      this.checkAndTerminate();
    }
  }

  /** Adds (`1`) or removes (`-1`) the operation's current state from the counters. */
  private countState(op: OperationInfo, delta: 1 | -1): void {
    if (op.state === OperationLifecycleState.EXECUTING) {
      this.executingCount += delta;
    } else if (isWaitingState(op.state)) {
      if (delta === 1) this.waitingOps.add(op);
      else this.waitingOps.delete(op);
    }
  }

  waitForRetryTimer(stepId: string): Promise<void> {
    const op = this.operations.get(stepId);
    if (!op) {
      throw new Error(`Operation ${stepId} not found`);
    }

    if (op.state !== OperationLifecycleState.RETRY_WAITING) {
      throw new Error(
        `Operation ${stepId} must be in RETRY_WAITING state, got ${op.state}`,
      );
    }

    // Resolve at once if the step already completed. A READY left by the previous
    // attempt is different: the RETRY response may have omitted this step or put it on a
    // later page. Only a READY that replaced the pre-RETRY entry belongs to this wait.
    const stepData = this.stepData[hashId(stepId)];
    if (stepData?.Status && TERMINAL_STATUSES.includes(stepData.Status)) {
      return Promise.resolve();
    }

    const retryBaseline = this.retryWaitBaselines.get(op);
    const stepDataIsFresh =
      retryBaseline === undefined || retryBaseline.stepData !== stepData;
    if (stepData?.Status === OperationStatus.READY && stepDataIsFresh) {
      return Promise.resolve();
    }

    // Start timer with polling
    this.startTimerWithPolling(stepId, op.endTimestamp);

    // Return promise that resolves when status changes
    return new Promise((resolve) => {
      op.resolver = resolve;
    });
  }

  waitForStatusChange(stepId: string): Promise<void> {
    const op = this.operations.get(stepId);
    if (!op) {
      throw new Error(`Operation ${stepId} not found`);
    }

    if (op.state !== OperationLifecycleState.IDLE_AWAITED) {
      throw new Error(
        `Operation ${stepId} must be in IDLE_AWAITED state, got ${op.state}`,
      );
    }

    // Resolve immediately if the step was completed already
    const stepData = this.stepData[hashId(stepId)];
    if (stepData?.Status && TERMINAL_STATUSES.includes(stepData.Status)) {
      return Promise.resolve();
    }

    // Start timer with polling
    this.startTimerWithPolling(stepId, op.endTimestamp);

    // Return promise that resolves when status changes
    return new Promise((resolve) => {
      op.resolver = resolve;
    });
  }

  markOperationAwaited(stepId: string): void {
    const op = this.operations.get(stepId);
    if (!op) {
      log("⚠️", `Cannot mark operation as awaited: ${stepId} not found`);
      return;
    }

    // Transition IDLE_NOT_AWAITED → IDLE_AWAITED. Both are waiting states, so the counter
    // set already contains the operation.
    if (op.state === OperationLifecycleState.IDLE_NOT_AWAITED) {
      op.state = OperationLifecycleState.IDLE_AWAITED;
      log("📍", `Operation marked as awaited: ${stepId}`);
      // Check if we should terminate now that operation is awaited
      this.checkAndTerminate();
    }
  }

  getOperationState(stepId: string): OperationLifecycleState | undefined {
    return this.operations.get(stepId)?.state;
  }

  getAllOperations(): Map<string, OperationInfo> {
    return new Map(this.operations);
  }

  // ===== Private Helper Methods =====

  /**
   * Stops counting an operation as EXECUTING after its checkpoint was dropped
   * because an ancestor finished, when the operation is parked on that
   * checkpoint.
   *
   * 1. The dropped checkpoint returns a promise that never settles.
   * 2. A step or waitForCondition awaits its SUCCEED, FAIL or RETRY checkpoint
   *    while it is EXECUTING. So it would stay EXECUTING for the rest of the
   *    invocation.
   * 3. Rule 4 of shouldTerminate blocks suspension while any operation is
   *    EXECUTING. Rule 5 cleans up only waiting and idle operations.
   * 4. So a later wait or callback could not suspend the invocation, and the
   *    invocation would run until the Lambda timeout.
   *
   * The finished ancestor never reads this operation's outcome. So the parked
   * operation is marked COMPLETED. It stays in the map, so a later
   * markOperationState call for it still finds its metadata.
   *
   * Two kinds of caller do not wait for the checkpoint. They keep running, so
   * they must stay EXECUTING until they settle (AGENTS.md invariants 1 and 2):
   *
   * - A child context queues every checkpoint without waiting, then runs
   *   plugin hooks and deserializes its result. Its own code marks it
   *   COMPLETED when it settles.
   * - A START checkpoint is queued without waiting by a step or
   *   waitForCondition that then runs its function.
   *
   * An invoke awaits its START checkpoint. So an invoke START that is dropped
   * because an ancestor finished is released too.
   *
   * Only the awaited actions of non-context operations are released.
   */
  private releaseAbandonedOperation(
    stepId: string,
    data: Partial<OperationUpdate>,
  ): void {
    const op = this.operations.get(stepId);
    if (op?.state !== OperationLifecycleState.EXECUTING) {
      return;
    }
    if (op.metadata.type === OperationType.CONTEXT) {
      return;
    }
    const isAwaitedInvokeStart =
      data.Action === OperationAction.START &&
      op.metadata.type === OperationType.CHAINED_INVOKE;
    if (
      !isAwaitedInvokeStart &&
      data.Action !== OperationAction.SUCCEED &&
      data.Action !== OperationAction.FAIL &&
      data.Action !== OperationAction.RETRY
    ) {
      return;
    }
    this.markOperationState(stepId, OperationLifecycleState.COMPLETED);
  }

  private cleanupOperation(stepId: string): void {
    const op = this.operations.get(stepId);
    if (!op) return;

    // Clear timer
    if (op.timer) {
      clearTimeout(op.timer);
      op.timer = undefined;
    }

    // Clear resolver
    op.resolver = undefined;
  }

  private cleanupAllOperations(): void {
    for (const op of this.operations.values()) {
      if (op.timer) {
        clearTimeout(op.timer);
        op.timer = undefined;
      }
      op.resolver = undefined;
    }
  }

  /**
   * Determines if the function should terminate.
   * @returns TerminationReason if the function should terminate, or undefined if the function should not terminate
   */
  private shouldTerminate(): TerminationReason | undefined {
    // Rule 1: Can't terminate if checkpoint queue is not empty
    if (this.queue.length > 0) {
      return undefined;
    }

    // Rule 2: Can't terminate if checkpoint is currently processing
    if (this.isProcessing) {
      return undefined;
    }

    // Rule 3: Can't terminate if there are pending force checkpoint promises
    if (this.forceCheckpointPromises.length > 0) {
      return undefined;
    }

    // Rule 4: Can't terminate if any operation is EXECUTING
    if (this.executingCount > 0) {
      return undefined;
    }

    // Rule 5: Clean up waiting operations whose ancestors are complete or pending completion
    const waitingOps: OperationInfo[] = [];
    for (const op of this.waitingOps) {
      // Use the original stepId from metadata, not the potentially hashed op.stepId
      const originalStepId = op.metadata.stepId;
      if (this.hasFinishedAncestor(originalStepId)) {
        log(
          "🧹",
          `Cleaning up operation with completed ancestor: ${originalStepId}`,
        );
        this.cleanupOperation(op.stepId);
        this.operations.delete(op.stepId);
        this.hashedIdIndex.delete(hashId(op.stepId));
        this.waitingOps.delete(op);
      } else {
        waitingOps.push(op);
      }
    }

    // Determine if we should terminate
    if (waitingOps.length > 0) {
      return this.determineTerminationReason(waitingOps);
    }

    return undefined;
  }

  private checkAndTerminate(): void {
    // The invocation is already ending, and every reason this would schedule is a suspend
    // the termination manager would discard. Scheduling a check for it only leaves a
    // callback pending past the invocation.
    // After dispose, the invocation has ended. A callback scheduled now would call
    // terminate() on it, for example when a checkpoint that was in flight at dispose
    // completes.
    if (this.checkpointTokenRevoked || this.disposed) {
      return;
    }

    const terminationReason = this.shouldTerminate();

    if (terminationReason) {
      this.scheduleTermination(terminationReason);
      return;
    }

    this.abortTermination();
  }

  private abortTermination(): void {
    if (this.terminationImmediate) {
      clearImmediate(this.terminationImmediate);
      this.terminationImmediate = null;
      this.terminationReason = null;
      log("🔄", "Termination aborted - conditions changed");
    }
  }

  private scheduleTermination(reason: TerminationReason): void {
    // If already scheduled with same reason, don't reschedule
    if (this.terminationImmediate && this.terminationReason === reason) {
      return;
    }

    // Clear any existing scheduled check
    this.abortTermination();

    // Schedule new termination
    this.terminationReason = reason;
    log("⏱️", "Scheduling termination", {
      reason,
    });

    this.terminationImmediate = setImmediate(() => {
      if (!this.shouldTerminate()) {
        log(
          "🔄",
          "Termination conditions no longer valid, aborting scheduled termination",
        );
        this.abortTermination();
        return;
      }
      this.executeTermination(reason);
    });
  }

  private executeTermination(reason: TerminationReason): void {
    log("🛑", "Executing scheduled termination", { reason });

    // Clear the handle
    this.terminationImmediate = null;
    this.terminationReason = null;

    // Cleanup all operations before terminating
    this.cleanupAllOperations();

    // Call termination manager directly
    this.terminationManager.terminate({ reason });
  }

  private determineTerminationReason(ops: OperationInfo[]): TerminationReason {
    // Priority: RETRY_SCHEDULED > WAIT_SCHEDULED > CALLBACK_PENDING

    // Only STEP operations reach RETRY_WAITING. The check keys on the type,
    // not the subtype, because a step can carry a custom subtype
    // (StepConfig.subType).
    if (
      ops.some(
        (op) =>
          op.state === OperationLifecycleState.RETRY_WAITING &&
          op.metadata.type === OperationType.STEP,
      )
    ) {
      return TerminationReason.RETRY_SCHEDULED;
    }

    if (
      ops.some(
        (op) =>
          (op.state === OperationLifecycleState.IDLE_NOT_AWAITED ||
            op.state === OperationLifecycleState.IDLE_AWAITED) &&
          op.metadata.subType === "Wait",
      )
    ) {
      return TerminationReason.WAIT_SCHEDULED;
    }

    return TerminationReason.CALLBACK_PENDING;
  }

  private startTimerWithPolling(stepId: string, endTimestamp?: Date): void {
    // This manager's invocation is over; a timer armed now could only fire into a later one.
    if (this.disposed) return;

    const op = this.operations.get(stepId);
    if (!op) return;

    let delay: number;

    if (endTimestamp) {
      // Ensure endTimestamp is a Date object
      const timestamp =
        endTimestamp instanceof Date ? endTimestamp : new Date(endTimestamp);
      // Wait until endTimestamp
      delay = Math.max(0, timestamp.getTime() - Date.now());
    } else {
      // No known end time, so poll promptly instead of waiting for one.
      delay = INITIAL_POLL_DELAY_MS;
    }

    // Don't schedule a timer that cannot usefully fire, for either of two reasons: the
    // invocation ends before the wait does, in which case the execution should suspend and
    // resume later instead of holding this timer; or the delay is larger than setTimeout can
    // represent, in which case Node would fire it almost immediately. Leaving the timer
    // unscheduled leaves the operation's promise unresolved, which is what lets central
    // termination suspend the execution.
    //
    // MIN_REMAINING_TIME_TO_POLL_MS is subtracted so this agrees with what the poll loop
    // will accept: without it, a wait ending in the final moments of the invocation would
    // get a timer that forceRefreshAndCheckStatus is guaranteed to refuse the instant it
    // fires. The guard covers both branches above -- an operation with no end time used to
    // be the one path that ignored the deadline entirely.
    const schedulableDelayMs = Math.min(
      this.getRemainingTimeMs() - MIN_REMAINING_TIME_TO_POLL_MS,
      MAX_TIMER_DELAY_MS,
    );
    if (delay > schedulableDelayMs) {
      return;
    }

    // Each wait starts its own poll loop. The same operation record is reused by every retry
    // of a step, so a count left over from an earlier wait would delay this one.
    op.pollCount = 0;

    op.timer = setTimeout(() => {
      // forceCheckpoint does not reject, so this timer callback does not reject.
      void this.forceRefreshAndCheckStatus(stepId);
    }, delay);
  }

  private async forceRefreshAndCheckStatus(stepId: string): Promise<void> {
    // Belt and braces: dispose clears armed timers, so reaching here after disposal means a
    // callback was already queued. Checkpointing now would use a replaced task token.
    if (this.disposed) return;

    const op = this.operations.get(stepId);
    if (!op) return;

    // Stop polling once the invocation has too little time left to act on a result. We
    // don't resolve or reject the promise because the handler cannot continue without a
    // status change; the execution stays suspended until the operation completes or the
    // invocation ends. A compute with no deadline reports Infinity and so keeps polling at
    // the backoff interval below, which is the only way it can observe completion.
    const remainingTimeMs = this.getRemainingTimeMs();
    if (remainingTimeMs < MIN_REMAINING_TIME_TO_POLL_MS) {
      log(
        "⏱️",
        `Only ${remainingTimeMs}ms left in this invocation, stopping poll for ${stepId}`,
      );
      if (op.timer) {
        clearTimeout(op.timer);
        op.timer = undefined;
      }
      return;
    }

    // Get old status before refresh
    const oldStepData = this.stepData[hashId(stepId)];
    const oldStatus = oldStepData?.Status;

    // Force checkpoint to refresh state from backend
    await this.forceCheckpoint();

    // Get new status after refresh
    const newStepData = this.stepData[hashId(stepId)];
    const newStatus = newStepData?.Status;

    // A retry wait must not finish while the service still says PENDING. A stale READY
    // can change to PENDING after the RETRY response omitted the step. The response can
    // also return a READY that was already cached. Any entry that replaced the pre-RETRY
    // entry is fresh, even when it arrived before this poll.
    const isRetryWait = op.state === OperationLifecycleState.RETRY_WAITING;
    const retryStillPending =
      isRetryWait && newStatus === OperationStatus.PENDING;
    const retryBaseline = this.retryWaitBaselines.get(op);
    const freshReady =
      isRetryWait &&
      newStatus === OperationStatus.READY &&
      (retryBaseline === undefined
        ? newStepData !== oldStepData
        : newStepData !== retryBaseline.stepData);

    if (!retryStillPending && (newStatus !== oldStatus || freshReady)) {
      if (newStatus !== oldStatus) {
        log("✅", `Status changed for ${stepId}: ${oldStatus} → ${newStatus}`);
      } else {
        log("✅", `Received a fresh READY status for ${stepId}`);
      }
      op.resolver?.();
      op.resolver = undefined;

      // Clear timer
      if (op.timer) {
        clearTimeout(op.timer);
        op.timer = undefined;
      }
    } else {
      // Status not changed yet, poll again with incremental backoff
      // Start at 1s, increase by 1s each poll, max 10s
      op.pollCount = (op.pollCount || 0) + 1;
      // Widen the interval once this loop has run long enough that the operation is
      // evidently not about to complete. The removed budget doubled as a cap on checkpoint
      // calls; bounding by the reported deadline removes it, and where no deadline is
      // reported there is nothing to bound it at all.
      const intervalCeilingMs =
        op.pollCount > POLLS_BEFORE_EXTENDED_INTERVAL
          ? EXTENDED_POLL_INTERVAL_CEILING_MS
          : POLL_INTERVAL_CEILING_MS;
      const nextDelay = Math.min(op.pollCount * 1000, intervalCeilingMs);

      op.timer = setTimeout(() => {
        // forceCheckpoint does not reject, so this timer callback does not reject.
        void this.forceRefreshAndCheckStatus(stepId);
      }, nextDelay);
    }
  }
}

function isWaitingState(state: OperationLifecycleState): boolean {
  return (
    state === OperationLifecycleState.RETRY_WAITING ||
    state === OperationLifecycleState.IDLE_NOT_AWAITED ||
    state === OperationLifecycleState.IDLE_AWAITED
  );
}
