# Shared tiny fixture for the inline decider transport

This directory is the single conformance fixture for the JS and Python inline transports. The bytes are generated once. Both SDK authors copy the directory unchanged and check `SHA256SUMS`.

The model uses random weights and a synthetic tokenizer. Its answers test transport mechanics only. They say nothing about answer quality.

## Contents

```
fixture/
  README.md
  SHA256SUMS
  vectors.jsonl
  model/
    strands_decider_config.json
    calibration.json
    tokenizer.json
    pointer-fp32.onnx
```

`vectors.jsonl` has 10 cases. Each line is one JSON object. The fixture is about 0.70 MB.

| Case | Coverage |
|---|---|
| `noul-basic` | One noul question. |
| `choice-2` | Two choices. The shipping description contains 🚚, which checks code-point offsets. |
| `choice-10` | Ten choices with descriptions. |
| `choice-24` | Twenty-four bare choice labels. |
| `choice-255` | The maximum 255 choices. The prompt has 1,852 tokens. |
| `score-2` | Two score levels. |
| `score-10` | Ten score levels. |
| `label-multi` | Four noul questions in one request, named `o0` through `o3`. |
| `error-over-window` | A 2,111-token state and a 64-token question exceed `max_length` 2,048. |
| `error-empty-option-span` | The first option line produces no token inside its span. |

Every `request.state` is a string. Every request has the `{model, state, questions}` shape that `decider()` sends. `model` is `"tiny-pointer"` in every case. The transport's configured model folder determines the model, not this label.

### Success rows

`expected.answers` is the exact reply that the transport must return. `expected.questions` holds the intermediate values for each question name:

- `kind`, `state_text`, `question_text`
- `slot_labels`, `slot_descriptions`, `option_spans`, `n_slots`
- `state_token_ids`, `question_token_ids`, `token_ids`
- `state_offsets`, `question_offsets`
- `state_token_count`, `opt_idx`, `positions`
- `temperature`, `logits`, `probabilities`, `answer`

`opt_idx` is question-relative. `positions` is the absolute ONNX `opt_idx` input. `logits` and `probabilities` are unrounded. `answer` is the rounded answer object.

### Error rows

`error` holds `type`, `status`, `reason`, and `message`. Both error cases expect `DeciderError`, status 422. `expected` holds the token counts available before the error. The empty-span row also holds the question offsets and option spans.

The tokenizer has one test-only normalizer rule. It removes a line matching `\d+\. __EMPTY_SPAN__`. The request still contains that text and the renderer still records its span. The tokenizer produces no token inside the span. This exercises the same empty-span check that protects a real option after tokenizer normalization.

## Generation

`tools/generate_fixture.py` writes the model files and `vectors.jsonl`. It copies the fp32 ONNX bytes from the mechanics fixture, adds the test-only normalizer to the tokenizer, writes the runtime config and calibration, and computes every expected value through `inline/lambda_handler.py`.

Run this exact command from `/home/parpooya/docs/llm-helpers/small-decider/inline-transport`:

```bash
/home/parpooya/scratch/inline-decider/venv/bin/python \
  tools/generate_fixture.py \
  --source-model /home/parpooya/scratch/inline-decider/tiny/model \
  --lambda-handler /home/parpooya/docs/llm-helpers/small-decider/inline/lambda_handler.py \
  --out fixture
```

The command does not overwrite this README or `SHA256SUMS`.

### Source artifacts

`make_tiny_fixture.py` generated the random checkpoint and synthetic tokenizer under `/home/parpooya/scratch/inline-decider/tiny/`. `export_onnx.py` exported the fp32 ONNX graph. The source generation used seed 0 and torch 2.16.0+cpu. The source ONNX SHA-256 is `0ad597b9d357091fc343f1d1d0e700ad221d154094c301fd869a14b08617f020`. The fixture copies those ONNX bytes unchanged.

