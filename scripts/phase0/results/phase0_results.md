# Phase 0: TypeScript taste engine vs Python pipeline

Generated 2026-12-16 19:17 UTC on Intel(R) Xeon(R) Processor @ 2.30GHz (4 cores). Node v22.23.5, Python 3.13.18, scikit-learn 1.8.0, umap-learn 0.5.11, Chrome 158.0.8127.88 (headless).

## (a) Cluster agreement (adjusted Rand index, TS vs Python)

| Library | Tracks | k=3 | k=4 | k=5 | k=6 | k=7 | k=8 | Labels identical | Summaries identical | PCA max abs diff |
|---|---:|---:|---:|---:|---:|---:|---:|---|---|---:|
| sample | 92 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 | 6/6 | 6/6 | 4.9e-14 |
| lib60 | 59 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 | 6/6 | 6/6 | 2.1e-14 |
| lib150 | 151 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 | 6/6 | 6/6 | 1.4e-13 |

## (c) Map quality: trustworthiness (k=5) against the PCA space

Higher is better (1.0 = every map neighbourhood is a true neighbourhood). Python seed 7 is the same umap-learn call with another random_state, to show how much UMAP varies on its own.

| Library | Python UMAP | Python UMAP (seed 7) | TS engine: umap-js, exact kNN + spectral init (default) | TS engine, 200 epochs | umap-js stock: NN-descent + random init | PCA 2D (fallback) | TS engine in Chrome |
|---|---:|---:|---:|---:|---:|---:|---:|
| sample | 0.986 | 0.971 | 0.977 | 0.970 | 0.974 | 0.902 | 0.969 |
| lib60 | 0.921 | 0.932 | 0.942 | 0.929 | 0.925 | 0.823 | 0.936 |
| lib150 | 0.975 | 0.970 | 0.978 | 0.974 | 0.976 | 0.895 | 0.965 |

Closeness to the Python map (10-nearest-neighbour overlap, Jaccard; Procrustes disparity, lower is closer):

| Library | Python seed 7 | TS engine: umap-js, exact kNN + spectral init (default) | TS engine, 200 epochs | umap-js stock: NN-descent + random init | PCA 2D (fallback) |
|---|---|---|---|---|---|
| sample | 0.80 / 0.25 | 0.66 / 0.25 | 0.64 / 0.87 | 0.65 / 0.49 | 0.55 / 0.41 |
| lib60 | 0.68 / 0.36 | 0.64 / 0.71 | 0.62 / 0.39 | 0.68 / 0.20 | 0.45 / 0.28 |
| lib150 | 0.67 / 0.62 | 0.70 / 0.80 | 0.70 / 0.84 | 0.67 / 0.95 | 0.33 / 0.90 |

## (b) Timings for a full k=3..8 run (ms)

Python is warm (numba already compiled, as on a warm server). Cold = first run in a fresh process/page (includes JIT and worker start-up); warm = median of the following runs. Chrome 4x = Emulation.setCPUThrottlingRate 4 on the page's main thread (DevTools throttling does not reach the worker; the worker figures are unthrottled).

| Library | Tracks | Python warm | Node cold | Node warm | Chrome worker cold | Chrome worker warm | Chrome 4x cold | Chrome 4x warm |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| sample | 92 | 169 | 288 | 205 | 160 | 119 | 584 | 514 |
| lib60 | 59 | 159 | 235 | 160 | 134 | 99 | 513 | 397 |
| lib150 | 151 | 231 | 468 | 328 | 354 | 176 | 1,261 | 991 |

Throttling detail (Chrome, ms, cold / warm):

| Library | Main thread 1x | Main thread 4x | Main thread 4x, 200 UMAP epochs | Worker 4x (not throttled) |
|---|---:|---:|---:|---:|
| sample | 115 warm | 584 / 514 | 473 / 269 | 185 warm |
| lib60 | 105 warm | 513 / 397 | 420 / 217 | 112 warm |
| lib150 | 263 warm | 1,261 / 991 | 696 / 506 | 218 warm |

Node warm time by map variant (ms; the map is computed once, KMeans per k):

| Library | TS engine: umap-js, exact kNN + spectral init (default) | TS engine, 200 epochs | umap-js stock: NN-descent + random init | PCA 2D (fallback) |
|---|---:|---:|---:|---:|
| sample | 205 | 151 | 187 | 22 |
| lib60 | 160 | 93 | 164 | 15 |
| lib150 | 328 | 170 | 293 | 26 |

Cross-runtime check: sample: browser ARI vs Python min 1.000, max |coord| difference Chrome vs Node 16; lib60: browser ARI vs Python min 1.000, max |coord| difference Chrome vs Node 3.6; lib150: browser ARI vs Python min 1.000, max |coord| difference Chrome vs Node 19. Clusters are identical in every runtime. The map is deterministic within one JS engine but not across engines: V8 versions differ in the last bits of Math.exp/pow, and 500 SGD epochs amplify that, so the same library can come out rotated or rearranged in another browser (with the same quality).

Python first call in a fresh process (numba JIT, warm_up): 12,604 ms.
