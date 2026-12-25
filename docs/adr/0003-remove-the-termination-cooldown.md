Status: proposed. Amends [ADR 0001](./0001-operation-tracking-and-plugin-hooks.md).

## Definitions

- The termination check is the callback that the checkpoint manager schedules with `setImmediate`
  after it finds no `EXECUTING` operation and at least one waiting operation.
- An event-loop turn is one pass through the timers, poll and check phases of the Node.js event
  loop.

## Context

1. ADR 0001 introduced a termination cooldown. The checkpoint manager waited
   `CHECKPOINT_TERMINATION_COOLDOWN_MS` before it suspended an idle invocation.
2. The cooldown gave SDK work that ran while no operation was `EXECUTING` time to finish.
3. ADR 0001 Rules 1 to 3 removed the known SDK causes. An operation stays `EXECUTING` until its
   result is ready. A child context stays `EXECUTING` until it settles. The SDK no longer waits
   for operation plugin hooks.
4. The remaining work that can run while no operation is `EXECUTING` is an `await` in customer
   code between two operations. No SDK rule can track it.
5. The cooldown was 20 ms, then 3 ms. No measurement showed that it prevented a failure. The
   only signal was the log line `Termination aborted - conditions changed`, and nothing
   aggregated it.
6. A cooldown and a `setImmediate` check differ. The cooldown gave a wall-clock window. The
   check runs on the next event-loop turn.
7. Measured on Node 24 from a simulated queue-drain callback: `setImmediate` fired after 0.04 to
   0.21 ms when the loop was idle. Work that used a `setTimeout` of 0, 1 or 2 ms ran after the
   check. With a 3 ms timer, work at 0, 1 and 2 ms ran before the check.
8. So removing the cooldown makes any `await` that needs another event-loop turn suspend the
   invocation. The final result of a correct durable execution does not change, because code
   between operations already runs again on replay. The invocation count can increase.

## Decision

Remove `CHECKPOINT_TERMINATION_COOLDOWN_MS`. Schedule the termination check with `setImmediate`.

The checkpoint manager keeps the lifecycle rules. An operation stays `EXECUTING` until its result
is ready. A child context stays `EXECUTING` until it settles. The SDK does not wait for operation
plugin hooks.

Customer code that must run exactly once belongs in a step. An `await` between operations can now
suspend the invocation on the next event-loop turn. The SDK does not wait for it.

## Consequences

- An invocation with a waiting operation and an `await` between operations can suspend where it
  previously continued. The service starts a later invocation. The execution result is unchanged.
- On Lambda Managed Instances the environment does not freeze after `PENDING`. Code after the
  suspension can run without the SDK recording it. This already applied to any `await` longer
  than the old cooldown. The window is now one event-loop turn.
- The checkpoint manager no longer depends on a wall-clock timer for suspension. Fake-timer
  tests control the check with `advanceTimersByTimeAsync(0)`.

## Enforcement

- `checkpoint-central-termination.test.ts` checks that an idle manager schedules the check and
  that a same-turn operation cancels it.
- `checkpoint-termination.test.ts` checks that a checkpoint queued before the check cancels it.
- `deserialization-suspension.composed.test.ts`, `plugin-hook-contract.composed.test.ts` and
  `operation-after-termination.composed.test.ts` keep their assertions. Their delays are fixed at
  30 ms, which is longer than one event-loop turn.
- Verified on this branch: the SDK suite passed 1660 tests. The testing suite passed 1459 tests,
  skipped 3 and failed 2. The same 2 tests in `step-on-pause.integration.test.ts` fail on
  unmodified `main` in this environment.