The fixture tokenizer starts from the source tokenizer with SHA-256 `2b2f49182c7f931c705b26871c2ca7ca281a7292296b70cb8a195587675c9233`. The generator then adds the empty-span normalizer and writes compact JSON.

The source calibration used `max_length` 512. The fixture uses 2,048 so the 255-option case fits. The exported graph has dynamic sequence axes and accepts the longer prompt. The random weights produce arbitrary answers at this length.

### Tool versions for generation and Python verification

| Tool | Version |
|---|---|
| Python | 3.12.16 |
| onnxruntime | 1.32.0 |
| tokenizers | 0.23.3 |
| numpy | 2.5.5 |

## License note

The fixture contains no pretrained weights and no upstream tokenizer model. `make_tiny_fixture.py` generated the torso, LoRA factors, and pointer head from random numbers. The tokenizer is a byte-level BPE trained on synthetic prompt strings in that script. No Google Gemma weights or Gemma tokenizer data are included. No Gemma license attaches to these files.

The ONNX graph structure comes from a randomly initialized Gemma 3 text configuration. It is test data, not a model release. Use it only for transport tests.

## Comparison rule

Use these rules when comparing a transport with the fixture.

1. Compare `state_token_ids`, `question_token_ids`, `token_ids`, `state_offsets`, `question_offsets`, `option_spans`, `slot_labels`, `slot_descriptions`, `opt_idx`, `positions`, and `n_slots` exactly. Array order matters.
2. Compare `logits` and `probabilities` element by element. Each absolute difference must be at most `0.00001`. The arrays must have the same length. Use the pinned runtime versions above for a stable margin.
3. Compare each answer object exactly. The key set must match the contract. Every number must have the same JSON numeric value. Do not add `timing_ms` or `tokens`.
4. Compare the `answers` map keys exactly. For a multi-question request, every question name must be present.
5. For an error case, compare `type`, `status`, `reason`, and `message` exactly. The transport must raise `DeciderError` with status 422.
6. Use the request's string state exactly as provided. Do not add structured-state serialization tests to this fixture.

The answer values depend on rounding. If another runtime version moves a value across a 4-decimal rounding boundary, the answer comparison fails even when the logits are close. Use the versions listed here for conformance runs.

## Verification

### Python reference path

Run from `/home/parpooya/docs/llm-helpers/small-decider/inline-transport`:

```bash
/home/parpooya/scratch/inline-decider/venv/bin/python \
  tools/verify_fixture.py \
  --fixture fixture \
  --lambda-handler /home/parpooya/docs/llm-helpers/small-decider/inline/lambda_handler.py
```

Result on 2026-12-20: **pass**. All 10 cases passed, including 11 question runs and 2 error cases. The maximum absolute logit difference was 0.0. The maximum absolute probability difference was 0.0.

### JS npm path

Install the JS runtime packages in a scratch directory outside any SDK repository:

```bash
mkdir -p /home/parpooya/scratch/inline-transport-js-verify
cd /home/parpooya/scratch/inline-transport-js-verify
npm init -y
npm install --no-audit --no-fund onnxruntime-node@1.31.1 tokenizers@0.23.2
node /home/parpooya/docs/llm-helpers/small-decider/inline-transport/tools/verify_fixture.cjs \
  /home/parpooya/docs/llm-helpers/small-decider/inline-transport/fixture
```

Result on 2026-12-20 with Node `v24.22.3`, `onnxruntime-node@1.31.1`, and `tokenizers@0.23.2`: **pass**. All 10 cases passed, including 11 question runs and 2 error cases. The maximum absolute logit difference was 0.0. The maximum absolute probability difference was `4.163336342344337e-17`. Token ids, offsets, option spans, option indices, answers, and error messages matched exactly.

## Integrity

`SHA256SUMS` covers every file in this directory except `SHA256SUMS` itself. Verify from this directory:

```bash
sha256sum -c SHA256SUMS
```