"""Phase 0 exit check: the TypeScript taste engine vs the Python pipeline.

For each library in scripts/phase0/libraries/ (written by libraries.py) this
runs backend/app/ml/pipeline.py and the TS engine (frontend/src/engine, in
Node) and reports:

  (a) cluster agreement: adjusted Rand index per k (3..8), the inertia ratio
      TS / Python (how good the TS clustering is by KMeans' own objective, so
      a low ARI from tie-breaking can be told apart from a worse clustering),
      whether labels and cluster summaries are identical, and the same for
      the TS KMeans alone fed Python's PCA scores (run_kmeans.ts), to tell
      KMeans tie-breaking apart from PCA differences. The TS KMeans uses
      sklearn's RNG stream and algorithm, so it matches sklearn up to
      floating-point tie-breaking: realistic libraries agree exactly, the
      stress libraries (ties, small, degenerate) show how far it can drift;
  (b) timings (TS engine default: 200 UMAP epochs): Python (warm, numba
      already compiled), Node, and, if
      scripts/phase0/results/browser_timings.json exists (browser_bench.mjs),
      headless Chrome unthrottled and CPU-throttled;
  (c) map quality: trustworthiness (k=5) of each 2D map against the PCA space,
      and how close the TS map is to Python's (10-NN overlap, Procrustes).

Writes scripts/phase0/results/phase0_results.{json,md} and k=5 PNG renders
(Python vs TS) to --png-dir.

Usage (repo root; needs backend deps, `npm ci` in frontend/, Node >= 22.18):

    python scripts/phase0/compare.py [--reps 5] [--browser] [--png-dir DIR]

--browser first runs browser_bench.mjs (needs playwright-core + Chrome, see
that file). Rendering PNGs needs matplotlib (MPLPATH=dir to append to sys.path).
"""

import argparse
import json
import os
import platform
import statistics
import subprocess
import sys
import tempfile
import time
import warnings
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT / "backend"))
sys.path.insert(0, str(HERE))

import numpy as np  # noqa: E402
from app.ml import pipeline  # noqa: E402
from app.services.ingest import build_features  # noqa: E402
from libraries import write_all  # noqa: E402
from scipy.spatial import procrustes  # noqa: E402
from sklearn.manifold import trustworthiness  # noqa: E402
from sklearn.metrics import adjusted_rand_score  # noqa: E402

RESULTS = HERE / "results"
K_VALUES = list(pipeline.K_VALUES)
TRUST_K = 5

TS_VARIANTS = {
    "ts_umap": ("TS engine (default): umap-js, exact kNN + spectral init, 200 epochs", []),
    "ts_umap_500": ("TS engine, 500 epochs (umap-learn's count)", ["--epochs", "500"]),
    "ts_umap_stock": ("umap-js stock: NN-descent + random init", ["--init", "random", "--knn", "nndescent"]),
    "ts_pca": ("PCA 2D (fallback)", ["--projection", "pca"]),
}


def median(xs):
    return statistics.median(xs) if xs else None


def run_python(tracks: list[dict], reps: int):
    features, cols = build_features(tracks)
    times, result, bodies = [], None, None
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        for _ in range(reps):
            t0 = time.perf_counter()
            result = pipeline.run_pipeline_all_k(features, cols, tracks)
            bodies = {k: result.for_k(k) for k in K_VALUES}
            times.append((time.perf_counter() - t0) * 1000)
    # umap-learn gives up on its spectral init (eigengap too small) for some inputs
    spectral_failed = any("Falling back to random initialisation" in str(w.message) for w in caught)
    return result, bodies, times, spectral_failed


def python_umap(x_pca: np.ndarray, seed: int) -> np.ndarray:
    import umap

    n = len(x_pca)
    return umap.UMAP(n_neighbors=min(15, n - 1), n_components=2, min_dist=0.1,
                     random_state=seed, n_jobs=1).fit_transform(x_pca)


def run_ts(library: Path, flags: list[str], reps: int, tmp: Path) -> dict:
    out = tmp / f"{library.stem}-{abs(hash(tuple(flags)))}.json"
    subprocess.run(
        ["node", str(HERE / "run_engine.ts"), str(library), str(out), "--reps", str(reps), *flags],
        check=True, cwd=ROOT,
    )
    return json.loads(out.read_text())


