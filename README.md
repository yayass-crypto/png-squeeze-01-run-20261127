# PNG Squeeze

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/yayass-crypto/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/yayass-crypto/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A lossless PNG re-encoder for the make.fun competition
[png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127):
it re-encodes each 1280x720 RGBA screenshot as the smallest PNG possible,
pixel-for-pixel exact, inside one 60-second wall budget for all 8 images.

## How it works

`main.ts` (Node 22, built-ins only, deterministic) runs one program:

1. **Decode** the stored PNG to RGBA.
2. **Reduce the colour type** — palette (≤256 colours, count- or
   luminance-ordered) for flat images, grey (type 0, or type 4 / tRNS key)
   for grey images, RGB or RGBA otherwise, with a tRNS transparency key
   when every non-opaque pixel shares one colour.
3. **Pick the filter per row** — fixed (0/1/2/4), minsum, pairs, or
   brute-force (exact, by level-4 trial cost). Forms are screened first by
   filter 0 + zlib level 6, then all filter choices of the best form are
   screened with level 6.
4. **Compress** the winning filtered bytes with a custom optimal-parse
   DEFLATE encoder: hash-chain LZ77 with a near-distance second match,
   length-limited Huffman code lengths (package-merge), a DP optimal parse
   (one candidate length per length-symbol range), 2 iterations keeping the
   best parse by true emit cost, 128 KiB blocks, dynamic-or-fixed block
   choice. Chain limit is size-adaptive (128 below 1.5 MB, 64 above) so
   the whole set stays well inside the 60 s wall.

## Practice-set result (kit scorer, direct)

- **Score 719,125** (8/8 answered, all pixel-exact) — fixed-paeth house
  baseline is 420,399; the scale reference is ~667/instance.
- Total 535,226 bytes for the 8 images (baseline 708,151).
- Per instance: i001 12,388 · i002 51,671 · i003 99,036 · i004 99,315 ·
  i005 17,089 · i006 169,768 · i007 61,482 · i008 24,477.
- Runtime ~30 s for all 8 on the practice set; two runs produce
  byte-identical output.

## Run it

```sh
node main.ts
```

Reads `MAKEFUN_INPUT_DIR` (default `/input`), writes
`MAKEFUN_OUTPUT_DIR` (default `/output`), one `image.png` per instance id.
