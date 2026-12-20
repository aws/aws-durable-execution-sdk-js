import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { once, sdkLoadError } from "./aws-sdk";
import { DeciderError } from "./errors";
import type { DeciderTransport, InlineConfig } from "./types";

const CONTRACT_VERSION = "1.0.0";
const NOUL_SLOT_LABELS = ["false", "true"];
const NOUL_DEFAULT_CRITERIA: Record<string, string> = {
  false: "the statement does not hold for this state",
  true: "the statement holds for this state",
};

const loadTokenizerModule = once(() =>
  import("tokenizers").catch(sdkLoadError("tokenizers", "inlineTransport()")),
);

const loadOnnxModule = once(() =>
  import("onnxruntime-node").catch(
    sdkLoadError("onnxruntime-node", "inlineTransport()"),
  ),
);

interface ModelConfig {
  contract_version?: string;
  prompt_revision?: string;
  head_type?: string;
  onnx_file?: string;
  max_length?: number;
  ordinal_smoothing?: number;
}

interface Calibration {
  max_length?: number;
  temperature?: number;
  temperature_by_kind?: Record<string, number>;
  ordinal_smoothing?: number;
  force_bos?: boolean;
}

type Kind = "noul" | "choice" | "score";

/**
 * The small part of a tokenizer that the transport uses. It is structural so
 * the optional `tokenizers` types stay out of the published declarations.
 */
interface TokenizerEncoding {
  getIds(): number[];
  getOffsets(): number[][];
}

interface TokenizerLike {
  encode(
    sentence: string,
    pair: null,
    encodeOptions: { addSpecialTokens: boolean },
  ): Promise<TokenizerEncoding>;
}

/**
 * The small part of an ONNX session that the transport uses. It is
 * structural so the optional `onnxruntime-node` types stay out of the
 * published declarations.
 */
interface SessionLike {
  run(
    feeds: Record<string, unknown>,
  ): Promise<Record<string, { data: unknown }>>;
}

/** The loaded files and inference session of one model folder. */
export interface InlineRuntime {
  tokenizer: TokenizerLike;
  session: SessionLike;
  maxLength: number;
  ordinalSmoothing: number;
  calibration: Calibration;
}

/** The result of one question, with the intermediate values of the contract. */
export interface InlineQuestionRun {
  kind: Kind;
  stateText: string;
  questionText: string;
  slotLabels: string[];
  slotDescriptions: string[];
  optionSpans: [number, number][];
  nSlots: number;
  stateTokenIds: number[];
  questionTokenIds: number[];
  tokenIds: number[];
  stateOffsets: number[][];
  questionOffsets: number[][];
  optIdx: number[];
  positions: number[];
  temperature: number;
  logits: number[];
  probabilities: number[];
  answer: Record<string, unknown>;
}

/**
 * One runtime per model folder and ONNX file, shared by every transport in
 * the process. A failed load is not cached, so a later call tries again.
 *
 * @internal
 */
export const inlineRuntimeCache = new Map<string, Promise<InlineRuntime>>();

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8"));
}

function modelConfigOf(value: unknown): ModelConfig {
  const config = value as ModelConfig;
  if (
    config.contract_version !== CONTRACT_VERSION ||
    config.head_type !== "pointer" ||
    typeof config.onnx_file !== "string" ||
    config.onnx_file.length === 0
  ) {
    throw new DeciderError(
      `inlineTransport() needs a Strands Decider pointer model folder with contract_version "${CONTRACT_VERSION}" and onnx_file.`,
    );
  }
  return config;
}