def run_ts_kmeans(x: np.ndarray, ks: list[int], tmp: Path) -> list[dict]:
    """The TS KMeans alone, on the given matrix (Python's PCA scores)."""
    src, out = tmp / "kmeans-in.json", tmp / "kmeans-out.json"
    src.write_text(json.dumps([{"X": x.tolist(), "k": k} for k in ks]))
    subprocess.run(["node", str(HERE / "run_kmeans.ts"), str(src), str(out)], check=True, cwd=ROOT)
    return json.loads(out.read_text())


def knn_sets(coords: np.ndarray, k: int = 10) -> list[set]:
    d = np.linalg.norm(coords[:, None, :] - coords[None, :, :], axis=-1)
    np.fill_diagonal(d, np.inf)
    return [set(np.argsort(row, kind="stable")[:k]) for row in d]


def knn_overlap(a: np.ndarray, b: np.ndarray, k: int = 10) -> float:
    sa, sb = knn_sets(a, k), knn_sets(b, k)
    return float(np.mean([len(x & y) / len(x | y) for x, y in zip(sa, sb, strict=True)]))


def inertia(x: np.ndarray, labels: np.ndarray) -> float:
    """KMeans' objective for a labelling: squared distances to the cluster means."""
    return float(sum(((x[labels == c] - x[labels == c].mean(axis=0)) ** 2).sum() for c in np.unique(labels)))


def ratio(a: float, b: float) -> float:
    if b == 0:
        return 1.0 if a == 0 else float("inf")
    return a / b


def cluster_signature(body: dict) -> list:
    return [(c["cluster_id"], c["top_genres"], c["track_count"], c["range_counts"],
             [t["track_id"] for t in c["tracks"]]) for c in body["clusters"]]


def pca_agreement(py: np.ndarray, ts: np.ndarray) -> dict:
    flips, worst = 0, 0.0
    for j in range(py.shape[1]):
        sign = 1.0 if float(py[:, j] @ ts[:, j]) >= 0 else -1.0
        flips += sign < 0
        worst = max(worst, float(np.max(np.abs(py[:, j] - sign * ts[:, j]))))
    return {"max_abs_diff": worst, "sign_flips": int(flips)}


