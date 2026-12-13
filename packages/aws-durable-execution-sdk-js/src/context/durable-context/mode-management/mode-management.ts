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
  ) {}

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
        this.setDurableExecutionMode(DurableExecutionMode.ExecutionMode);
      }
    }
  }

  withDurableModeManagement<T>(
    operation: () => DurablePromise<T>,
    explicitId?: string,
    allowChildProbe = false,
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
        this.setDurableExecutionMode(DurableExecutionMode.ExecutionMode);
      }
    }
  }
}
