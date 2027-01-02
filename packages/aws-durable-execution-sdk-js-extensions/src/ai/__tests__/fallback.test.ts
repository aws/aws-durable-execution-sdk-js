import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type DurableContext,
  withDurableExecution,
} from "@aws/durable-execution-sdk-js";
import {
  LocalDurableTestRunner,
  type TestResult,
} from "@aws/durable-execution-sdk-js-testing";
import {
  decider,
  type DeciderRequest,
  type DeciderTransport,
  fallbackTransport,
} from "..";
import { topOptionScore } from "../decider";
import { answers, choice, FakeDecider, noul } from "./fakes";

beforeAll(() =>
  LocalDurableTestRunner.setupTestEnvironment({ skipTime: true }),
);
afterAll(() => LocalDurableTestRunner.teardownTestEnvironment());

type Body = (context: DurableContext) => Promise<unknown>;

async function run(body: Body): Promise<TestResult<unknown>> {
  const runner = new LocalDurableTestRunner({
    handlerFunction: withDurableExecution(
      async (_event: unknown, context: DurableContext) => body(context),
    ),
  });
  return runner.run({ payload: {} });
}

const noRetry = () => ({ shouldRetry: false });
const named = (name: string) => Object.assign(new Error(name), { name });
const requestWith = (question: unknown): DeciderRequest => ({
  model: "fake",
  state: "help",
  questions: { answer: question },
});

function hybridDecider(
  primary: FakeDecider,
  fallback: FakeDecider,
  minScore = 0.8,
) {
  return decider({
    transport: fallbackTransport({
      primary: primary.transport,
      fallback: fallback.transport,
      minScore,
    }),
    retryStrategy: noRetry,
  });
}

function deciderHistory(result: TestResult<unknown>): unknown[] {
  return result
    .getOperations()
    .filter((operation) => operation.getName()?.startsWith("decider."))
    .map((operation) => operation.getName());
}

/** Runs one check through `transport` and returns the error the retry strategy saw. */
async function firstError(
  transport: DeciderTransport,
): Promise<Error | undefined> {
  let seen: Error | undefined;
  const decide = decider({
    transport,
    retryStrategy: (error) => {
      seen = error;
      return { shouldRetry: false };
    },
  });
  await run((context) => decide.check(context, "Q?", "x"));
  return seen;
}

