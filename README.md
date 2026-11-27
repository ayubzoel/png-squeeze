# png-squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/ayubzoel/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/ayubzoel/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG re-encoder that squeezes screenshots into the smallest PNG it can. One program (`main.ts`, Node 22 standard library only) reads every screenshot in `/input/<id>/image.png` (1280×720 RGBA) and writes `/output/<id>/image.png` as the smallest lossless PNG it can find: colour-form reduction (palette, grey, grey+alpha, RGB, RGBA), per-row filter choice by minimum signed-sum plus each fixed filter for the whole image, and a DEFLATE stream chosen between Node's zlib level 9 and this file's own optimal-parse deflater (hash-chain LZ77, shortest-path parse, dynamic Huffman with length limiting, iterated twice). Every pixel decodes exactly, including the colour of fully transparent pixels. Deterministic: no clock, no randomness, no network, no files outside `/input` and `/output`.

## Run it

```sh
MAKEFUN_INPUT_DIR=/input MAKEFUN_OUTPUT_DIR=/output node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=v916a3tf&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
