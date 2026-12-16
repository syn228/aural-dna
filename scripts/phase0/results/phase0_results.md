# Phase 0: TypeScript taste engine vs Python pipeline

Generated 2026-12-16 20:11 UTC on Intel(R) Xeon(R) Processor @ 2.30GHz (4 cores). Node v22.23.5, Python 3.13.18, scikit-learn 1.8.0, umap-learn 0.5.11, Chrome 158.0.8127.88 (headless). The TS engine runs with its defaults (200 UMAP epochs) unless a column says otherwise.

| Library | Tracks | Distinct genre profiles | Genres | What it is |
|---|---:|---:|---:|---|
| sample | 92 | 46 | 76 | the 92-track demo profile |
| lib60 | 59 | 38 | 63 | build_demo artists, noisy tags |
| lib150 | 151 | 57 | 77 | build_demo + crossover artists, noisy tags |
| lib400 | 400 | 97 | 81 | build_demo + crossover + made-up artists, noisy tags; over 300 tracks, so the TS UMAP starts from the PCA layout |
| ties | 150 | 129 | 12 | stress: 12-genre vocabulary, binary-like rows, many exact distance ties |
| small | 12 | 7 | 22 | stress: 12 tracks, 7 artists |
| degenerate | 40 | 40 | 40 | stress: one unique genre per track (fully degenerate PCA spectrum) |

## (a) Cluster agreement, TS vs Python