describe("fallbackTransport", () => {
  it("keeps a confident yes and a confident no on the primary transport", async () => {
    const primary = new FakeDecider();
    primary.replies = [
      answers({ answer: noul(0.9) }),
      answers({ answer: noul(0.1) }),
    ];
    const fallback = new FakeDecider();
    const decide = hybridDecider(primary, fallback);

    const result = await run(async (context) => [
      await decide.check(context, "Is it urgent?", "x"),
      await decide.check(context, "Is it spam?", "x"),
    ]);

    expect(result.getResult()).toEqual([true, false]);
    expect(primary.requests).toHaveLength(2);
    expect(fallback.requests).toHaveLength(0);
  });

  it("calls the fallback with the same request when a noul score is low", async () => {
    const primary = new FakeDecider();
    primary.replies = [answers({ answer: noul(0.55) })];
    const fallback = new FakeDecider();
    fallback.replies = [answers({ answer: noul(0.95) })];
    const decide = hybridDecider(primary, fallback);

    const result = await run((context) =>
      decide.check(context, "Is it urgent?", "help"),
    );

    expect(result.getResult()).toBe(true);
    expect(fallback.requests).toEqual(primary.requests);
    expect(deciderHistory(result)).toEqual(["decider.check"]);
  });

  it("uses the largest option probability of a choice answer", async () => {
    const primary = new FakeDecider();
    primary.replies = [
      answers({
        answer: choice("a", { a: 0.55, b: 0.45 }, 0.1),
      }),
    ];
    const fallback = new FakeDecider();
    fallback.replies = [
      answers({
        answer: choice("b", { a: 0.05, b: 0.95 }, 0.9),
      }),
    ];
    const decide = hybridDecider(primary, fallback);

    const result = await run((context) =>
      decide.classify(context, "Which team?", ["a", "b"], "help"),
    );

    expect(result.getResult()).toBe("b");
    expect(fallback.requests).toEqual(primary.requests);
  });

  it("uses the largest level probability of a score answer", async () => {
    const primary = new FakeDecider();
    primary.replies = [
      answers({
        answer: {
          type: "score",
          score: 1,
          probabilities: { "0": 0.4, "1": 0.6 },
          confidence: 0.2,
        },
      }),
    ];
    const fallback = new FakeDecider();
    fallback.replies = [
      answers({
        answer: {
          type: "score",
          score: 1,
          probabilities: { "0": 0.05, "1": 0.95 },
          confidence: 0.9,
        },
      }),
    ];
    const decide = hybridDecider(primary, fallback);

    const result = await run((context) =>
      decide.score(context, "How urgent?", ["low", "high"], "help"),
    );

    expect(result.getResult()).toBe(1);
    expect(fallback.requests).toHaveLength(1);
  });

  it("uses the fallback when any label answer is uncertain", async () => {
    const primary = new FakeDecider();
    primary.replies = [answers({ o0: noul(0.95), o1: noul(0.55) })];
    const fallback = new FakeDecider();
    fallback.replies = [answers({ o0: noul(0.9), o1: noul(0.1) })];
    const decide = hybridDecider(primary, fallback);

    const result = await run((context) =>
      decide.label(context, "Which topics?", ["a", "b"], "help"),
    );

    expect(result.getResult()).toEqual(["a"]);
    expect(fallback.requests).toHaveLength(1);
  });

  it("returns a primary reply without scores to the decider unchanged", async () => {
    const primary = new FakeDecider();
    primary.replies = [answers({ answer: { type: "choice", choice: "a" } })];
    const fallback = new FakeDecider();
    const decide = hybridDecider(primary, fallback);

    const result = await run((context) =>
      decide.classify(context, "Which team?", ["a", "b"], "help"),
    );

    expect(result.getResult()).toBe("a");
    expect(fallback.requests).toHaveLength(0);
  });

  it("treats an empty probabilities object as no score", async () => {
    const primary = new FakeDecider();
    primary.replies = [answers({ answer: choice("a", {}, 0.5) })];
    const fallback = new FakeDecider();
    const decide = hybridDecider(primary, fallback);

    const result = await run((context) =>
      decide.classify(context, "Which team?", ["a", "b"], "help"),
    );

    expect(result.getResult()).toBe("a");
    expect(fallback.requests).toHaveLength(0);
  });

  it("scores a non-empty partial probabilities object", async () => {
    const primary = new FakeDecider();
    primary.replies = [answers({ answer: choice("a", { a: 0.4 }, 0.1) })];
    const fallback = new FakeDecider();
    fallback.replies = [
      answers({ answer: choice("b", { a: 0.1, b: 0.9 }, 0.8) }),
    ];
    const decide = hybridDecider(primary, fallback);

    const result = await run((context) =>
      decide.classify(context, "Which team?", ["a", "b"], "help"),
    );

    expect(result.getResult()).toBe("b");
    expect(fallback.requests).toHaveLength(1);
  });

  it("treats a non-numeric probability as no score", async () => {
    const primary = new FakeDecider();
    primary.replies = [
      answers({
        answer: {
          type: "choice",
          choice: "a",
          probabilities: { a: 0.1, b: "high" },
          confidence: 0.1,
        },
      }),
    ];
    const fallback = new FakeDecider();
    const decide = hybridDecider(primary, fallback);

    const result = await run((context) =>
      decide.classify(context, "Which team?", ["a", "b"], "help"),
    );

    expect(result.getResult()).toBe("a");
    expect(fallback.requests).toHaveLength(0);
  });

  it("returns a choice reply with no choice to the decider unchanged", async () => {
    const primary = new FakeDecider();
    primary.replies = [
      answers({
        answer: { type: "choice", probabilities: { a: 0.1, b: 0.2 } },
      }),
    ];
    const fallback = new FakeDecider();
    const decide = hybridDecider(primary, fallback);

    const result = await run((context) =>
      decide.classify(context, "Which team?", ["a", "b"], "help"),
    );

    expect(result.getStatus()).toBe("FAILED");
    expect(result.getError()?.errorMessage).toContain("choice is not a string");
    expect(fallback.requests).toHaveLength(0);
  });

  it("returns a choice outside the requested options to the decider unchanged", async () => {
    const primary = new FakeDecider();
    primary.replies = [
      answers({
        answer: choice("sales", { sales: 0.1, billing: 0.2 }, 0.1),
      }),
    ];
    const fallback = new FakeDecider();
    const decide = hybridDecider(primary, fallback);

    const result = await run((context) =>
      decide.classify(context, "Which team?", ["returns", "billing"], "help"),
    );

    expect(result.getStatus()).toBe("FAILED");
    expect(result.getError()?.errorMessage).toContain(
      '"sales" is not one of the options',
    );
    expect(fallback.requests).toHaveLength(0);
  });

  it("returns a score reply with no score value to the decider unchanged", async () => {
    const primary = new FakeDecider();
    primary.replies = [
      answers({
        answer: {
          type: "score",
          probabilities: { "0": 0.55, "1": 0.45 },
          confidence: 0.1,
        },
      }),
    ];
    const fallback = new FakeDecider();
    const decide = hybridDecider(primary, fallback);

    const result = await run((context) =>
      decide.score(context, "How urgent?", ["low", "high"], "help"),
    );

    expect(result.getStatus()).toBe("FAILED");
    expect(result.getError()?.errorMessage).toContain(
      '"score" is not a number',
    );
    expect(fallback.requests).toHaveLength(0);
  });

  it("returns an out-of-range score to the decider unchanged", async () => {
    const primary = new FakeDecider();
    primary.replies = [
      answers({
        answer: {
          type: "score",
          score: 9,
          probabilities: { "0": 0.55, "1": 0.45 },
          confidence: 0.1,
        },
      }),
    ];
    const fallback = new FakeDecider();
    const decide = hybridDecider(primary, fallback);

    const result = await run((context) =>
      decide.score(context, "How urgent?", ["low", "high"], "help"),
    );

    expect(result.getStatus()).toBe("FAILED");
    expect(result.getError()?.errorMessage).toContain("outside 0 to 1");
    expect(fallback.requests).toHaveLength(0);
  });

  it("treats an array probabilities field as no score", async () => {
    const primary = new FakeDecider();
    primary.replies = [
      answers({
        answer: {
          type: "choice",
          choice: "a",
          probabilities: [0.1],
          confidence: 0.1,
        },
      }),
    ];
    const fallback = new FakeDecider();
    const decide = hybridDecider(primary, fallback);

    const result = await run((context) =>
      decide.classify(context, "Which team?", ["a", "b"], "help"),
    );

    expect(result.getResult()).toBe("a");
    expect(fallback.requests).toHaveLength(0);
  });

  it("returns a null answer to the decider unchanged", async () => {
    const primary = new FakeDecider();
    primary.replies = [answers({ answer: null })];
    const fallback = new FakeDecider();
    const decide = hybridDecider(primary, fallback);

    const result = await run((context) =>
      decide.classify(context, "Which team?", ["a", "b"], "help"),
    );

    expect(result.getStatus()).toBe("FAILED");
    expect(result.getError()?.errorMessage).toContain(
      "The decision model's answer is not a choice",
    );
    expect(fallback.requests).toHaveLength(0);
  });

  it("returns a reply with a missing noul to the decider unchanged", async () => {
    const primary = new FakeDecider();
    primary.replies = [answers({ answer: { type: "noul" } })];
    const fallback = new FakeDecider();
    const decide = hybridDecider(primary, fallback);

    const result = await run((context) =>
      decide.check(context, "Is it urgent?", "help"),
    );

    expect(result.getStatus()).toBe("FAILED");
    expect(result.getError()?.errorMessage).toContain("not a number");
    expect(fallback.requests).toHaveLength(0);
  });

  it("returns a reply with the wrong answer type to the decider unchanged", async () => {
    const primary = new FakeDecider();
    primary.replies = [
      answers({
        answer: {
          type: "score",
          score: 0.5,
          probabilities: { "0": 0.55, "1": 0.45 },
          confidence: 0.1,
        },
      }),
    ];
    const fallback = new FakeDecider();
    const decide = hybridDecider(primary, fallback);

    const result = await run((context) =>
      decide.classify(context, "Which team?", ["a", "b"], "help"),
    );

    expect(result.getStatus()).toBe("FAILED");
    expect(result.getError()?.errorMessage).toContain(
      "The decision model's answer is not a choice",
    );
    expect(fallback.requests).toHaveLength(0);
  });

  it("returns a label reply with a missing answer to the decider unchanged", async () => {
    const primary = new FakeDecider();
    primary.replies = [answers({ o0: noul(0.95) })];
    const fallback = new FakeDecider();
    const decide = hybridDecider(primary, fallback);

    const result = await run((context) =>
      decide.label(context, "Which topics?", ["a", "b"], "help"),
    );

    expect(result.getStatus()).toBe("FAILED");
    expect(result.getError()?.errorMessage).toContain("not a number");
    expect(fallback.requests).toHaveLength(0);
  });

  it("keeps the primary reply when its score equals minScore", async () => {
    const primary = new FakeDecider();
    primary.replies = [answers({ answer: noul(0.8) })];
    const fallback = new FakeDecider();
    const decide = hybridDecider(primary, fallback, 0.8);

    const result = await run((context) =>
      decide.check(context, "Is it urgent?", "help"),
    );

    expect(result.getResult()).toBe(true);
    expect(fallback.requests).toHaveLength(0);
  });

  it("uses a fallback reply even when the fallback score is low", async () => {
    const primary = new FakeDecider();
    primary.replies = [
      answers({ answer: choice("a", { a: 0.5, b: 0.5 }, 0.1) }),
    ];
    const fallback = new FakeDecider();
    fallback.replies = [
      answers({ answer: choice("b", { a: 0.4, b: 0.6 }, 0.2) }),
    ];
    const decide = hybridDecider(primary, fallback);

    const result = await run((context) =>
      decide.classify(context, "Which team?", ["a", "b"], "help"),
    );

    expect(result.getResult()).toBe("b");
    expect(fallback.requests).toHaveLength(1);
  });

  it("forwards the step's abort signal to both transports", async () => {
    let primarySignal: AbortSignal | undefined;
    let fallbackSignal: AbortSignal | undefined;
    const primary: DeciderTransport = async (_request, options) => {
      primarySignal = options.abortSignal;
      return answers({ answer: noul(0.5) });
    };
    const fallback: DeciderTransport = async (_request, options) => {
      fallbackSignal = options.abortSignal;
      return answers({ answer: noul(0.95) });
    };
    const decide = decider({
      transport: fallbackTransport({ primary, fallback, minScore: 0.8 }),
      retryStrategy: noRetry,
    });

    await run((context) => decide.check(context, "Is it urgent?", "x"));

    expect(primarySignal).toBeInstanceOf(AbortSignal);
    expect(fallbackSignal).toBe(primarySignal);
  });

  it("returns a primary error unchanged and does not call the fallback", async () => {
    const primaryError = named("PrimaryError");
    const primary: DeciderTransport = async () => {
      throw primaryError;
    };
    let fallbackCalls = 0;
    const fallback: DeciderTransport = async () => {
      fallbackCalls++;
      return answers({ answer: noul(0.9) });
    };

    const seen = await firstError(
      fallbackTransport({ primary, fallback, minScore: 0.8 }),
    );

    expect(seen).toBe(primaryError);
    expect(fallbackCalls).toBe(0);
  });

  it("returns a fallback error unchanged", async () => {
    const fallbackError = named("FallbackError");
    const primary: DeciderTransport = async () =>
      answers({ answer: noul(0.5) });
    const fallback: DeciderTransport = async () => {
      throw fallbackError;
    };

    const seen = await firstError(
      fallbackTransport({ primary, fallback, minScore: 0.8 }),
    );

    expect(seen).toBe(fallbackError);
  });

  it("keeps both calls in one step and does not repeat them on replay", async () => {
    const primary = new FakeDecider();
    primary.replies = [answers({ answer: noul(0.5) })];
    const fallback = new FakeDecider();
    fallback.replies = [answers({ answer: noul(0.95) })];
    const decide = hybridDecider(primary, fallback);

    const result = await run(async (context) => {
      const answer = await decide.check(context, "Is it urgent?", "x");
      await context.wait({ seconds: 5 });
      return answer;
    });

    expect(result.getResult()).toBe(true);
    expect(deciderHistory(result)).toEqual(["decider.check"]);
    expect(primary.requests).toHaveLength(1);
    expect(fallback.requests).toHaveLength(1);
  });
});

