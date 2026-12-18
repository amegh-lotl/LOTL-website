# Verification

`check-frames.mjs` validates `manifest.json` (14 clips in story order, 13 absent, continuous transitions, a titled first clip for every chapter) and every frame path it implies: presence, WebP header and pixel size for both variants. With `--url` it also requests every path from a running server.

`browser-check.mjs` drives the installed Google Chrome through `playwright-core` against a running Vite dev server (`npm run dev`). Each run writes `report.json` plus screenshots under `tools/artifacts/<mode>` (or `--output`). Any failing assertion exits with status 1. Run one browser measurement at a time.

```sh
node tools/check-frames.mjs
node tools/check-frames.mjs --url=http://localhost:5173
node tools/check-source.mjs

node tools/browser-check.mjs --mode=continuous            # the main film check (desktop 1440x900)
node tools/browser-check.mjs --mode=continuous --mobile   # 390x844, DPR 2, mobile frames, scrollVh x 0.7
node tools/browser-check.mjs --mode=reduced-motion [--mobile]
node tools/browser-check.mjs --mode=full-sweep [--mobile]
node tools/browser-check.mjs --mode=memory --headless [--mobile]
node tools/browser-check.mjs --mode=layout
node tools/browser-check.mjs --mode=ui [--mobile]
node tools/browser-check.mjs --mode=production --url=http://localhost:4173
```

Other modes: `chapters`, `label`, `joins-check`, `reversals`, `film-end`, `joins` (source contact sheet of every join), `performance` (headed, native Retina DPR), `smoke`. `--boundary=<clip index>` limits join and reversal checks to one join. `--dpr=<n>` sets the emulated device pixel ratio; `--headed` shows the browser.

`continuous` checks, in order:

- **Manifest timeline**: folder order, frame counts, `scrollVh` (x0.7 on mobile), total film length and pinned scroll distance, one-frame joins, continuous transitions, chapter placement (4 on `05_pavilion`, 5 on `09_tower_rises_dusk`, 6 on `11_material_library`, 7 on `14_community`), and no transition layers.
- **Loader**: reveal only after fonts, manifest, clip 1 bytes, the opening decoded ring, the live layer and the first drawn frame.
- **Easing**: each tick moves `currentPos` by exactly 12% of the gap; the drawn frame is `Math.round(currentPos)`.
- **Joins**: all 13 joins, slow (28 frames over 2.4 s of linear wheel input; every frame drawn in order, the join crossed by one frame step) and fast (130 frames over 0.22 s; no opposite-direction jumps), forward and backward. Every drawn frame is sampled for blank or solid-colour output and every animation frame for overlapping chapter text.
- **Reversals**: each join crossed and reversed before the playhead settles: exactly one change of direction, no blank frames, no overlap.
- **Chapters**: each chapter fully visible and alone on its clip, headline and indicator title from the manifest, gone before its clip ends, in both directions; the chapter 7 button is clickable.
- **Knowledge Center label**: opacity at sampled points through the end of `09_tower_rises_dusk` and `10_fly_to_kc` in both directions, plus continuous scrubs where it must rise and fall exactly once.
- **Rapid seeks and chapter bounces**: the outgoing chapter always reaches zero before the next appears, and the latest request wins.
- **Stillness**: once the user stops, neither the page nor the film moves.
- **Film end**: past the end, the film scrolls away still showing its last frame.

Store checks run on every probe: at most the previous, current and next clip hold encoded bytes; the decoded bitmap ring (plus in-flight decodes) stays within its configured cap; nothing is retained outside the window. `memory` adds three full round trips with post-GC JS heap and the summed resident memory of the Chrome processes the harness launched.

These are local Chrome checks. They do not certify remote CDN latency or a physical phone's GPU. Cancelled requests (`net::ERR_ABORTED`, from clips leaving the window) are reported separately from failures. No console error or warning is ignored.
