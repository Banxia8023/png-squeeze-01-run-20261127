# png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Banxia8023/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Banxia8023/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG re-encoder for the [make.fun bounty](https://make.fun/bounty/png-squeeze-01-run-20261127) "Squeeze screenshots into the smallest PNG". One program, `main.ts` (Node 22, stdlib only), reads eight 1280×720 screenshots from `/input/<id>/image.png` and writes each one back losslessly as `/output/<id>/image.png`, in as few bytes as it can, inside a single 60-second run.

## How it squeezes

1. **Decode** the stored PNG (own decoder: chunk parsing, inflate, all five row filters, colour types 0/2/3/4/6).
2. **Cheapest colour form**: palette (≤256 colours, by count or by luminance, transparent entries first so `tRNS` stays short), grey / grey+alpha, RGB, or RGBA — plus a `tRNS` key when a single transparent value covers every non-opaque pixel.
3. **Filter search per row**: unfiltered, minimum-sum, fewest-distinct-byte-pairs, and brute force (each of the five filters compressed by zlib after the previous 32 KiB, smallest kept). Every form is screened at zlib level 6 and the smallest total wins.
4. **Best of two compressors**: zlib level 9, and a small optimal-parsing DEFLATE encoder written here — hash-chain match finding, dynamic-programming parse over true Huffman bit costs, length-limited Huffman codes, two to three rounds of length refinement, dynamic-vs-fixed block choice. The smaller stream wins (palette forms skip the optimal pass: zlib is already near-optimal there).

Everything is decided by the data alone — no clock, no randomness, no network — so two runs write byte-identical outputs.

## Practice-set score

On the kit's practice set (local scorer): **714,119 / 1,000,000**, all 8 instances answered exactly, deterministic across runs, ~37 s for the set on one CPU. For comparison the scale compressor scores 666,667 and the house baseline (fixed-Paeth RGBA, zlib level 9) scores 420,399 on the same set.

## Run it

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

`main.ts` is the whole entry: no dependencies, nothing to install.