describe("topOptionScore", () => {
  it("returns no score when the reply's answers are not an object", () => {
    const request = requestWith({ type: "noul", instructions: "?" });

    expect(topOptionScore(request, {})).toBeUndefined();
    expect(topOptionScore(request, { answers: "no" })).toBeUndefined();
  });

  it("returns no score when an answer is null", () => {
    const request = requestWith({ type: "noul", instructions: "?" });
    const labelRequest: DeciderRequest = {
      model: "fake",
      state: "help",
      questions: {
        o0: { type: "noul", instructions: "?" },
        o1: { type: "noul", instructions: "?" },
      },
    };

    expect(
      topOptionScore(request, { answers: { answer: null } }),
    ).toBeUndefined();
    expect(
      topOptionScore(labelRequest, {
        answers: { o0: noul(0.9), o1: null },
      }),
    ).toBeUndefined();
  });

  it("returns no score when a requested question is not an object", () => {
    const request = requestWith(null);

    expect(
      topOptionScore(request, answers({ answer: noul(0.9) })),
    ).toBeUndefined();
  });

  it("returns no score for a missing or out-of-range noul", () => {
    const request = requestWith({ type: "noul", instructions: "?" });

    expect(
      topOptionScore(request, answers({ answer: { type: "noul" } })),
    ).toBeUndefined();
    expect(
      topOptionScore(request, answers({ answer: noul(7) })),
    ).toBeUndefined();
  });

  it("returns no score for a choice outside the requested options", () => {
    const request = requestWith({
      type: "choice",
      instructions: "?",
      criteria: { a: null, b: null },
    });

    expect(
      topOptionScore(
        request,
        answers({
          answer: {
            type: "choice",
            choice: "c",
            probabilities: { a: 0.1, b: 0.2 },
          },
        }),
      ),
    ).toBeUndefined();
  });

  it("returns no score when choice criteria are missing or an array", () => {
    const answer = {
      type: "choice",
      choice: "a",
      probabilities: { a: 0.9 },
    };

    expect(
      topOptionScore(requestWith({ type: "choice" }), answers({ answer })),
    ).toBeUndefined();
    expect(
      topOptionScore(
        requestWith({ type: "choice", criteria: ["a", "b"] }),
        answers({ answer }),
      ),
    ).toBeUndefined();
  });

  it("returns no score for a missing or out-of-range score", () => {
    const request = requestWith({
      type: "score",
      instructions: "?",
      criteria: ["low", "high"],
    });

    expect(
      topOptionScore(
        request,
        answers({
          answer: {
            type: "score",
            probabilities: { "0": 0.55, "1": 0.45 },
          },
        }),
      ),
    ).toBeUndefined();
    expect(
      topOptionScore(
        request,
        answers({
          answer: {
            type: "score",
            score: 9,
            probabilities: { "0": 0.55, "1": 0.45 },
          },
        }),
      ),
    ).toBeUndefined();
  });

  it("returns no score when score criteria are not an array", () => {
    const request = requestWith({
      type: "score",
      instructions: "?",
      criteria: "low,high",
    });

    expect(
      topOptionScore(
        request,
        answers({
          answer: {
            type: "score",
            score: 0,
            probabilities: { "0": 0.9 },
          },
        }),
      ),
    ).toBeUndefined();
  });

  it("returns no score for a non-finite probability", () => {
    const request = requestWith({
      type: "choice",
      instructions: "?",
      criteria: { a: null },
    });

    expect(
      topOptionScore(
        request,
        answers({
          answer: {
            type: "choice",
            choice: "a",
            probabilities: { a: -Infinity },
          },
        }),
      ),
    ).toBeUndefined();
  });

  it("returns no score for an unknown answer type", () => {
    const request = requestWith({ type: "other" });

    expect(
      topOptionScore(request, answers({ answer: { type: "other" } })),
    ).toBeUndefined();
  });
});