The TS KMeans draws from the same RNG stream as sklearn (an MT19937 that reproduces numpy's RandomState(42)) and runs the same algorithm, so it matches sklearn up to floating-point tie-breaking. sklearn's distances come from BLAS, the TS ones from plain loops; where two choices tie in exact arithmetic (k-means++ candidates with the same potential, a point equidistant from two centres in a Lloyd step) the last bits decide, and they can decide differently. Labels then diverge (low ARI) while the clustering is about as good, which the inertia ratio shows. The stress libraries are built to provoke this.

Adjusted Rand index per k (1.000 = the same partition):

| Library | k=3 | k=4 | k=5 | k=6 | k=7 | k=8 | Labels identical | Summaries identical | PCA max abs diff |
|---|---:|---:|---:|---:|---:|---:|---|---|---:|
| sample | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 | 6/6 | 6/6 | 4.9e-14 |
| lib60 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 | 6/6 | 6/6 | 2.1e-14 |
| lib150 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 | 6/6 | 6/6 | 1.4e-13 |
| lib400 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 | 6/6 | 6/6 | 1.3e-13 |
| ties | 0.381 | 0.343 | 0.382 | 0.404 | 0.806 | 0.303 | 0/6 | 0/6 | 3.6e-14 |
| small | 1.000 | 1.000 | 1.000 | 0.744 | 0.744 | 0.744 | 3/6 | 3/6 | 1.2e-14 |
| degenerate | -0.038 | 0.189 | 0.103 | 0.010 | -0.031 | -0.033 | 0/6 | 0/6 | 8.3e-01 |

Inertia ratio TS / Python per k: each pipeline's labels scored by KMeans' objective (sum of squared distances to the cluster means) in its own PCA space, i.e. what its KMeans minimised. 1.000 = equally tight; below 1, TS found the tighter clustering. The last column scores both labelings in Python's PCA space, which only differs when the two PCA bases differ. The KMeans-alone columns feed the TS KMeans Python's PCA scores (and k): what differs there is KMeans tie-breaking alone; what differs only end to end comes from the PCA scores (last-bit differences that tip ties, or a different but equally valid basis).

| Library | k=3 | k=4 | k=5 | k=6 | k=7 | k=8 | In Python's PCA space (min–max) | KMeans alone: ARI (min) | KMeans alone: inertia ratio (min–max) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| sample | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000–1.000 | 1.000 | 1.000–1.000 |
| lib60 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000–1.000 | 1.000 | 1.000–1.000 |
| lib150 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000–1.000 | 1.000 | 1.000–1.000 |
| lib400 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000–1.000 | 1.000 | 1.000–1.000 |
| ties | 1.011 | 1.013 | 1.006 | 0.998 | 1.005 | 0.998 | 0.998–1.013 | 0.857 | 0.998–1.007 |
| small | 1.000 | 1.000 | 1.000 | 0.900 | 0.900 | 0.900 | 0.900–1.000 | 1.000 | 1.000–1.000 |
| degenerate | 1.006 | 0.998 | 0.985 | 0.980 | 0.978 | 0.953 | 1.051–1.214 | 1.000 | 1.000–1.000 |

Identical labels for every k: sample, lib60, lib150, lib400. Elsewhere the ARI drops as low as -0.04, while the TS clustering's inertia stays within 0.900–1.013 of Python's: different partitions of comparable quality, not a worse clustering.

Effective k differs (TS also caps k at the number of distinct points in PCA space): nowhere in these libraries.

## (c) Map quality: trustworthiness (k=5) against the PCA space

Higher is better (1.0 = every map neighbourhood is a true neighbourhood). Each map is scored against the PCA space it was computed from (Python's or the TS engine's; they agree up to rounding except for degenerate). Python seed 7 is the same umap-learn call with another random_state, to show how much UMAP varies on its own. umap-learn's spectral init failed (eigengap too small) and fell back to a random init for: lib150; the TS engine's dense eigen-solve does not fail there.

| Library | Python UMAP | Python UMAP (seed 7) | TS engine (default): umap-js, exact kNN + spectral init, 200 epochs | TS engine, 500 epochs (umap-learn's count) | umap-js stock: NN-descent + random init | PCA 2D (fallback) | TS engine in Chrome |
|---|---:|---:|---:|---:|---:|---:|---:|
| sample | 0.986 | 0.971 | 0.970 | 0.977 | 0.976 | 0.902 | 0.965 |
| lib60 | 0.921 | 0.932 | 0.929 | 0.942 | 0.927 | 0.823 | 0.914 |
| lib150 | 0.975 | 0.982 | 0.974 | 0.978 | 0.965 | 0.895 | 0.966 |
| lib400 | 0.988 | 0.990 | 0.989 | 0.992 | 0.990 | 0.950 | 0.990 |
| ties | 0.912 | 0.908 | 0.921 | 0.927 | 0.905 | 0.761 | 0.916 |
| small | 0.529 | 0.613 | 0.621 | 0.721 | 0.671 | 0.954 | 0.729 |
| degenerate | 0.616 | 0.639 | 0.651 | 0.650 | 0.606 | 0.604 | 0.605 |

The TS map started from the PCA layout (more than 300 tracks, beyond the dense spectral init) for: lib400; every other library used the spectral init.

200 vs 500 epochs: on the realistic libraries 500 epochs scores at most +0.013 higher, while two umap-learn seeds differ by up to 0.014, so 200 is the default.

On small every UMAP map, umap-learn's included, is much less trustworthy than the plain PCA 2D layout: too few tracks for UMAP's neighbourhoods.

Closeness to the Python map (10-nearest-neighbour overlap, Jaccard; Procrustes disparity, lower is closer):

| Library | Python seed 7 | TS engine (default): umap-js, exact kNN + spectral init, 200 epochs | TS engine, 500 epochs (umap-learn's count) | umap-js stock: NN-descent + random init | PCA 2D (fallback) |
|---|---|---|---|---|---|
| sample | 0.80 / 0.25 | 0.64 / 0.87 | 0.66 / 0.25 | 0.65 / 0.66 | 0.55 / 0.41 |
| lib60 | 0.68 / 0.36 | 0.62 / 0.39 | 0.64 / 0.71 | 0.57 / 0.55 | 0.45 / 0.28 |
| lib150 | 0.73 / 0.83 | 0.70 / 0.84 | 0.70 / 0.80 | 0.68 / 0.90 | 0.33 / 0.90 |
| lib400 | 0.77 / 0.38 | 0.78 / 0.51 | 0.78 / 0.61 | 0.77 / 0.96 | 0.37 / 0.49 |
| ties | 0.49 / 0.66 | 0.46 / 0.54 | 0.49 / 0.23 | 0.48 / 0.19 | 0.14 / 0.81 |
| small | 0.86 / 0.81 | 0.85 / 0.92 | 0.82 / 0.90 | 0.83 / 0.93 | 0.85 / 0.96 |
| degenerate | 0.25 / 0.87 | 0.16 / 0.96 | 0.14 / 0.99 | 0.16 / 0.99 | 0.13 / 0.98 |

## (b) Timings for a full k=3..8 run (ms)

TS engine with its defaults (200 UMAP epochs). Python is warm (numba already compiled, as on a warm server). Cold = first run in a fresh process/page (includes JIT and worker start-up); warm = median of the following runs. Chrome 4x = Emulation.setCPUThrottlingRate 4 on the page's main thread (DevTools throttling does not reach the worker; the worker figures are unthrottled).

| Library | Tracks | Python warm | Node cold | Node warm | Chrome worker cold | Chrome worker warm | Chrome 4x cold | Chrome 4x warm |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| sample | 92 | 153 | 221 | 114 | 189 | 83 | 552 | 285 |
| lib60 | 59 | 135 | 136 | 83 | 138 | 56 | 381 | 324 |
| lib150 | 151 | 227 | 304 | 209 | 195 | 124 | 730 | 513 |
| lib400 | 400 | 803 | 712 | 552 | 483 | 362 | 1,927 | 1,583 |
| ties | 150 | 236 | 291 | 201 | 291 | 147 | 782 | 715 |
| small | 12 | 35 | 57 | 33 | 49 | 19 | 212 | 95 |
| degenerate | 40 | 78 | 128 | 76 | 95 | 50 | 287 | 211 |

Throttling detail (Chrome, ms, cold / warm):

| Library | Main thread 1x | Main thread 4x (200 epochs, default) | Main thread 4x, 500 UMAP epochs | Worker 4x (not throttled) |
|---|---:|---:|---:|---:|
| sample | 74 warm | 552 / 285 | 765 / 500 | 89 warm |
| lib60 | 78 warm | 381 / 324 | 467 / 455 | 93 warm |
| lib150 | 154 warm | 730 / 513 | 974 / 759 | 130 warm |
| lib400 | 487 warm | 1,927 / 1,583 | 2,884 / 3,932 | 387 warm |
| ties | 134 warm | 782 / 715 | 1,158 / 1,049 | 183 warm |
| small | 24 warm | 212 / 95 | 309 / 165 | 31 warm |
| degenerate | 56 warm | 287 / 211 | 480 / 316 | 53 warm |

Node warm time by map variant (ms; the map is computed once, KMeans per k):

| Library | TS engine (default): umap-js, exact kNN + spectral init, 200 epochs | TS engine, 500 epochs (umap-learn's count) | umap-js stock: NN-descent + random init | PCA 2D (fallback) |
|---|---:|---:|---:|---:|
| sample | 114 | 191 | 124 | 21 |
| lib60 | 83 | 145 | 88 | 15 |
| lib150 | 209 | 314 | 190 | 36 |
| lib400 | 552 | 1,200 | 601 | 138 |
| ties | 201 | 376 | 178 | 30 |
| small | 33 | 46 | 33 | 5 |
| degenerate | 76 | 104 | 66 | 8 |

Cross-runtime check: sample: labels identical to Node's for 6/6 k, max |coord| difference Chrome vs Node 6.2; lib60: labels identical to Node's for 6/6 k, max |coord| difference Chrome vs Node 4.2; lib150: labels identical to Node's for 6/6 k, max |coord| difference Chrome vs Node 16; lib400: labels identical to Node's for 6/6 k, max |coord| difference Chrome vs Node 16; ties: labels identical to Node's for 6/6 k, max |coord| difference Chrome vs Node 8.4; small: labels identical to Node's for 6/6 k, max |coord| difference Chrome vs Node 12; degenerate: labels identical to Node's for 6/6 k, max |coord| difference Chrome vs Node 7.2. Chrome and Node are both V8. PCA's eigen-solver uses Math.hypot, whose last bit engines need not agree on, so on tie-heavy data other browsers could break KMeans ties differently too. The map is deterministic within one JS engine but not across engines: Math.exp/pow differ in the last bits between engines and versions, and the SGD amplifies that, so the same library can come out rotated or rearranged in another browser (with the same quality). Phase 1 must therefore persist the map coordinates computed once (with the labels), not recompute them on each device and expect the same picture.

Python first call in a fresh process (numba JIT, warm_up): 14,705 ms.

## Notes for Phase 1

- k-means++ treats candidate potentials within 1e-12 (relative, kmeans.ts POTENTIAL_TIE_RTOL) as tied. Potentials are sums over every track, so their rounding error grows with the library: past a few thousand tracks the tolerance may need scaling with n.
- The backend's `_effective_k` lacks the TS distinct-points cap (k at most the number of distinct points in PCA space), so server and browser can disagree on k for degenerate libraries. Phase 1 moves the compute to the browser, which makes the browser rule canonical.
- Persist the map coordinates (with the labels) once computed: maps differ across JS engines.
- linalg.ts' eigen-solver uses Math.hypot, whose last bit can differ across browsers; on tie-heavy data that can change the PCA scores' last bits and so KMeans' tie-breaking.
- UMAP maps score below the PCA 2D layout on ~12-track libraries (small, 12 tracks: trustworthiness 0.62 for the TS UMAP, 0.53 for umap-learn, 0.95 for PCA 2D); consider a minimum track count for UMAP (engine.ts MIN_TRACKS_FOR_UMAP is 4) and the PCA layout below it.
