import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DeciderError,
  decider,
  inlineTransport,
  type DeciderTransport,
} from "..";
import {
  decodeAnswer,
  getInlineRuntime,
  inlineRuntimeCache,
  renderContent,
  renderQuestion,
  renderState,
  runInlineQuestion,
} from "../inline";

const fixture = join(__dirname, "fixtures", "inline-decider");
const modelDir = join(fixture, "model");

interface ExpectedQuestion {
  kind: string;
  state_text: string;
  question_text: string;
  slot_labels: string[];
  slot_descriptions: string[];
  option_spans: [number, number][];
  n_slots: number;
  state_token_ids: number[];
  question_token_ids: number[];
  token_ids: number[];
  state_offsets: number[][];
  question_offsets: number[][];
  opt_idx: number[];
  positions: number[];
  temperature: number;
  logits: number[];
  probabilities: number[];
  answer: Record<string, unknown>;
}

interface VectorRow {
  case: string;
  request: {
    model: string;
    state: string;
    questions: Record<string, unknown>;
  };
  expected?: {
    answers: Record<string, unknown>;
    questions: Record<string, ExpectedQuestion>;
  };
  error?: {
    type: string;
    status: number;
    reason: string;
    message: string;
  };
}

const rows = readFileSync(join(fixture, "vectors.jsonl"), "utf8")
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(line) as VectorRow);
const successRows = rows.filter((row) => row.error === undefined);
const errorRows = rows.filter((row) => row.error !== undefined);

function requestOf(row: VectorRow): Parameters<DeciderTransport>[0] {
  return row.request;
}

function expectClose(actual: number[], expected: number[]): void {
  expect(actual).toHaveLength(expected.length);
  for (let index = 0; index < expected.length; index++) {
    expect(Math.abs(actual[index] - expected[index])).toBeLessThanOrEqual(1e-5);
  }
}

