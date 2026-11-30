import { WorkerApiRequestMessage } from "./worker-api-request";
import { ApiType } from "./worker-api-types";
import {
  processCompleteInvocation,
  processPauseDurableExecution,
  processResumeDurableExecution,
  processStartDurableExecution,
  processStartInvocation,
} from "../handlers/execution-handlers";
import { ExecutionManager } from "../storage/execution-manager";
import {
  processCheckpointDurableExecution,
  processDrainCheckpointData,
  processPollCheckpointData,
  processUpdateCheckpointData,
} from "../handlers/checkpoint-handlers";
import { processGetDurableExecutionState } from "../handlers/state-handlers";
import {
  processCallbackFailure,
  processCallbackHeartbeat,
  processCallbackSuccess,
} from "../handlers/callbacks";
import { CheckpointDurableExecutionResponse } from "@aws/durable-execution-sdk-js";

export interface WorkerServerApiHandlerParams {
  checkpointDelaySettings?: number;
}

export class WorkerServerApiHandler {
  private readonly executionManager = new ExecutionManager();
  private readonly checkpointDelaySettings: number | undefined;

  constructor(params?: WorkerServerApiHandlerParams) {
    this.checkpointDelaySettings = params?.checkpointDelaySettings;
  }

  performApiCall(data: WorkerApiRequestMessage) {
    switch (data.type) {
      case ApiType.StartDurableExecution:
        return processStartDurableExecution(data.params, this.executionManager);
      case ApiType.StartInvocation:
        return processStartInvocation(data.params, this.executionManager);
      case ApiType.CompleteInvocation:
        return processCompleteInvocation(
          data.params.executionId,
          data.params.invocationId,
          data.params.error,
          this.executionManager,
        );
      case ApiType.UpdateCheckpointData:
        return processUpdateCheckpointData(
          data.params.executionId,
          data.params.operationId,
          data.params.operationData,
          data.params.payload,
          data.params.error,
          this.executionManager,
        );
      case ApiType.PollCheckpointData:
        return processPollCheckpointData(
          data.params.executionId,
          this.executionManager,
        );
      case ApiType.DrainCheckpointData:
        return processDrainCheckpointData(
          data.params.executionId,
          this.executionManager,
        );
      case ApiType.PauseDurableExecution:
        return processPauseDurableExecution(
          data.params.executionId,
          this.executionManager,
        );
      case ApiType.ResumeDurableExecution:
        return processResumeDurableExecution(
          data.params.executionId,
          this.executionManager,
        );
      case ApiType.GetDurableExecutionState:
        return processGetDurableExecutionState(
          data.params.DurableExecutionArn,
          this.executionManager,
        );
      case ApiType.CheckpointDurableExecutionState: {
        if ((this.checkpointDelaySettings ?? 0) === 0) {
          // `checkpointDelay` is documented as *added* delay, so an absent or
          // zero delay means no timer at all. Returning a plain value lets
          // `CheckpointWorker.handleMessage` take its synchronous branch and
          // post the response before this message's callback returns.
          //
          // Messages on a single port are delivered in order, so the
          // checkpoint response always precedes the response of any message
          // that arrives after it. The old zero-delay timer deferred the
          // response by at least one event-loop turn, letting a later message
          // respond first.
          return processCheckpointDurableExecution(
            data.params.DurableExecutionArn,
            data.params,
            this.executionManager,
          );
        }
        return new Promise<CheckpointDurableExecutionResponse>(
          (resolve, reject) => {
            setTimeout(() => {
              try {
                resolve(
                  processCheckpointDurableExecution(
                    data.params.DurableExecutionArn,
                    data.params,
                    this.executionManager,
                  ),
                );
              } catch (err: unknown) {
                // `err` is `unknown`, so this rejects with a possibly-non-Error value
                // deliberately: the caller re-throws it as-is and wrapping it here
                // would lose the original. Carried an explicit
                // `@typescript-eslint/prefer-promise-reject-errors` disable before the
                // Biome migration -- that rule has no Biome equivalent at any severity
                // (see biome.jsonc gap 1), so this is a note, not a suppression. It is
                // the only reviewed `prefer-promise-reject-errors` site in the tree; the
                // other no-equivalent rules from that set carry their own inline notes.
                reject(err);
              }
            }, this.checkpointDelaySettings);
          },
        );
      }
      case ApiType.SendDurableExecutionCallbackSuccess:
        return processCallbackSuccess(
          // todo: handle undefined rather than asserting non-null here
          // biome-ignore lint/style/noNonNullAssertion: CallbackId is required on every callback API request by the wire contract, so this assertion holds; it was a reviewed `@typescript-eslint/no-non-null-assertion` disable before the migration and keeps that record until the todo above replaces it with explicit undefined handling.
          data.params.CallbackId!,
          data.params.Result === undefined
            ? Buffer.of()
            : Buffer.from(data.params.Result),
          this.executionManager,
        );
      case ApiType.SendDurableExecutionCallbackFailure:
        return processCallbackFailure(
          // biome-ignore lint/style/noNonNullAssertion: CallbackId is required on every callback API request by the wire contract; reviewed `@typescript-eslint/no-non-null-assertion` disable before the migration.
          data.params.CallbackId!,
          data.params.Error,
          this.executionManager,
        );
      case ApiType.SendDurableExecutionCallbackHeartbeat:
        return processCallbackHeartbeat(
          // biome-ignore lint/style/noNonNullAssertion: CallbackId is required on every callback API request by the wire contract; reviewed `@typescript-eslint/no-non-null-assertion` disable before the migration.
          data.params.CallbackId!,
          this.executionManager,
        );
      default:
        // biome-ignore lint/suspicious/noUnusedExpressions: GENUINE DIFFERENCE from ESLint, not untriaged noise -- this is a compile-time exhaustiveness assertion, and it has no runtime effect by design. ESLint's no-unused-expressions did not flag `satisfies` expressions; Biome's does.
        data satisfies never;
        throw new Error("Unexpected data ApiType");
    }
  }
}