async function createRuntime(
  modelDir: string,
  config: ModelConfig,
): Promise<InlineRuntime> {
  const calibration = (await readJson(
    join(modelDir, "calibration.json"),
  )) as Calibration;
  const { Tokenizer } = await loadTokenizerModule();
  const tokenizer = Tokenizer.fromFile(join(modelDir, "tokenizer.json"));
  // The contract disables padding and truncation once, at load time. A
  // tokenizer is shared by concurrent calls, so per-call settings would race.
  tokenizer.disableTruncation();
  tokenizer.disablePadding();
  const ort = await loadOnnxModule();
  const session = await ort.InferenceSession.create(
    join(modelDir, config.onnx_file as string),
  );
  return {
    tokenizer,
    session,
    maxLength: calibration.max_length ?? config.max_length ?? 4096,
    ordinalSmoothing:
      calibration.ordinal_smoothing ?? config.ordinal_smoothing ?? 0,
    calibration,
  };
}

/**
 * Loads one model folder, or returns the runtime that is already loading or
 * loaded for it.
 *
 * @internal
 */
export async function getInlineRuntime(
  modelDir: string,
): Promise<InlineRuntime> {
  // One folder can be named with `/.` or a symlink. The filesystem resolves
  // those spellings, so the cache key must resolve them too.
  const canonicalDir = await realpath(modelDir);
  // The config names the ONNX file, so read it before the cache key is known.
  const config = modelConfigOf(
    await readJson(join(canonicalDir, "strands_decider_config.json")),
  );
  const key = `${canonicalDir}\u0000${config.onnx_file}`;
  let runtime = inlineRuntimeCache.get(key);
  if (!runtime) {
    runtime = createRuntime(canonicalDir, config).catch((error: unknown) => {
      inlineRuntimeCache.delete(key);
      throw error;
    });
    inlineRuntimeCache.set(key, runtime);
  }
  return runtime;
}

/**
 * Renders a value as the contract specifies: null is empty, a string is
 * trimmed, and any other value is pretty-printed JSON with literal non-ASCII
 * characters.
 *
 * @internal
 */
export function renderContent(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "string") {
    return trimPythonWhitespace(value);
  }
  return JSON.stringify(value, null, 2);
}

/** Renders the state part of the prompt. @internal */
export function renderState(state: unknown): string {
  return `<state>\n${renderContent(state)}\n</state>\n`;
}

/**
 * Python `str.strip()` and `str.split()` use the Unicode whitespace set,
 * which differs from JavaScript `trim()` and `\s`. U+0085 is whitespace to
 * Python but not to JavaScript, and U+FEFF is the other way around.
 */
function isPythonWhitespace(codePoint: number): boolean {
  return (
    (codePoint >= 0x09 && codePoint <= 0x0d) ||
    (codePoint >= 0x1c && codePoint <= 0x20) ||
    codePoint === 0x85 ||
    codePoint === 0xa0 ||
    codePoint === 0x1680 ||
    (codePoint >= 0x2000 && codePoint <= 0x200a) ||
    codePoint === 0x2028 ||
    codePoint === 0x2029 ||
    codePoint === 0x202f ||
    codePoint === 0x205f ||
    codePoint === 0x3000
  );
}

function trimPythonWhitespace(value: string): string {
  const chars = Array.from(value);
  let start = 0;
  let end = chars.length;
  while (
    start < end &&
    isPythonWhitespace(chars[start].codePointAt(0) as number)
  ) {
    start++;
  }
  while (
    end > start &&
    isPythonWhitespace(chars[end - 1].codePointAt(0) as number)
  ) {
    end--;
  }
  return chars.slice(start, end).join("");
}

/** Python `" ".join(value.split())`: trim and collapse whitespace runs. */
function collapsePythonWhitespace(value: string): string {
  let result = "";
  let pendingSpace = false;
  for (const char of value) {
    if (isPythonWhitespace(char.codePointAt(0) as number)) {
      pendingSpace = true;
    } else {
      if (pendingSpace && result.length > 0) {
        result += " ";
      }
      result += char;
      pendingSpace = false;
    }
  }
  return result;
}

function optionBlock(pairs: [string, string][]): {
  block: string;
  spans: [number, number][];
} {
  const lines: string[] = [];
  const spans: [number, number][] = [];
  let cursor = 0;
  pairs.forEach(([name, rawDescription], index) => {
    const description = collapsePythonWhitespace(rawDescription);
    const line = `${index + 1}. ${name}${description ? ` — ${description}` : ""}`;
    lines.push(line);
    const length = Array.from(line).length;
    spans.push([cursor, cursor + length]);
    cursor += length + 1;
  });
  return { block: lines.join("\n"), spans };
}

