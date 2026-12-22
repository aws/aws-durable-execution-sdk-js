import { OperationStatus } from "../../types/wire";

/** Statuses of an operation that has a final outcome. */
export const TERMINAL_STATUSES: OperationStatus[] = [
  OperationStatus.SUCCEEDED,
  OperationStatus.CANCELLED,
  OperationStatus.FAILED,
  OperationStatus.STOPPED,
  OperationStatus.TIMED_OUT,
];
