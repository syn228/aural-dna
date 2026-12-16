"""Synthetic test libraries for the Phase 0 taste-engine comparison.

Writes scripts/phase0/libraries/<name>.json, each a list of tracks shaped like
the backend's ingest rows (track_id, track_name, artist_name, album_art_url,
spotify_url, genres, time_ranges):

* ``sample``  — the 92-track library behind frontend/public/sample-data
  (backend/scripts/build_demo.py's ``synthetic_library(seed=7)``), in the same
  order as the committed analysis.json.
* ``lib60``   — ~60 tracks: a random subset of build_demo's artists with one
  or two songs each and noisier genre tags (dropped and borrowed tags), so
  families overlap more than in the clean sample.
* ``lib150``  — ~150 tracks: every build_demo artist (some with a third song),
  plus crossover artists that straddle two families, also with noisy tags.
* ``lib400``  — 400 tracks: every build_demo and crossover artist plus five
  made-up artists per family (2-4 of the family's genres each), noisy tags,
  1-9 songs per artist (about 4 on average). Above umap.ts'
  MAX_DENSE_SPECTRAL (300 points), so the TS map starts from the PCA layout
  instead of the dense spectral init.

Stress libraries, built to break exact agreement rather than to look real:

* ``ties``    — 150 tracks tagged from a 12-genre vocabulary (each genre with
  probability 0.3), so the multi-hot rows are binary-like and many distances
  tie exactly: KMeans' tie-breaking (rounding) decides labels.
* ``small``   — 12 tracks by 7 build_demo artists, the smallest library the
  UI would analyse with k up to 6.
* ``degenerate`` — 40 tracks with one unique genre each: every non-zero PCA
  eigenvalue is equal, so the 15 kept components are an arbitrary basis of a
  39-dimensional eigenspace in either implementation.

Usage (from the repo root):  python scripts/phase0/libraries.py
"""

import json
import random
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "backend" / "scripts"))
sys.path.insert(0, str(ROOT / "backend"))

from build_demo import FAMILIES, RANGES, synthetic_library  # noqa: E402

OUT_DIR = Path(__file__).resolve().parent / "libraries"
SAMPLE_JSON = ROOT / "frontend" / "public" / "sample-data" / "analysis.json"

# Artists that sit between families (genre tags in the same LLM-ish style)
CROSSOVER_ARTISTS = [
    ("Gorillaz", ["alternative hip hop", "electronic", "trip hop", "alternative rock"]),
    ("Björk", ["art pop", "electronic", "experimental", "idm"]),
    ("Massive Attack", ["trip hop", "electronic", "downtempo"]),
    ("Thundercat", ["jazz fusion", "funk", "neo soul", "r&b"]),
    ("Childish Gambino", ["hip hop", "funk", "r&b", "pop"]),
    ("Portishead", ["trip hop", "downtempo", "alternative rock"]),
    ("LCD Soundsystem", ["dance punk", "electronic", "indie rock", "post-punk"]),
    ("Lorde", ["pop", "electropop", "art pop", "indie pop"]),
    ("Mitski", ["indie rock", "indie pop", "singer-songwriter"]),
    ("Robert Glasper", ["jazz", "neo soul", "r&b", "jazz fusion"]),
    ("Sufjan Stevens", ["indie folk", "chamber folk", "baroque pop", "electronic"]),
    ("Nine Inch Nails", ["industrial rock", "alternative metal", "electronic"]),
]

EXTRA_TITLES = ["(Live)", "(Remastered)", "(Demo)", "(Acoustic)", "(Extended Mix)"]


def _ranges(rng: random.Random, odds) -> list[str]:
    ranges = [r for r, p in zip(RANGES, odds, strict=True) if rng.random() < p]
    return ranges or [rng.choice(RANGES)]


def _noisy(genres: list[str], pool: list[str], rng: random.Random) -> list[str]:
    """Drop a non-leading tag and/or borrow one from another artist."""
    out = list(genres)
    if len(out) > 2 and rng.random() < 0.35:
        out.pop(rng.randrange(1, len(out)))
    if rng.random() < 0.35:
        extra = rng.choice(pool)
        if extra not in out:
            out.append(extra)
    return out


def sample_library() -> list[dict]:
    """The committed sample profile's tracks, checked against build_demo."""
    demo = json.loads(SAMPLE_JSON.read_text(encoding="utf-8"))
    keys = ("track_id", "track_name", "artist_name", "album_art_url", "spotify_url",
            "genres", "time_ranges")
    tracks = [{k: p.get(k) for k in keys} for p in demo["by_k"]["5"]["points"]]
    rebuilt = [{k: t[k] for k in keys} for t in synthetic_library()]
    assert tracks == rebuilt, "analysis.json no longer matches build_demo.synthetic_library()"
    return tracks


def lib60(seed: int = 11) -> list[dict]:
    rng = random.Random(seed)
    pool = sorted({g for spec in FAMILIES.values() for _, genres, _ in spec["artists"] for g in genres})
    tracks = []
    for spec in FAMILIES.values():
        artists = rng.sample(spec["artists"], k=max(2, round(len(spec["artists"]) * 0.8)))
        for artist, genres, titles in artists:
            tags = _noisy(genres, pool, rng)
            for title in titles[: rng.choice((1, 2, 2))]:
                tracks.append({
                    "track_id": f"lib60-{len(tracks) + 1:03d}",
                    "track_name": title,
                    "artist_name": artist,
                    "album_art_url": None,
                    "spotify_url": None,
                    "genres": tags,
                    "time_ranges": _ranges(rng, spec["odds"]),
                })
    return tracks