export interface RenderedQuestion {
  kind: Kind;
  text: string;
  slotLabels: string[];
  slotDescriptions: string[];
  optionSpans: [number, number][];
  nSlots: number;
}

/**
 * Renders the question part of the prompt, with code-point option spans.
 *
 * @internal
 */
export function renderQuestion(question: unknown): RenderedQuestion {
  const raw = question as {
    type?: unknown;
    instructions?: unknown;
    criteria?: unknown;
  };
  const instructions = renderContent(raw.instructions);
  const kind = raw.type;
  let pairs: [string, string][];
  let header: string;
  if (kind === "noul") {
    const criteria = {
      ...NOUL_DEFAULT_CRITERIA,
      ...(raw.criteria as Record<string, unknown> | undefined),
    };
    pairs = NOUL_SLOT_LABELS.map((label) => [
      label,
      renderContent(criteria[label]),
    ]);
    header = "Decide whether the statement is true of the state.";
  } else if (kind === "choice") {
    pairs = Object.entries(raw.criteria as Record<string, unknown>).map(
      ([name, description]) => [name, renderContent(description)],
    );
    header = "Select exactly one option.";
  } else if (kind === "score") {
    pairs = (raw.criteria as unknown[]).map((description, index) => [
      String(index),
      renderContent(description),
    ]);
    header = "Rate the state against the ordered levels below (lowest first).";
  } else {
    throw new Error(`Unknown question type: ${String(kind)}`);
  }
  const { block, spans } = optionBlock(pairs);
  const prefix = `<question type="${kind}">\n${header}\n${instructions}\n<options>\n`;
  const text = `${prefix}${block}\n</options>\n</question>\n<answer>`;
  const base = Array.from(prefix).length;
  return {
    kind,
    text,
    slotLabels: pairs.map(([name]) => name),
    slotDescriptions: pairs.map(([, description]) =>
      collapsePythonWhitespace(description),
    ),
    optionSpans: spans.map(([start, end]) => [base + start, base + end]),
    nSlots: pairs.length,
  };
}

/**
 * Finds the last token that lies fully inside each option span.
 *
 * @internal
 */
export function optionTokenIndex(
  offsets: number[][],
  spans: [number, number][],
): number[] {
  return spans.map(([start, end]) => {
    let last = -1;
    offsets.forEach(([lo, hi], index) => {
      if (hi > lo && lo >= start && hi <= end) {
        last = index;
      }
    });
    if (last < 0) {
      throw new DeciderError(
        `option span (${start},${end}) has no tokens left; the prompt was truncated through its option list`,
        { status: 422 },
      );
    }
    return last;
  });
}