def compare_library(name: str, path: Path, reps: int, tmp: Path, browser: dict | None) -> dict:
    tracks = json.loads(path.read_text(encoding="utf-8"))
    print(f"\n== {name}: {len(tracks)} tracks")

    result, py_bodies, py_times, py_spectral_failed = run_python(tracks, reps)
    x_pca = result.x_pca
    py_map = np.asarray(result.coords, dtype=float)
    py_map_seed7 = np.asarray(python_umap(x_pca, 7), dtype=float)
    py_labels = {k: np.array([p["cluster"] for p in py_bodies[k]["points"]]) for k in K_VALUES}

    ts_runs = {key: run_ts(path, flags, reps, tmp) for key, (_, flags) in TS_VARIANTS.items()}
    ts = ts_runs["ts_umap"]
    ts_labels = {k: np.array(ts["internals"]["labels_by_k"][str(k)]) for k in K_VALUES}

    # (a) cluster agreement
    ts_pca = np.asarray(ts["internals"]["pca"], dtype=float)
    ari = {k: float(adjusted_rand_score(py_labels[k], ts_labels[k])) for k in K_VALUES}
    # Each pipeline's labels scored in its own PCA space (what its KMeans minimised)...
    inertia_ratio = {k: ratio(inertia(ts_pca, ts_labels[k]), inertia(x_pca, py_labels[k])) for k in K_VALUES}
    # ...and both scored in Python's PCA space (differs only when the PCA bases differ)
    inertia_ratio_py_space = {k: ratio(inertia(x_pca, ts_labels[k]), inertia(x_pca, py_labels[k]))
                              for k in K_VALUES}
    effective_k = {k: {"python": py_bodies[k]["n_clusters"], "ts": ts["by_k"][str(k)]["n_clusters"]}
                   for k in K_VALUES}
    # KMeans alone: the TS KMeans fed Python's PCA scores (and Python's k), so
    # any difference left is KMeans tie-breaking, not PCA
    alone = run_ts_kmeans(x_pca, [effective_k[k]["python"] for k in K_VALUES], tmp)
    kmeans_alone = {
        k: {"ari": float(adjusted_rand_score(py_labels[k], a["labels"])),
            "inertia_ratio": ratio(inertia(x_pca, np.array(a["labels"])), inertia(x_pca, py_labels[k]))}
        for k, a in zip(K_VALUES, alone, strict=True)
    }
    identical_labels = {k: bool(np.array_equal(py_labels[k], ts_labels[k])) for k in K_VALUES}
    identical_summaries = {
        k: cluster_signature(py_bodies[k]) == cluster_signature(ts["by_k"][str(k)]) for k in K_VALUES
    }
    for key, run in ts_runs.items():  # the map never changes the clusters
        assert all(run["internals"]["labels_by_k"][str(k)] == ts_labels[k].tolist() for k in K_VALUES), key

    # (c) maps
    maps = {"py_umap": py_map, "py_umap_seed7": py_map_seed7}
    maps.update({key: np.asarray(run["internals"]["coords"], dtype=float) for key, run in ts_runs.items()})
    # Each map against the PCA space it was computed from (the same up to
    # rounding, except where the PCA basis is arbitrary: degenerate spectrum)
    trust = {key: float(trustworthiness(ts_pca if key.startswith("ts_") else x_pca, m, n_neighbors=TRUST_K))
             for key, m in maps.items()}
    similarity = {
        key: {
            "knn10_overlap_vs_py": knn_overlap(py_map, m),
            "procrustes_disparity_vs_py": float(procrustes(py_map, m)[2]),
        }
        for key, m in maps.items() if key != "py_umap"
    }

    out = {
        "n_tracks": len(tracks),
        "n_artists": len({t["artist_name"] for t in tracks}),
        "n_genres": len({g for t in tracks for g in t["genres"]}),
        "n_genre_profiles": len({tuple(sorted(t["genres"])) for t in tracks}),
        "ari": ari,
        "inertia_ratio": inertia_ratio,
        "inertia_ratio_python_space": inertia_ratio_py_space,
        "effective_k": effective_k,
        "kmeans_alone_on_python_pca": kmeans_alone,
        "identical_labels": identical_labels,
        "identical_summaries": identical_summaries,
        "explained_variance": {"python": py_bodies[5]["explained_variance_pca"],
                               "ts": ts["by_k"]["5"]["explained_variance_pca"]},
        "pca": pca_agreement(x_pca, np.asarray(ts["internals"]["pca"])),
        "umap_init_ts": ts["meta"].get("umap_init"),
        "umap_spectral_init_failed_python": py_spectral_failed,
        "trustworthiness": trust,
        "map_similarity": similarity,
        "timings_ms": {
            "python_warm_median": median(py_times),
            "python_runs": py_times,
            **{f"node_{key}": {
                "cold": run["runs"][0]["wall_ms"],
                "warm_median": median([r["wall_ms"] for r in run["runs"][1:]]),
                "warm_projection_median": median([r["projection"] for r in run["runs"][1:]]),
            } for key, run in ts_runs.items()},
        },
    }

    if browser and name in browser["libraries"]:
        b = browser["libraries"][name]
        out["browser"] = {
            "worker_cold": b["worker"]["cold_ms"],
            "worker_warm_median": b["worker"]["warm_median_ms"],
            "worker_throttled_warm_median": b["worker_throttled"]["warm_median_ms"],
            "main_warm_median": b["main_thread"]["warm_median_ms"],
            "main_throttled_cold": b["main_thread_throttled"]["cold_ms"],
            "main_throttled_warm_median": b["main_thread_throttled"]["warm_median_ms"],
            "main_throttled_500_cold": b["main_thread_throttled_500_epochs"]["cold_ms"],
            "main_throttled_500_warm_median": b["main_thread_throttled_500_epochs"]["warm_median_ms"],
            "trustworthiness": float(trustworthiness(ts_pca, np.asarray(b["coords_k5"]), n_neighbors=TRUST_K)),
            "ari_vs_python": {k: float(adjusted_rand_score(py_labels[k], b["labels"][str(k)])) for k in K_VALUES},
            "labels_identical_to_node": {k: b["labels"][str(k)] == ts_labels[k].tolist() for k in K_VALUES},
            "max_abs_coord_diff_vs_node": float(np.max(np.abs(
                np.asarray(b["coords_k5"]) - np.asarray([[p["x"], p["y"]] for p in ts["by_k"]["5"]["points"]])
            ))),
        }

    print(f"  ARI: {', '.join(f'k{k}={v:.3f}' for k, v in ari.items())}")
    print(f"  inertia TS/Py: {', '.join(f'k{k}={v:.4f}' for k, v in inertia_ratio.items())}")
    print(f"  trustworthiness: {', '.join(f'{k}={v:.3f}' for k, v in trust.items())}")
    out["_maps"] = {key: m.tolist() for key, m in maps.items()}
    out["_py_clusters_k5"] = [c["top_genres"][:2] for c in py_bodies[5]["clusters"]]
    out["_labels_k5"] = py_labels[5].tolist()
    out["_ari_k5"] = ari[5]
    return out