describe("inlineTransport", () => {
  it("keeps the committed fixture byte-for-byte identical to SHA256SUMS", () => {
    const sums = readFileSync(join(fixture, "SHA256SUMS"), "utf8")
      .trim()
      .split("\n");
    for (const line of sums) {
      const [expected, relative] = line.split("  ");
      const actual = createHash("sha256")
        .update(readFileSync(join(fixture, relative)))
        .digest("hex");
      expect(actual, relative).toBe(expected);
    }
  });

  it("matches every success vector, including ids, option indices and probabilities", async () => {
    const runtime = await getInlineRuntime(modelDir);
    const transport = inlineTransport({ modelDir });
    for (const row of successRows) {
      const response = (await transport(requestOf(row), {})) as {
        answers: Record<string, unknown>;
      };
      expect(response.answers, row.case).toEqual(row.expected?.answers);
      for (const [name, question] of Object.entries(row.request.questions)) {
        const expected = row.expected?.questions[name] as ExpectedQuestion;
        const run = await runInlineQuestion(
          runtime,
          row.request.state,
          question,
        );
        expect(run.kind, `${row.case}/${name}`).toBe(expected.kind);
        expect(run.stateText, `${row.case}/${name}`).toBe(expected.state_text);
        expect(run.questionText, `${row.case}/${name}`).toBe(
          expected.question_text,
        );
        expect(run.slotLabels, `${row.case}/${name}`).toEqual(
          expected.slot_labels,
        );
        expect(run.slotDescriptions, `${row.case}/${name}`).toEqual(
          expected.slot_descriptions,
        );
        expect(run.optionSpans, `${row.case}/${name}`).toEqual(
          expected.option_spans,
        );
        expect(run.nSlots, `${row.case}/${name}`).toBe(expected.n_slots);
        expect(run.stateTokenIds, `${row.case}/${name}`).toEqual(
          expected.state_token_ids,
        );
        expect(run.questionTokenIds, `${row.case}/${name}`).toEqual(
          expected.question_token_ids,
        );
        expect(run.tokenIds, `${row.case}/${name}`).toEqual(expected.token_ids);
        expect(run.stateOffsets, `${row.case}/${name}`).toEqual(
          expected.state_offsets,
        );
        expect(run.questionOffsets, `${row.case}/${name}`).toEqual(
          expected.question_offsets,
        );
        expect(run.optIdx, `${row.case}/${name}`).toEqual(expected.opt_idx);
        expect(run.positions, `${row.case}/${name}`).toEqual(
          expected.positions,
        );
        expect(run.temperature, `${row.case}/${name}`).toBe(
          expected.temperature,
        );
        expectClose(run.logits, expected.logits);
        expectClose(run.probabilities, expected.probabilities);
        expect(run.answer, `${row.case}/${name}`).toEqual(expected.answer);
      }
    }
  }, 30_000);

  it.each(errorRows.map((row) => [row.case, row]))(
    "answers %s with a DeciderError of status 422",
    async (_case, row) => {
      const error = await inlineTransport({ modelDir })(
        requestOf(row),
        {},
      ).then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(DeciderError);
      const deciderError = error as DeciderError;
      expect(deciderError.errorType).toBe(row.error?.type);
      expect(deciderError.status).toBe(row.error?.status);
      expect(deciderError.message).toBe(row.error?.message);
    },
  );

  it("shares one runtime per model folder and ONNX file", async () => {
    inlineRuntimeCache.clear();
    const request: Parameters<DeciderTransport>[0] = {
      model: "tiny-pointer",
      state: "A state.",
      questions: { answer: { type: "noul", instructions: "Is it true?" } },
    };
    const first = inlineTransport({ modelDir });
    const second = inlineTransport({ modelDir });
    await Promise.all([
      first(request, {}),
      second(request, {}),
      first(request, {}),
    ]);
    expect(inlineRuntimeCache.size).toBe(1);
    expect([...inlineRuntimeCache.keys()][0]).toBe(
      `${modelDir}\u0000pointer-fp32.onnx`,
    );
  });

  it("answers every question of a label call in one request", async () => {
    const context = {
      step: (_name: string, fn: (ctx: unknown) => Promise<unknown>) =>
        fn({ signal: new AbortController().signal }),
    } as unknown as Parameters<ReturnType<typeof decider>["label"]>[0];
    const decide = decider({
      transport: inlineTransport({ modelDir }),
      threshold: 0.47,
    });
    const labels = await decide.label(
      context,
      "Which labels apply?",
      ["refund", "billing", "technical", "shipping"],
      "The customer was charged twice and wants the second charge returned.",
    );
    expect(labels).toEqual(["refund", "billing", "technical", "shipping"]);
  });

  it("stops between awaits when the signal aborts", async () => {
    const runtime = await getInlineRuntime(modelDir);
    const reason = new Error("The caller stopped waiting.");
    const controller = new AbortController();
    controller.abort(reason);
    const error = await runInlineQuestion(
      runtime,
      "A state.",
      { type: "noul", instructions: "Is it true?" },
      controller.signal,
    ).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBe(reason);
  });

  it("renders values, state, and multi-line option descriptions", () => {
    expect(renderContent(null)).toBe("");
    expect(renderContent(undefined)).toBe("");
    expect(renderContent("  text \n")).toBe("text");
    expect(renderContent({ greeting: "héllo" })).toBe(
      '{\n  "greeting": "héllo"\n}',
    );
    expect(renderState(" hi ")).toBe("<state>\nhi\n</state>\n");
    const rendered = renderQuestion({
      type: "choice",
      instructions: " Pick one. ",
      criteria: { first: " one\n two ", second: null },
    });
    expect(rendered.text).toBe(
      '<question type="choice">\nSelect exactly one option.\nPick one.\n<options>\n1. first — one two\n2. second\n</options>\n</question>\n<answer>',
    );
    expect(rendered.slotDescriptions).toEqual(["one two", ""]);
    expect(rendered.optionSpans).toEqual([
      [72, 90],
      [91, 100],
    ]);
  });

  it("uses temperature_by_kind and handles a one-option confidence", () => {
    const question = {
      kind: "choice" as const,
      text: "",
      slotLabels: ["only"],
      slotDescriptions: [""],
      optionSpans: [] as [number, number][],
      nSlots: 1,
    };
    const decoded = decodeAnswer(question, [2], {}, 0);
    expect(decoded.temperature).toBe(1);
    expect(decoded.answer).toEqual({
      type: "choice",
      choice: "only",
      probabilities: { only: 1 },
      confidence: 1,
    });
    const hot = decodeAnswer(
      {
        ...question,
        kind: "noul",
        slotLabels: ["false", "true"],
        nSlots: 2,
      },
      [1, 2],
      { temperature: 1, temperature_by_kind: { noul: 2 } },
      0,
    );
    expect(hot.temperature).toBe(2);
    expect(hot.answer).toEqual({ type: "noul", noul: 0.6225 });
  });

  it("rejects a model folder with another head type", async () => {
    const {
      cpSync,
      mkdtempSync,
      readFileSync: readFile,
      rmSync,
      writeFileSync,
    } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const copy = mkdtempSync(join(tmpdir(), "inline-head-"));
    try {
      cpSync(modelDir, copy, { recursive: true });
      const config = JSON.parse(
        readFile(join(copy, "strands_decider_config.json"), "utf8"),
      );
      writeFileSync(
        join(copy, "strands_decider_config.json"),
        JSON.stringify({ ...config, head_type: "token_readout" }),
      );
      const error = await getInlineRuntime(copy).then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(DeciderError);
      expect((error as Error).message).toContain("pointer model folder");
    } finally {
      rmSync(copy, { recursive: true, force: true });
      inlineRuntimeCache.clear();
    }
  });
});
