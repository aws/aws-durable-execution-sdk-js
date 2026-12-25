import type { OperationUpdate } from "../../types/wire";
import { OperationLifecycleState } from "../../types/operation-lifecycle-state";
import type {
  OperationMetadata,
  OperationInfo,
} from "../../types/operation-lifecycle";

export interface CheckpointOptions {
  /** False when the caller does not wait for the checkpoint. Defaults to true. */
  awaited?: boolean;
}

export interface Checkpoint {
  // ===== Existing Methods (Persistence) =====
  /**
   * Queues an update. Pass `{ awaited: false }` when the caller does not wait for the returned
   * promise and keeps running. Then a dropped checkpoint does not mark the operation
   * COMPLETED. See ADR 0002.
   */
  checkpoint(
    stepId: string,
    data: Partial<OperationUpdate>,
    options?: CheckpointOptions,
  ): Promise<void>;
  forceCheckpoint?(): Promise<void>;
  force?(): Promise<void>;
  setTerminating?(): void;
  hasPendingAncestorCompletion?(stepId: string): boolean;
  waitForQueueCompletion(): Promise<void>;
  markAncestorFinished(stepId: string): void;
  /**
   * True when a context that contains this operation has already finished.
   * The checkpoint manager drops this operation's checkpoints then, so the
   * handlers skip its plugin hooks.
   */
  hasFinishedAncestor?(stepId: string): boolean;

  // ===== New Methods (Lifecycle & Termination) =====

  /**
   * Update operation lifecycle state
   * @param stepId - The operation ID
   * @param state - The new lifecycle state
   * @param options - Optional metadata (required on first call) and endTimestamp
   */
  markOperationState(
    stepId: string,
    state: OperationLifecycleState,
    options?: {
      metadata?: OperationMetadata | undefined;
      endTimestamp?: Date | undefined;
    },
  ): void;

  /**
   * Wait for retry timer to expire, then poll for status change
   * @param stepId - The operation ID
   */
  waitForRetryTimer(stepId: string): Promise<void>;

  /**
   * Wait for status change (external event like callback, invoke, wait)
   * @param stepId - The operation ID
   */
  waitForStatusChange(stepId: string): Promise<void>;

  /**
   * Mark operation as awaited (IDLE_NOT_AWAITED → IDLE_AWAITED transition)
   * @param stepId - The operation ID
   */
  markOperationAwaited(stepId: string): void;

  /**
   * Get current lifecycle state of an operation
   * @param stepId - The operation ID
   */
  getOperationState(stepId: string): OperationLifecycleState | undefined;

  /**
   * Get all operations (for debugging/testing)
   */
  getAllOperations(): Map<string, OperationInfo>;
}