def fmt_ms(v):
    return "–" if v is None else f"{v:,.0f}"


LIBRARY_NOTES = {
    "sample": "the 92-track demo profile",
    "lib60": "build_demo artists, noisy tags",
    "lib150": "build_demo + crossover artists, noisy tags",
    "lib400": "build_demo + crossover + made-up artists, noisy tags; over 300 tracks, so the TS UMAP starts "
              "from the PCA layout",
    "ties": "stress: 12-genre vocabulary, binary-like rows, many exact distance ties",
    "small": "stress: 12 tracks, 7 artists",
    "degenerate": "stress: one unique genre per track (fully degenerate PCA spectrum)",
}


def write_markdown(report: dict, path: Path) -> None:
    libs = report["libraries"]
    env = report["environment"]
    lines = ["# Phase 0: TypeScript taste engine vs Python pipeline", "",
             f"Generated {report['generated']} on {env['cpu']} ({env['cores']} cores). Node {env['node']}, "
             f"Python {env['python']}, scikit-learn {env['sklearn']}, umap-learn {env['umap']}"
             + (f", {env['chrome']}" if env.get("chrome") else "") + ". "
             "The TS engine runs with its defaults (200 UMAP epochs) unless a column says otherwise.", "",
             "| Library | Tracks | Distinct genre profiles | Genres | What it is |",
             "|---|---:|---:|---:|---|"]
    for name, r in libs.items():
        lines.append(f"| {name} | {r['n_tracks']} | {r['n_genre_profiles']} | {r['n_genres']} | "
                     f"{LIBRARY_NOTES.get(name, '')} |")

    lines += ["", "## (a) Cluster agreement, TS vs Python", "",
              "The TS KMeans draws from the same RNG stream as sklearn (an MT19937 that reproduces "
              "numpy's RandomState(42)) and runs the same algorithm, so it matches sklearn up to "
              "floating-point tie-breaking. sklearn's distances come from BLAS, the TS ones from plain "
              "loops; where two choices tie in exact arithmetic (k-means++ candidates with the same "
              "potential, a point equidistant from two centres in a Lloyd step) the last bits decide, "
              "and they can decide differently. Labels then diverge (low ARI) while the clustering is "
              "about as good, which the inertia ratio shows. The stress libraries are built to provoke this.",
              "", "Adjusted Rand index per k (1.000 = the same partition):", "",
              "| Library | " + " | ".join(f"k={k}" for k in K_VALUES)
              + " | Labels identical | Summaries identical | PCA max abs diff |",
              "|---|" + "---:|" * len(K_VALUES) + "---|---|---:|"]
    for name, r in libs.items():
        lines.append(
            f"| {name} | " + " | ".join(f"{r['ari'][k]:.3f}" for k in K_VALUES)
            + f" | {sum(r['identical_labels'].values())}/{len(K_VALUES)}"
            + f" | {sum(r['identical_summaries'].values())}/{len(K_VALUES)}"
            + f" | {r['pca']['max_abs_diff']:.1e} |")

    lines += ["", "Inertia ratio TS / Python per k: each pipeline's labels scored by KMeans' objective "
              "(sum of squared distances to the cluster means) in its own PCA space, i.e. what its KMeans "
              "minimised. 1.000 = equally tight; below 1, TS found the tighter clustering. The last column "
              "scores both labelings in Python's PCA space, which only differs when the two PCA bases differ. "
              "The KMeans-alone columns feed the TS KMeans Python's PCA scores (and k): what differs "
              "there is KMeans tie-breaking alone; what differs only end to end comes from the PCA scores "
              "(last-bit differences that tip ties, or a different but equally valid basis).",
              "", "| Library | " + " | ".join(f"k={k}" for k in K_VALUES)
              + " | In Python's PCA space (min–max) | KMeans alone: ARI (min) | KMeans alone: inertia ratio (min–max) |",
              "|---|" + "---:|" * len(K_VALUES) + "---:|---:|---:|"]
    for name, r in libs.items():
        py_space = r["inertia_ratio_python_space"].values()
        alone = r["kmeans_alone_on_python_pca"].values()
        alone_ratio = [a["inertia_ratio"] for a in alone]
        lines.append(f"| {name} | " + " | ".join(f"{r['inertia_ratio'][k]:.3f}" for k in K_VALUES)
                     + f" | {min(py_space):.3f}–{max(py_space):.3f}"
                     + f" | {min(a['ari'] for a in alone):.3f}"
                     + f" | {min(alone_ratio):.3f}–{max(alone_ratio):.3f} |")

    exact = [name for name, r in libs.items() if all(r["identical_labels"].values())]
    drift = {name: r for name, r in libs.items() if name not in exact}
    if drift:
        ratios = [v for r in drift.values() for v in r["inertia_ratio"].values()]
        lines += ["", f"Identical labels for every k: {', '.join(exact) or 'none'}. Elsewhere the ARI drops "
                  f"as low as {min(min(r['ari'].values()) for r in drift.values()):.2f}, while the TS "
                  f"clustering's inertia stays within {min(ratios):.3f}–{max(ratios):.3f} of Python's: "
                  "different partitions of comparable quality, not a worse clustering."]

    differing_k = [f"{name} k={k} (Python {e['python']}, TS {e['ts']})"
                   for name, r in libs.items() for k, e in r["effective_k"].items() if e["python"] != e["ts"]]
    lines += ["", "Effective k differs (TS also caps k at the number of distinct points in PCA space): "
              + ("; ".join(differing_k) if differing_k else "nowhere in these libraries") + "."]

    fallback = [name for name, r in libs.items() if r["umap_spectral_init_failed_python"]]
    lines += ["", f"## (c) Map quality: trustworthiness (k={TRUST_K}) against the PCA space", "",
              "Higher is better (1.0 = every map neighbourhood is a true neighbourhood). Each map is "
              "scored against the PCA space it was computed from (Python's or the TS engine's; they agree "
              "up to rounding except for degenerate). Python seed 7 is the same umap-learn call with "
              "another random_state, to show how much UMAP varies on its own."
              + (f" umap-learn's spectral init failed (eigengap too small) and fell back to a random "
                 f"init for: {', '.join(fallback)}; the TS engine's dense eigen-solve does not fail there."
                 if fallback else ""), "",
              "| Library | Python UMAP | Python UMAP (seed 7) | "
              + " | ".join(label for label, _ in TS_VARIANTS.values()) + " | TS engine in Chrome |",
              "|---|---:|---:|" + "---:|" * len(TS_VARIANTS) + "---:|"]
    for name, r in libs.items():
        t = r["trustworthiness"]
        chrome = r.get("browser", {}).get("trustworthiness")
        lines.append(f"| {name} | {t['py_umap']:.3f} | {t['py_umap_seed7']:.3f} | "
                     + " | ".join(f"{t[k]:.3f}" for k in TS_VARIANTS)
                     + f" | {'–' if chrome is None else f'{chrome:.3f}'} |")

    pca_init = [n for n, r in libs.items() if r["umap_init_ts"] == "pca"]
    if pca_init:
        lines += ["", f"The TS map started from the PCA layout (more than 300 tracks, beyond the dense spectral "
                  f"init) for: {', '.join(pca_init)}; every other library used the spectral init."]
    realistic = [n for n in libs if n in ("sample", "lib60", "lib150", "lib400")]
    if realistic:
        gain = max(libs[n]["trustworthiness"]["ts_umap_500"] - libs[n]["trustworthiness"]["ts_umap"]
                   for n in realistic)
        seeds = max(abs(libs[n]["trustworthiness"]["py_umap"] - libs[n]["trustworthiness"]["py_umap_seed7"])
                    for n in realistic)
        lines += ["", f"200 vs 500 epochs: on the realistic libraries 500 epochs scores at most {gain:+.3f} "
                  f"higher, while two umap-learn seeds differ by up to {seeds:.3f}, so 200 is the default."]
    pca_wins = [n for n, r in libs.items()
                if r["trustworthiness"]["ts_pca"] > max(r["trustworthiness"]["py_umap"],
                                                         r["trustworthiness"]["ts_umap"]) + 0.05]
    if pca_wins:
        lines += ["", f"On {', '.join(pca_wins)} every UMAP map, umap-learn's included, is much less "
                  "trustworthy than the plain PCA 2D layout: too few tracks for UMAP's neighbourhoods."]

    lines += ["", "Closeness to the Python map (10-nearest-neighbour overlap, Jaccard; "
              "Procrustes disparity, lower is closer):", "",
              "| Library | Python seed 7 | " + " | ".join(label for label, _ in TS_VARIANTS.values()) + " |",
              "|---|---|" + "---|" * len(TS_VARIANTS)]

    def cell(sim: dict) -> str:
        return f"{sim['knn10_overlap_vs_py']:.2f} / {sim['procrustes_disparity_vs_py']:.2f}"

    for name, r in libs.items():
        s = r["map_similarity"]
        lines.append(f"| {name} | {cell(s['py_umap_seed7'])} | "
                     + " | ".join(cell(s[k]) for k in TS_VARIANTS) + " |")

    lines += ["", "## (b) Timings for a full k=3..8 run (ms)", "",
              "TS engine with its defaults (200 UMAP epochs). Python is warm (numba already compiled, "
              "as on a warm server). Cold = first run in a fresh process/page (includes JIT and worker "
              "start-up); warm = median of the following runs. Chrome 4x = "
              "Emulation.setCPUThrottlingRate 4 on the page's main thread "
              "(DevTools throttling does not reach the worker; the worker figures are unthrottled).", "",
              "| Library | Tracks | Python warm | Node cold | Node warm | Chrome worker cold | "
              "Chrome worker warm | Chrome 4x cold | Chrome 4x warm |",
              "|---|---:|---:|---:|---:|---:|---:|---:|---:|"]
    for name, r in libs.items():
        t, b = r["timings_ms"], r.get("browser", {})
        lines.append(
            f"| {name} | {r['n_tracks']} | {fmt_ms(t['python_warm_median'])} | "
            f"{fmt_ms(t['node_ts_umap']['cold'])} | {fmt_ms(t['node_ts_umap']['warm_median'])} | "
            f"{fmt_ms(b.get('worker_cold'))} | {fmt_ms(b.get('worker_warm_median'))} | "
            f"{fmt_ms(b.get('main_throttled_cold'))} | {fmt_ms(b.get('main_throttled_warm_median'))} |")

    if any("browser" in r for r in libs.values()):
        lines += ["", "Throttling detail (Chrome, ms, cold / warm):", "",
                  "| Library | Main thread 1x | Main thread 4x (200 epochs, default) | "
                  "Main thread 4x, 500 UMAP epochs | Worker 4x (not throttled) |",
                  "|---|---:|---:|---:|---:|"]
        for name, r in libs.items():
            b = r.get("browser")
            if not b:
                continue
            lines.append(
                f"| {name} | {fmt_ms(b['main_warm_median'])} warm | "
                f"{fmt_ms(b['main_throttled_cold'])} / {fmt_ms(b['main_throttled_warm_median'])} | "
                f"{fmt_ms(b['main_throttled_500_cold'])} / {fmt_ms(b['main_throttled_500_warm_median'])} | "
                f"{fmt_ms(b['worker_throttled_warm_median'])} warm |")

    lines += ["", "Node warm time by map variant (ms; the map is computed once, KMeans per k):", "",
              "| Library | " + " | ".join(label for label, _ in TS_VARIANTS.values()) + " |",
              "|---|" + "---:|" * len(TS_VARIANTS)]
    for name, r in libs.items():
        t = r["timings_ms"]
        lines.append(f"| {name} | " + " | ".join(fmt_ms(t[f'node_{k}']['warm_median']) for k in TS_VARIANTS) + " |")

    notes = []
    for name, r in libs.items():
        b = r.get("browser")
        if b:
            same = sum(b["labels_identical_to_node"].values())
            notes.append(f"{name}: labels identical to Node's for {same}/{len(K_VALUES)} k, "
                         f"max |coord| difference Chrome vs Node {b['max_abs_coord_diff_vs_node']:.2g}")
    if notes:
        lines += ["", "Cross-runtime check: " + "; ".join(notes) + ". "
                  "Chrome and Node are both V8. PCA's eigen-solver uses Math.hypot, whose last bit "
                  "engines need not agree on, so on tie-heavy data other browsers could break KMeans ties "
                  "differently too. The map is deterministic within one JS engine but not across "
                  "engines: Math.exp/pow differ in the last bits between engines and versions, and the "
                  "SGD amplifies that, so the same library can come out rotated or rearranged in another "
                  "browser (with the same quality). Phase 1 must therefore persist the map coordinates "
                  "computed once (with the labels), not recompute them on each device and expect the "
                  "same picture."]
    lines += ["", f"Python first call in a fresh process (numba JIT, warm_up): "
              f"{fmt_ms(report['python_first_call_ms'])} ms."]
    lines += phase1_notes(libs) + [""]
    path.write_text("\n".join(lines), encoding="utf-8")