def lib150(seed: int = 23) -> list[dict]:
    rng = random.Random(seed)
    pool = sorted({g for spec in FAMILIES.values() for _, genres, _ in spec["artists"] for g in genres})
    entries = [(artist, genres, titles, spec["odds"])
               for spec in FAMILIES.values() for artist, genres, titles in spec["artists"]]
    entries += [(artist, genres, ["Track 1", "Track 2", "Track 3"], (0.5, 0.5, 0.5))
                for artist, genres in CROSSOVER_ARTISTS]
    tracks = []
    for artist, genres, titles, odds in entries:
        tags = _noisy(genres, pool, rng)
        names = list(titles)
        if len(names) == 2 and rng.random() < 0.6:
            names.append(f"{names[0]} {rng.choice(EXTRA_TITLES)}")
        for title in names:
            tracks.append({
                "track_id": f"lib150-{len(tracks) + 1:03d}",
                "track_name": title,
                "artist_name": artist,
                "album_art_url": None,
                "spotify_url": None,
                "genres": tags,
                "time_ranges": _ranges(rng, odds),
            })
    return tracks


def lib400(seed: int = 37, n: int = 400) -> list[dict]:
    rng = random.Random(seed)
    pool = sorted({g for spec in FAMILIES.values() for _, genres, _ in spec["artists"] for g in genres})
    artists = []  # (name, tags, time-range odds)
    for family, spec in FAMILIES.items():
        family_pool = sorted({g for _, genres, _ in spec["artists"] for g in genres})
        for artist, genres, _ in spec["artists"]:
            artists.append((artist, _noisy(genres, pool, rng), spec["odds"]))
        for j in range(1, 6):
            tags = rng.sample(family_pool, k=rng.randint(2, 4))
            artists.append((f"{family.title()} Act {j}", _noisy(tags, pool, rng), spec["odds"]))
    artists += [(artist, _noisy(genres, pool, rng), (0.5, 0.5, 0.5)) for artist, genres in CROSSOVER_ARTISTS]
    counts = [1] * len(artists)
    while sum(counts) < n:
        counts[rng.randrange(len(artists))] += 1
    tracks = []
    for (artist, tags, odds), count in zip(artists, counts, strict=True):
        for song in range(1, count + 1):
            tracks.append(_track("lib400", len(tracks) + 1, f"Song {song}", artist, tags, _ranges(rng, odds)))
    return tracks


def _track(prefix: str, i: int, title: str, artist: str, genres: list[str], ranges: list[str]) -> dict:
    return {
        "track_id": f"{prefix}-{i:03d}",
        "track_name": title,
        "artist_name": artist,
        "album_art_url": None,
        "spotify_url": None,
        "genres": genres,
        "time_ranges": ranges,
    }


def ties(seed: int = 31, n: int = 150) -> list[dict]:
    rng = random.Random(seed)
    vocab = ["ambient", "blues", "country", "disco", "funk", "grunge",
             "house", "jazz", "punk", "reggae", "soul", "techno"]
    tracks = []
    for i in range(1, n + 1):
        tags = [g for g in vocab if rng.random() < 0.3] or [rng.choice(vocab)]
        tracks.append(_track("ties", i, f"Song {i}", f"Artist {i:03d}", tags,
                             _ranges(rng, (0.5, 0.5, 0.5))))
    return tracks


def small(seed: int = 5) -> list[dict]:
    rng = random.Random(seed)
    families = rng.sample(sorted(FAMILIES), k=7)
    tracks = []
    for f, family in enumerate(families):
        spec = FAMILIES[family]
        artist, genres, titles = rng.choice(spec["artists"])
        for title in titles[: 2 if f < 5 else 1]:  # 5 x 2 + 2 x 1 = 12 tracks
            tracks.append(_track("small", len(tracks) + 1, title, artist, list(genres),
                                 _ranges(rng, spec["odds"])))
    return tracks


def degenerate(n: int = 40) -> list[dict]:
    rng = random.Random(41)
    pool = sorted({g for spec in FAMILIES.values() for _, genres, _ in spec["artists"] for g in genres})
    return [_track("degenerate", i + 1, f"Song {i + 1}", f"Artist {i + 1:02d}", [genre],
                   _ranges(rng, (0.5, 0.5, 0.5)))
            for i, genre in enumerate(rng.sample(pool, k=n))]


LIBRARIES = {"sample": sample_library, "lib60": lib60, "lib150": lib150, "lib400": lib400,
             "ties": ties, "small": small, "degenerate": degenerate}


def write_all() -> dict[str, Path]:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    paths = {}
    for name, build in LIBRARIES.items():
        tracks = build()
        path = OUT_DIR / f"{name}.json"
        path.write_text(json.dumps(tracks, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        n_artists = len({t["artist_name"] for t in tracks})
        n_genres = len({g for t in tracks for g in t["genres"]})
        n_profiles = len({tuple(sorted(t["genres"])) for t in tracks})
        print(f"  {name}: {len(tracks)} tracks, {n_artists} artists, {n_genres} genres, "
              f"{n_profiles} distinct genre profiles -> {path.name}")
        paths[name] = path
    return paths


if __name__ == "__main__":
    write_all()