function clamp(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function deriveConfidence(probabilities: number[]): number {
  const n = probabilities.length;
  if (n <= 1) {
    return 1;
  }
  return clamp((n * Math.max(...probabilities) - 1) / (n - 1));
}

function deriveScoreConfidence(
  probabilities: number[],
  ordinalSmoothing: number,
): number {
  const n = probabilities.length;
  if (n <= 1) {
    return 1;
  }
  const total = probabilities.reduce((sum, value) => sum + value, 0);
  if (total <= 0) {
    return 0;
  }
  const p = probabilities.map((value) => value / total);
  const mean = p.reduce((sum, value, index) => sum + index * value, 0);
  const variance = p.reduce(
    (sum, value, index) => sum + value * (index - mean) ** 2,
    0,
  );
  const sigma = Math.sqrt(variance);
  const sigmaMax = (n - 1) / 2;
  const sigmaFloor = ordinalSmoothing > 0 ? Math.sqrt(ordinalSmoothing) : 0;
  if (sigmaMax <= sigmaFloor) {
    return sigma <= sigmaFloor ? 1 : 0;
  }
  return clamp((sigmaMax - sigma) / (sigmaMax - sigmaFloor));
}

function round4(value: number): number {
  return Number(value.toFixed(4));
}

interface DecodedAnswer {
  answer: Record<string, unknown>;
  probabilities: number[];
  temperature: number;
}

/**
 * Turns the ONNX logits into the contract's answer object.
 *
 * @internal
 */
export function decodeAnswer(
  question: RenderedQuestion,
  logits: number[],
  calibration: Calibration,
  ordinalSmoothing: number,
): DecodedAnswer {
  const byKind = calibration.temperature_by_kind ?? {};
  const temperature = Number(
    byKind[question.kind] ?? calibration.temperature ?? 1,
  );
  let scaled = logits
    .slice(0, question.nSlots)
    .map((value) => Number(value) / Math.max(temperature, 1e-6));
  const max = Math.max(...scaled);
  scaled = scaled.map((value) => value - max);
  const exp = scaled.map((value) => Math.exp(value));
  const sum = exp.reduce((total, value) => total + value, 0);
  const probabilities = exp.map((value) => value / sum);

  if (question.kind === "noul") {
    const index = question.slotLabels.indexOf("true");
    return {
      answer: { type: "noul", noul: round4(probabilities[index]) },
      probabilities,
      temperature,
    };
  }
  if (question.kind === "choice") {
    const byName = new Map(
      question.slotLabels.map((name, index) => [name, probabilities[index]]),
    );
    let best = question.slotLabels[0];
    for (const name of question.slotLabels) {
      if ((byName.get(name) as number) > (byName.get(best) as number)) {
        best = name;
      }
    }
    return {
      answer: {
        type: "choice",
        choice: best,
        probabilities: Object.fromEntries(
          question.slotLabels.map((name) => [
            name,
            round4(byName.get(name) as number),
          ]),
        ),
        confidence: round4(deriveConfidence([...byName.values()])),
      },
      probabilities,
      temperature,
    };
  }
  const byLevel = new Map(
    question.slotLabels.map((label, index) => [label, probabilities[index]]),
  );
  const expected = question.slotLabels.reduce(
    (total, level) =>
      total + Number.parseInt(level, 10) * (byLevel.get(level) as number),
    0,
  );
  const ordered: Record<string, number> = {};
  for (let level = 0; level < byLevel.size; level++) {
    ordered[String(level)] = byLevel.get(String(level)) as number;
  }
  const legend: Record<string, string> = {};
  question.slotLabels
    .map((level, index): [string, string] => [
      level,
      question.slotDescriptions[index],
    ])
    .sort((a, b) => Number.parseInt(a[0], 10) - Number.parseInt(b[0], 10))
    .forEach(([level, description]) => {
      legend[level] = description;
    });
  return {
    answer: {
      type: "score",
      score: round4(expected),
      legend,
      probabilities: Object.fromEntries(
        Object.entries(ordered).map(([level, probability]) => [
          level,
          round4(probability),
        ]),
      ),
      confidence: round4(
        deriveScoreConfidence(Object.values(ordered), ordinalSmoothing),
      ),
    },
    probabilities,
    temperature,
  };
}

function checkAborted(abortSignal: AbortSignal | undefined): void {
  abortSignal?.throwIfAborted();
}

/**
 * Runs one question against the model.
 *
 * @internal
 */
export async function runInlineQuestion(
  runtime: InlineRuntime,
  state: unknown,
  question: unknown,
  abortSignal?: AbortSignal,
): Promise<InlineQuestionRun> {
  const rendered = renderQuestion(question);
  const stateText = renderState(state);
  const questionEncoding = await runtime.tokenizer.encode(rendered.text, null, {
    addSpecialTokens: false,
  });
  const stateEncoding = await runtime.tokenizer.encode(stateText, null, {
    addSpecialTokens: true,
  });
  checkAborted(abortSignal);
  const stateTokenIds = stateEncoding.getIds();
  const questionTokenIds = questionEncoding.getIds();
  const stateOffsets = stateEncoding.getOffsets();
  const questionOffsets = questionEncoding.getOffsets();
  if (stateTokenIds.length + questionTokenIds.length > runtime.maxLength) {
    throw new DeciderError(
      `prompt of ${stateTokenIds.length + questionTokenIds.length} tokens (${stateTokenIds.length} state + ${questionTokenIds.length} question) exceeds the context window of ${runtime.maxLength} tokens`,
      { status: 422 },
    );
  }
  const optIdx = optionTokenIndex(questionOffsets, rendered.optionSpans);
  const positions = optIdx.map((index) => stateTokenIds.length + index);
  const tokenIds = stateTokenIds.concat(questionTokenIds);
  const ort = await loadOnnxModule();
  const feeds = {
    input_ids: new ort.Tensor(
      "int64",
      BigInt64Array.from(tokenIds, (id) => BigInt(id)),
      [1, tokenIds.length],
    ),
    attention_mask: new ort.Tensor(
      "int64",
      BigInt64Array.from(tokenIds, () => 1n),
      [1, tokenIds.length],
    ),
    n_slots: new ort.Tensor(
      "int64",
      BigInt64Array.from([BigInt(rendered.nSlots)]),
      [1],
    ),
    opt_idx: new ort.Tensor(
      "int64",
      BigInt64Array.from(positions, (position) => BigInt(position)),
      [1, positions.length],
    ),
  };
  const output = await runtime.session.run(feeds);
  checkAborted(abortSignal);
  const logits = Array.from(output.logits.data as ArrayLike<number>, Number);
  const decoded = decodeAnswer(
    rendered,
    logits,
    runtime.calibration,
    runtime.ordinalSmoothing,
  );
  return {
    kind: rendered.kind,
    stateText,
    questionText: rendered.text,
    slotLabels: rendered.slotLabels,
    slotDescriptions: rendered.slotDescriptions,
    optionSpans: rendered.optionSpans,
    nSlots: rendered.nSlots,
    stateTokenIds,
    questionTokenIds,
    tokenIds,
    stateOffsets,
    questionOffsets,
    optIdx,
    positions,
    temperature: decoded.temperature,
    logits,
    probabilities: decoded.probabilities,
    answer: decoded.answer,
  };
}

/**
 * Returns a transport that runs a Strands Decider pointer model in this
 * process, through `onnxruntime-node` and `tokenizers`.
 *
 * @remarks
 * The model folder holds `strands_decider_config.json`, `tokenizer.json`,
 * `calibration.json`, and the ONNX file that the config names. The transport
 * reads the contract version, prompt revision, window, temperatures, and
 * ordinal smoothing from those files. It does not download a model.
 *
 * Each process loads one tokenizer and one ONNX session per model folder and
 * ONNX file. The first call loads them, and concurrent calls share the load.
 * Calls then run ONNX inference concurrently. Native inference cannot be
 * cancelled; the transport checks `abortSignal` between its awaits.
 *
 * `onnxruntime-node` and `tokenizers` are optional peer dependencies. Without
 * one of them, a call fails with an `AiError` that names the package.
 *
 * ```typescript
 * const decide = decider({
 *   transport: inlineTransport({ modelDir: "./strands-decider" }),
 * });
 * ```
 *
 * @param config - The model folder.
 *
 * @public
 *
 * @experimental This function is experimental and may be changed or removed in future releases.
 */
export function inlineTransport(config: InlineConfig): DeciderTransport {
  return async (request, { abortSignal }) => {
    checkAborted(abortSignal);
    const runtime = await getInlineRuntime(config.modelDir);
    checkAborted(abortSignal);
    const answers: Record<string, Record<string, unknown>> = {};
    for (const [name, question] of Object.entries(request.questions)) {
      const run = await runInlineQuestion(
        runtime,
        request.state,
        question,
        abortSignal,
      );
      answers[name] = run.answer;
    }
    checkAborted(abortSignal);
    return { answers };
  };
}
