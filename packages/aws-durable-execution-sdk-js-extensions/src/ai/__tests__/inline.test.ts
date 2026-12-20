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
  state_token_count: number;
  opt_idx: number[];
  positions: number[];
  temperature: number;
  logits: number[];
  probabilities: number[];
  answer: Record<string, unknown>;
}

interface ExpectedError {
  state_token_count: number;
  question_token_count: number;
}

interface VectorRow {
  case: string;
  request: {
    model: string;
    state: string;
    questions: Record<string, unknown>;
  };
  expected?:
    | {
        answers: Record<string, unknown>;
        questions: Record<string, ExpectedQuestion>;
      }
    | ExpectedError;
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
      const expectedRow = row.expected as {
        answers: Record<string, unknown>;
        questions: Record<string, ExpectedQuestion>;
      };
      const response = (await transport(requestOf(row), {})) as {
        answers: Record<string, unknown>;
      };
      expect(response.answers, row.case).toStrictEqual(expectedRow.answers);
      for (const [name, question] of Object.entries(row.request.questions)) {
        const expected = expectedRow.questions[name];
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
        expect(run.stateTokenIds.length, `${row.case}/${name}`).toBe(
          expected.state_token_count,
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
        expect(run.answer, `${row.case}/${name}`).toStrictEqual(
          expected.answer,
        );
      }
    }
  }, 30_000);

  it.each(errorRows.map((row) => [row.case, row]))(
    "answers %s with a DeciderError of status 422",
    async (_case, row) => {
      const expected = row.expected as ExpectedError;
      const runtime = await getInlineRuntime(modelDir);
      const rendered = renderQuestion(row.request.questions.answer);
      const questionEncoding = await runtime.tokenizer.encode(
        rendered.text,
        null,
        { addSpecialTokens: false },
      );
      const stateEncoding = await runtime.tokenizer.encode(
        renderState(row.request.state),
        null,
        { addSpecialTokens: true },
      );
      expect(stateEncoding.getIds()).toHaveLength(expected.state_token_count);
      expect(questionEncoding.getIds()).toHaveLength(
        expected.question_token_count,
      );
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
    const second = inlineTransport({ modelDir: `${modelDir}/.` });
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

  it("keys the runtime cache by ONNX filename", async () => {
    inlineRuntimeCache.clear();
    const { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } =
      await import("node:fs");
    const { tmpdir } = await import("node:os");
    const copy = mkdtempSync(join(tmpdir(), "inline-onnx-"));
    try {
      cpSync(modelDir, copy, { recursive: true });
      cpSync(join(copy, "pointer-fp32.onnx"), join(copy, "pointer-copy.onnx"));
      const first = await getInlineRuntime(copy);
      const config = JSON.parse(
        readFileSync(join(copy, "strands_decider_config.json"), "utf8"),
      );
      writeFileSync(
        join(copy, "strands_decider_config.json"),
        JSON.stringify({ ...config, onnx_file: "pointer-copy.onnx" }),
      );
      const second = await getInlineRuntime(copy);
      expect(second).not.toBe(first);
      expect(inlineRuntimeCache.size).toBe(2);
      expect(
        [...inlineRuntimeCache.keys()]
          .map((key) => key.split("\u0000")[1])
          .sort(),
      ).toEqual(["pointer-copy.onnx", "pointer-fp32.onnx"]);
    } finally {
      rmSync(copy, { recursive: true, force: true });
      inlineRuntimeCache.clear();
    }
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

  it("matches Python whitespace for trimming and collapsing", () => {
    const pythonWhitespace = [
      0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x85, 0xa0,
      0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007,
      0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
    ];
    for (const codePoint of pythonWhitespace) {
      const char = String.fromCodePoint(codePoint);
      const label = `U+${codePoint.toString(16).padStart(4, "0")}`;
      expect(renderContent(`${char}hello${char}`), label).toBe("hello");
      const rendered = renderQuestion({
        type: "choice",
        instructions: "Q",
        criteria: { option: `left${char}right` },
      });
      expect(rendered.slotDescriptions[0], label).toBe("left right");
    }
    expect(renderContent("\u0085hello\u0085")).toBe("hello");
    expect(renderContent("\uFEFFhello\uFEFF")).toBe("\uFEFFhello\uFEFF");
    const bom = renderQuestion({
      type: "choice",
      instructions: "Q",
      criteria: { option: "left\uFEFFright" },
    });
    expect(bom.slotDescriptions[0]).toBe("left\uFEFFright");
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
    expect(decoded.answer).toStrictEqual({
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
    expect(hot.answer).toStrictEqual({ type: "noul", noul: 0.6225 });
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
