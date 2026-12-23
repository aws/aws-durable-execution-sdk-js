import { DurablePromise } from "../../../types";
import { DurableExecutionMode } from "../../../types/core";

export class ModeManagement {
  constructor(
    private captureExecutionState: (explicitId?: string) => boolean,
    private checkAndUpdateReplayMode: (
      explicitId?: string,
      allowChildProbe?: boolean,
    ) => void,
    private checkForNonResolvingPromise: (
      explicitId?: string,
    ) => Promise<never> | null,
    private setDurableExecutionMode: (mode: DurableExecutionMode) => void,
    private hasUpdatedOperationIds: () => boolean,
    private markReplayKeptByUnfinished: () => void,
  ) {}

  /**
   * Runs after an operation whose record has not finished. A later operation
   * can still have a record, for example a step that ran while a callback was
   * pending. So replay ends only when the next operation has no record. An
   * explicit-ID operation has no next counter ID to look at, so replay ends at
   * the operation itself.
   */
  private leaveReplayAfterUnfinished(explicitId: string | undefined): void {
    if (explicitId !== undefined) {
      this.setDurableExecutionMode(DurableExecutionMode.ExecutionMode);
      return;
    }
    // Without the update signal, the next-operation probe cannot tell whether
    // the previous invocation passed the next operation. Keep the old rule:
    // an unfinished operation ends replay at its own creation.
    if (!this.hasUpdatedOperationIds()) {
      this.setDurableExecutionMode(DurableExecutionMode.ExecutionMode);
      return;
    }
    // The next operation may already have a record. Remember that replay
    // continued because of an unfinished operation. If a later await finds its
    // operation unlisted, replay ends there. The marker covers the whole
    // invocation, because that await can be in a child context.
    this.markReplayKeptByUnfinished();
    this.checkAndUpdateReplayMode();
  }

  withModeManagement<T>(
    operation: () => Promise<T>,
    explicitId?: string,
    allowChildProbe = false,
  ): Promise<T> {
    const shouldSwitchToExecutionMode = this.captureExecutionState(explicitId);

    this.checkAndUpdateReplayMode(explicitId, allowChildProbe);
    const nonResolvingPromise = this.checkForNonResolvingPromise(explicitId);
    if (nonResolvingPromise !== null) return nonResolvingPromise;

    try {
      return operation();
    } finally {
      if (shouldSwitchToExecutionMode) {
        this.leaveReplayAfterUnfinished(explicitId);
      }
    }
  }

  /**
   * @param leaveReplayAtCreation - Ends replay when an unfinished operation is
   *   created, as before the next-operation check existed. Child contexts use
   *   it: a child that resumes can finish in this invocation, and no check at
   *   its await would end replay then.
   */
  withDurableModeManagement<T>(
    operation: () => DurablePromise<T>,
    explicitId?: string,
    allowChildProbe = false,
    leaveReplayAtCreation = false,
  ): DurablePromise<T> {
    const shouldSwitchToExecutionMode = this.captureExecutionState(explicitId);

    this.checkAndUpdateReplayMode(explicitId, allowChildProbe);
    const nonResolvingPromise = this.checkForNonResolvingPromise(explicitId);
    if (nonResolvingPromise !== null) {
      return new DurablePromise(async () => {
        await nonResolvingPromise;
        // This will never be reached
        throw new Error("Unreachable code");
      });
    }

    try {
      return operation();
    } finally {
      if (shouldSwitchToExecutionMode) {
        if (leaveReplayAtCreation) {
          this.setDurableExecutionMode(DurableExecutionMode.ExecutionMode);
        } else {
          this.leaveReplayAfterUnfinished(explicitId);
        }
      }
    }
  }
}