def phase1_notes(libs: dict) -> list[str]:
    small = ""
    if "small" in libs:
        t = libs["small"]["trustworthiness"]
        small = (f" (small, 12 tracks: trustworthiness {t['ts_umap']:.2f} for the TS UMAP, "
                 f"{t['py_umap']:.2f} for umap-learn, {t['ts_pca']:.2f} for PCA 2D)")
    return [
        "", "## Notes for Phase 1", "",
        "- k-means++ treats candidate potentials within 1e-12 (relative, kmeans.ts POTENTIAL_TIE_RTOL) as tied. "
        "Potentials are sums over every track, so their rounding error grows with the library: past a few "
        "thousand tracks the tolerance may need scaling with n.",
        "- The backend's `_effective_k` lacks the TS distinct-points cap (k at most the number of distinct "
        "points in PCA space), so server and browser can disagree on k for degenerate libraries. Phase 1 moves "
        "the compute to the browser, which makes the browser rule canonical.",
        "- Persist the map coordinates (with the labels) once computed: maps differ across JS engines.",
        "- linalg.ts' eigen-solver uses Math.hypot, whose last bit can differ across browsers; on tie-heavy "
        "data that can change the PCA scores' last bits and so KMeans' tie-breaking.",
        f"- UMAP maps score below the PCA 2D layout on ~12-track libraries{small}; consider a minimum track "
        "count for UMAP (engine.ts MIN_TRACKS_FOR_UMAP is 4) and the PCA layout below it.",
    ]


