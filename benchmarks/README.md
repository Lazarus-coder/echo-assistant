# Does Echo retrieve the right memory?

On 382 held-out questions, Echo 1.0.0 brought an annotated evidence turn into the first six results **321 times (84.0%)**, up from 310 (81.2%). A matching session alone is a weaker signal. A session can contain dozens of irrelevant turns.

This is an offline diagnostic of [Echo's retrieval function](../lib/memory.mjs) using the public [LongMemEval_S cleaned dataset](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned) (MIT). The [authors' evaluation](https://github.com/xiaowu0162/LongMemEval) also measures answering questions about long histories. These results measure retrieval only. They cannot establish answer accuracy, memory extraction quality, or whether a proactive interruption is welcome.

## Held-out results

| Metric | Baseline `3f13a7c` | 1.0.0 |
|---|---:|---:|
| First result from a relevant session | 311/382 | 324/382 |
| Any relevant session in the first six | 361/382 | 366/382 |
| All relevant sessions in the first six | 286/382 | 294/382 |
| Mean fraction of relevant sessions found per query | 84.61% | 86.38% |
| At least one annotated evidence turn in the first six | 310/382 | 321/382 |

Preference questions remain difficult. Echo retrieved evidence for 13 of 22. For questions about time, all relevant sessions appeared in 71 of 105 cases, down from 74. The test counts matches, even when later evidence contradicts an earlier statement. The corpus is English and does not evaluate Chinese retrieval.

## Reproduce locally

Use Node.js 22.13+ after installing the locked dependencies. Download the pinned 265 MiB file outside the repository. The runner verifies its SHA-256 digest, uses an isolated temporary profile, blocks model requests and outputs only aggregate counts. No dataset or user data is bundled with Echo.

```sh
work="$(mktemp -d)"
curl -fL --retry 3 'https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/98d7416c24c778c2fee6e6f3006e7a073259d48f/longmemeval_s_cleaned.json' -o "$work/longmem.json"
node benchmarks/longmemeval.mjs "$work/longmem.json" dev
node benchmarks/longmemeval.mjs "$work/longmem.json" test
```

For the baseline, copy the same runner to `benchmarks/` in a clean checkout of `3f13a7c` and run the same commands. The comparison used Node 22.22 on macOS. The primary metric was fixed before scoring the test split.

- Read all 500 histories. Use the first SHA-256 byte of each question ID modulo five to assign development (zero) or test (other) **by question**, without assuming independent source conversations. Exclude 30 abstention cases without a positive retrieval target. Development had 88 scored questions and five exclusions. Test had 382 and 25.
- Index each user and assistant turn independently, folding whitespace and keeping the first 400 UTF-16 code units. Set age, importance and kind equally for all turns. No dates, labels, answers, or session identifiers enter the ranking. Score returned turn IDs against the dataset's session IDs and `has_answer` annotations.
- Compare the original ranker with punctuation and width normalization, simple English plurals and a requirement for matching content or a linked entity. Evidence hits on development went from 72 to 77 of 88. Run the held-out set only after deciding which changes to retain.