def render_pngs(report: dict, png_dir: Path) -> list[Path]:
    mpl_path = os.environ.get("MPLPATH")
    if mpl_path:
        sys.path.append(mpl_path)
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    # Five categorical slots that pass all-pairs CVD/normal-vision checks on
    # white (dataviz validator), plus a marker shape per cluster.
    colors = ["#257de0", "#00b894", "#f2a600", "#008a17", "#ec4647"]
    markers = ["o", "s", "^", "D", "v"]
    ink, ink2 = "#191919", "#666666"
    png_dir.mkdir(parents=True, exist_ok=True)
    written = []

    def panel(ax, coords, labels, clusters, title, subtitle):
        for c, genres in enumerate(clusters):
            pts = coords[labels == c]
            ax.scatter(pts[:, 0], pts[:, 1], s=42, c=colors[c % 5], marker=markers[c % 5],
                       edgecolors="#ffffff", linewidths=0.8, label=f"{c}: {', '.join(genres)}", zorder=2)
        ax.set_title(title, color=ink, fontsize=11, loc="left", pad=18)
        ax.text(0, 1.015, subtitle, transform=ax.transAxes, color=ink2, fontsize=8.5, va="bottom")
        ax.set_xticks([])
        ax.set_yticks([])
        for spine in ax.spines.values():
            spine.set_color("#e7e7e7")
        ax.set_aspect("equal", adjustable="datalim")

    for name, r in report["libraries"].items():
        labels = np.array(r["_labels_k5"])
        clusters = r["_py_clusters_k5"]
        py = np.asarray(r["_maps"]["py_umap"])
        variants = [("py_umap", "Python: umap-learn"), ("ts_umap", "TypeScript: umap-js (engine)")]
        if name == "sample":
            variants += [("ts_umap_stock", "umap-js stock"), ("ts_pca", "PCA 2D fallback")]
        fig, axes = plt.subplots(1, len(variants), figsize=(5.2 * len(variants), 5.6), dpi=150)
        for ax, (key, title) in zip(axes, variants, strict=True):
            coords = np.asarray(r["_maps"][key])
            if key == "py_umap":
                coords = procrustes(py, py)[0]
                sub = f"trustworthiness {r['trustworthiness'][key]:.3f}"
            else:
                coords = procrustes(py, coords)[1]
                sim = r["map_similarity"][key]
                sub = (f"trustworthiness {r['trustworthiness'][key]:.3f} · 10-NN overlap with Python "
                       f"{sim['knn10_overlap_vs_py']:.2f}")
            panel(ax, coords, labels, clusters, title, sub)
        handles, legend_labels = axes[0].get_legend_handles_labels()
        fig.legend(handles, legend_labels, loc="lower center", bbox_to_anchor=(0.5, 0.035),
                   ncol=min(5, len(clusters)), frameon=False,
                   fontsize=8.5, labelcolor=ink2,
                   title=f"k=5 clusters from the Python pipeline (TS vs Python ARI {r['_ari_k5']:.2f}): top genres",
                   title_fontsize=8.5)
        fig.suptitle(f"{name}: {r['n_tracks']} tracks, k=5. Maps after Procrustes alignment "
                     "(rotation/reflection/scale only) onto the Python map", color=ink, fontsize=11.5, x=0.01,
                     ha="left")
        fig.text(0.01, 0.01, "Tracks by the same artist share genre tags, so they sit on top of each "
                 "other. Trustworthiness is measured against the PCA space (up to 15 components) each map "
                 "was computed from.", color=ink2, fontsize=8)
        fig.tight_layout(rect=(0, 0.14, 1, 0.95))
        out = png_dir / f"phase0_k5_{name}.png"
        fig.savefig(out, facecolor="#ffffff")
        plt.close(fig)
        written.append(out)
        print(f"  wrote {out}")
    return written


def environment(browser: dict | None) -> dict:
    import sklearn
    import umap

    cpu = platform.processor()
    try:
        for line in Path("/proc/cpuinfo").read_text().splitlines():
            if line.startswith("model name"):
                cpu = line.split(":", 1)[1].strip()
                break
    except OSError:
        pass
    node = subprocess.run(["node", "--version"], capture_output=True, text=True).stdout.strip()
    return {
        "cpu": cpu, "cores": os.cpu_count(), "node": node, "python": platform.python_version(),
        "sklearn": sklearn.__version__, "umap": umap.__version__,
        "chrome": f"Chrome {browser['browser']} (headless)" if browser else None,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--reps", type=int, default=5)
    parser.add_argument("--browser", action="store_true", help="run browser_bench.mjs first")
    parser.add_argument("--png-dir", type=Path, default=None, help="where to write k=5 map PNGs")
    args = parser.parse_args()

    print("Writing libraries...")
    paths = write_all()

    if args.browser:
        subprocess.run(["node", str(HERE / "browser_bench.mjs"), "--reps", str(max(args.reps, 5))],
                       check=True, cwd=ROOT)
    browser_path = RESULTS / "browser_timings.json"
    browser = json.loads(browser_path.read_text()) if browser_path.exists() else None

    t0 = time.perf_counter()
    pipeline.warm_up()  # numba JIT: excluded from the warm timings below
    first_call = (time.perf_counter() - t0) * 1000

    with tempfile.TemporaryDirectory() as tmp:
        libs = {name: compare_library(name, path, args.reps, Path(tmp), browser) for name, path in paths.items()}

    report = {
        "generated": time.strftime("%Y-%m-%d %H:%M %Z"),
        "environment": environment(browser),
        "python_first_call_ms": first_call,
        "libraries": libs,
    }
    if args.png_dir:
        render_pngs(report, args.png_dir)

    RESULTS.mkdir(exist_ok=True)
    public = {**report, "libraries": {n: {k: v for k, v in r.items() if not k.startswith("_")}
                                      for n, r in libs.items()}}
    (RESULTS / "phase0_results.json").write_text(json.dumps(public, indent=1) + "\n", encoding="utf-8")
    write_markdown(report, RESULTS / "phase0_results.md")
    print(f"\nWrote {RESULTS / 'phase0_results.md'} and phase0_results.json")


if __name__ == "__main__":
    main()
