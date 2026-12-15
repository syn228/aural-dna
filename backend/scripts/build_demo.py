"""Build the static demo profile served at /demo (no backend needed).

Runs the real ML pipeline (app/ml/pipeline.py) once and writes the exact
/api/analysis/clusters response for every archetype count in 3..8 to
frontend/public/sample-data/analysis.json:

    {
      "meta": {"source": ..., "description": ..., "default_k": 5, "k_values": [3, ..., 8]},
      "by_k": {"3": <response>, "4": <response>, ..., "8": <response>}
    }

Usage (from backend/):

    # Synthetic sample library (default) — no network, no OpenAI
    python scripts/build_demo.py

    # From saved /api/analysis/clusters responses of a real session.  Tracks
    # are taken from the first file; archetype labels are reused from every
    # file whose clusters match (save one response per archetype count to
    # cover them all, otherwise generic labels are used).  --description is
    # required here: it is shown in the banner, so say whose data it is.
    python scripts/build_demo.py --from-dump k5.json [k3.json k4.json ...] \
        --description "a real listening history, shared with permission"
"""

import argparse
import json
import random
import sys
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BACKEND))

from app.ml.pipeline import K_VALUES, run_pipeline_all_k  # noqa: E402
from app.services.ingest import build_features  # noqa: E402

DEFAULT_OUTPUT = BACKEND.parent / "frontend" / "public" / "sample-data" / "analysis.json"
DEFAULT_K = 5
RANGES = ("short_term", "medium_term", "long_term")

# ---------------------------------------------------------------------------
# Synthetic library: well-known artists, plausible LLM-style genre tags, real
# song titles.  Grouped by "family" so labels can be assigned deterministically.
# Per-family odds of a track appearing in (recent, 6 months, all time).
# ---------------------------------------------------------------------------
FAMILIES: dict[str, dict] = {
    "rap": {
        "odds": (0.5, 0.6, 0.6),
        "artists": [
            ("Kendrick Lamar", ["hip hop", "conscious hip hop", "west coast rap", "jazz rap"],
             ["HUMBLE.", "Alright"]),
            ("J. Cole", ["hip hop", "conscious hip hop", "southern hip hop"],
             ["No Role Modelz", "Middle Child"]),
            ("Tyler, The Creator", ["hip hop", "alternative hip hop", "neo soul"],
             ["EARFQUAKE", "See You Again"]),
            ("OutKast", ["hip hop", "southern hip hop", "alternative hip hop", "funk"],
             ["Ms. Jackson", "Hey Ya!"]),
            ("A Tribe Called Quest", ["hip hop", "jazz rap", "east coast hip hop", "conscious hip hop"],
             ["Can I Kick It?", "Electric Relaxation"]),
            ("Nas", ["hip hop", "east coast hip hop", "conscious hip hop", "boom bap"],
             ["N.Y. State of Mind", "The World Is Yours"]),
            ("Travis Scott", ["hip hop", "trap", "psychedelic hip hop"],
             ["SICKO MODE", "goosebumps"]),
        ],
    },
    "soul": {
        "odds": (0.6, 0.6, 0.4),
        "artists": [
            ("Frank Ocean", ["r&b", "alternative r&b", "neo soul"],
             ["Pink + White", "Thinkin Bout You"]),
            ("SZA", ["r&b", "alternative r&b", "neo soul", "pop"],
             ["Good Days", "Kill Bill"]),
            ("D'Angelo", ["neo soul", "r&b", "funk", "soul"],
             ["Untitled (How Does It Feel)", "Really Love"]),
            ("Erykah Badu", ["neo soul", "r&b", "soul", "jazz"],
             ["On & On", "Tyrone"]),
            ("Marvin Gaye", ["soul", "motown", "r&b", "funk"],
             ["What's Going On", "Let's Get It On"]),
            ("Amy Winehouse", ["soul", "neo soul", "retro soul", "jazz"],
             ["Back to Black", "Rehab"]),
        ],
    },
    "indie": {
        "odds": (0.3, 0.5, 0.8),
        "artists": [
            ("Radiohead", ["alternative rock", "art rock", "experimental rock"],
             ["Weird Fishes/Arpeggi", "Paranoid Android"]),
            ("Arctic Monkeys", ["indie rock", "garage rock", "alternative rock"],
             ["Do I Wanna Know?", "505"]),
            ("The Strokes", ["indie rock", "garage rock revival", "post-punk revival"],
             ["Last Nite", "Reptilia"]),
            ("Tame Impala", ["psychedelic rock", "indie rock", "neo-psychedelia", "synth pop"],
             ["The Less I Know the Better", "Let It Happen"]),
            ("Pixies", ["alternative rock", "indie rock", "noise pop"],
             ["Where Is My Mind?", "Here Comes Your Man"]),
            ("The Smiths", ["indie pop", "post-punk", "jangle pop", "alternative rock"],
             ["There Is a Light That Never Goes Out", "This Charming Man"]),
            ("Joy Division", ["post-punk", "gothic rock", "new wave"],
             ["Love Will Tear Us Apart", "Disorder"]),
        ],
    },
    "electronic": {
        "odds": (0.8, 0.6, 0.3),
        "artists": [
            ("Daft Punk", ["french house", "electronic", "house", "disco"],
             ["One More Time", "Digital Love"]),
            ("Aphex Twin", ["idm", "electronic", "ambient techno"],
             ["Avril 14th", "Windowlicker"]),
            ("Four Tet", ["electronic", "idm", "house", "downtempo"],
             ["Baby", "Two Thousand and Seventeen"]),
            ("Disclosure", ["uk garage", "house", "deep house", "electronic"],
             ["Latch", "You & Me"]),
            ("Fred again..", ["house", "uk garage", "electronic"],
             ["Marea (we've lost dancing)", "Delilah (pull me out of this)"]),
            ("Burial", ["uk garage", "dubstep", "ambient", "electronic"],
             ["Archangel", "Near Dark"]),
        ],
    },
    "pop": {
        "odds": (0.7, 0.6, 0.3),
        "artists": [
            ("Taylor Swift", ["pop", "synth pop", "country pop", "singer-songwriter"],
             ["Cruel Summer", "All Too Well"]),
            ("Dua Lipa", ["pop", "dance pop", "disco pop"],
             ["Levitating", "Don't Start Now"]),
            ("The Weeknd", ["pop", "synth pop", "r&b", "alternative r&b"],
             ["Blinding Lights", "Save Your Tears"]),
            ("Billie Eilish", ["pop", "electropop", "alternative pop"],
             ["bad guy", "Happier Than Ever"]),
            ("Harry Styles", ["pop", "pop rock", "soft rock"],
             ["As It Was", "Watermelon Sugar"]),
            ("Charli XCX", ["pop", "hyperpop", "electropop", "dance pop"],
             ["360", "Von dutch"]),
        ],
    },
    "jazz": {
        "odds": (0.2, 0.4, 0.8),
        "artists": [
            ("Miles Davis", ["jazz", "cool jazz", "modal jazz", "hard bop"],
             ["So What", "Blue in Green"]),
            ("John Coltrane", ["jazz", "hard bop", "modal jazz", "spiritual jazz"],
             ["Giant Steps", "My Favorite Things"]),
            ("Bill Evans", ["jazz", "cool jazz", "jazz piano"],
             ["Waltz for Debby", "Peace Piece"]),
            ("Thelonious Monk", ["jazz", "bebop", "hard bop", "jazz piano"],
             ["'Round Midnight", "Straight, No Chaser"]),
            ("Kamasi Washington", ["jazz", "spiritual jazz", "jazz fusion"],
             ["The Rhythm Changes", "Truth"]),
        ],
    },
    "folk": {
        "odds": (0.4, 0.5, 0.6),
        "artists": [
            ("Bon Iver", ["indie folk", "chamber folk", "folktronica"],
             ["Skinny Love", "Holocene"]),
            ("Fleet Foxes", ["indie folk", "chamber folk", "baroque pop"],
             ["White Winter Hymnal", "Mykonos"]),
            ("Phoebe Bridgers", ["indie folk", "indie rock", "singer-songwriter"],
             ["Motion Sickness", "Kyoto"]),
            ("Joni Mitchell", ["folk", "singer-songwriter", "folk rock"],
             ["A Case of You", "Big Yellow Taxi"]),
            ("Nick Drake", ["folk", "chamber folk", "singer-songwriter"],
             ["Pink Moon", "Northern Sky"]),
        ],
    },
    "metal": {
        "odds": (0.2, 0.3, 0.7),
        "artists": [
            ("Metallica", ["thrash metal", "heavy metal", "hard rock"],
             ["Master of Puppets", "Enter Sandman"]),
            ("Deftones", ["alternative metal", "nu metal", "shoegaze"],
             ["Change (In the House of Flies)", "My Own Summer (Shove It)"]),
            ("Tool", ["progressive metal", "alternative metal", "art rock"],
             ["Schism", "Lateralus"]),
            ("Black Sabbath", ["heavy metal", "hard rock", "doom metal"],
             ["Paranoid", "War Pigs"]),
        ],
    },
}


def synthetic_library(seed: int = 7) -> list[dict]:
    """~90 tracks shaped like ``ingest()`` rows (no album art / Spotify links)."""
    rng = random.Random(seed)
    tracks = []
    for family, spec in FAMILIES.items():
        for artist, genres, titles in spec["artists"]:
            for title in titles:
                ranges = [r for r, p in zip(RANGES, spec["odds"], strict=True) if rng.random() < p]
                tracks.append({
                    "track_id":      f"demo-{len(tracks) + 1:03d}",
                    "track_name":    title,
                    "artist_name":   artist,
                    "album_art_url": None,
                    "spotify_url":   None,
                    "genres":        genres,
                    "time_ranges":   ranges or [rng.choice(RANGES)],
                    "_family":       family,
                })
    return tracks


# ---------------------------------------------------------------------------
# Hardcoded archetype labels for the synthetic library (no OpenAI calls).
# Keyed by the families that make up >= 20% of a cluster; clusters mixing
# four or more families get the "broad" label.
# ---------------------------------------------------------------------------
BROAD = "broad"
ARCHETYPES: dict[frozenset[str] | str, tuple[str, str]] = {
    frozenset({"rap"}): (
        "Concrete Verse Architects",
        "You gravitate toward rappers who build whole worlds out of bars, from boom-bap "
        "storytelling to woozy, psychedelic trap. Lyrics matter here — this is where you "
        "go to think, not just to nod along.",
    ),
    frozenset({"soul"}): (
        "Velvet Late-Night Confessions",
        "You're drawn to warm, slow-burning R&B and neo-soul that sounds like 2 a.m. "
        "honesty. Silky grooves, lush harmonies and vocals that feel like they're telling "
        "you a secret.",
    ),
    frozenset({"indie"}): (
        "Fuzzed-Out Night Drivers",
        "You like your guitars a little ragged and your melodies bittersweet, from jangly "
        "post-punk to wiry garage rock. It's music for headphones, city lights and staring "
        "out of bus windows.",
    ),
    frozenset({"electronic"}): (
        "Neon Pulse Cartographers",
        "You chase the glow of the dancefloor and the hush of the comedown, from French "
        "house to skittering UK garage. Rhythm is the point, but there's always some "
        "melancholy hiding under the kick drum.",
    ),
    frozenset({"pop"}): (
        "Glitter Hook Maximalists",
        "You have no shame about a perfect chorus, and you shouldn't: sleek synths, disco "
        "basslines and hooks engineered to stick. This is your main-character, "
        "windows-down soundtrack.",
    ),
    frozenset({"jazz"}): (
        "Blue Note Insomniacs",
        "You lean into the long, searching solos and smoky chord changes of modal and "
        "spiritual jazz. It's music for slow evenings when you'd rather listen closely "
        "than talk.",
    ),
    frozenset({"folk"}): (
        "Candlelit Cabin Storytellers",
        "You gravitate toward hushed voices, fingerpicked guitars and harmonies that sound "
        "recorded in a wooden room. These are songs about seasons, memory and quietly "
        "falling apart.",
    ),
    frozenset({"metal"}): (
        "Iron Riff Purists",
        "You still believe in the mighty riff — heavy, slow and unapologetically loud. "
        "Thrash precision and doom-laden weight give you somewhere to put the big feelings.",
    ),
    frozenset({"indie", "metal"}): (
        "Art-Rock Heavy Thinkers",
        "You like guitar music that's both cerebral and crushing, from restless art-rock "
        "experiments to labyrinthine alt-metal riffs. Odd time signatures and huge "
        "dynamics are a feature, not a bug.",
    ),
    frozenset({"folk", "metal"}): (
        "Quiet-Loud Extremists",
        "Your library swings between hushed chamber folk and full-volume heavy metal, with "
        "very little in between. Both are about intensity — one whispers it, the other "
        "turns it up to eleven.",
    ),
    frozenset({"pop", "metal"}): (
        "Pop Hooks, Heavy Hearts",
        "You file glossy synth-pop right next to brooding alternative metal, and somehow it "
        "works. Big emotions and even bigger choruses are the common thread.",
    ),
    BROAD: (
        "Genre-Hopping Omnivore",
        "This is the wide middle of your taste, where indie guitars, acoustic songwriters "
        "and a few curveballs sit side by side. You follow songs rather than scenes, and "
        "it shows.",
    ),
}


def _fallback_label(cluster: dict, label: str | None = None) -> dict:
    """Same wording as the server's fallback when the LLM gives no label."""
    genres = ", ".join(cluster.get("top_genres", [])[:3])
    return {
        "label": label or f"Sonic Archetype {cluster['cluster_id']}",
        "description": (
            f"A distinctive cluster built around {genres}. This archetype reflects a "
            "consistent and recognisable corner of your musical taste."
        ),
    }


def synthetic_labeller(tracks: list[dict]):
    family_of = {t["track_id"]: t["_family"] for t in tracks}

    def label(clusters: list[dict]) -> dict[int, dict]:
        out: dict[int, dict] = {}
        for c in clusters:
            counts: dict[str, int] = {}
            for t in c["tracks"]:
                fam = family_of[t["track_id"]]
                counts[fam] = counts.get(fam, 0) + 1
            n = c["track_count"]
            significant = [f for f, x in counts.items() if x / n >= 0.12]
            key = BROAD if len(significant) >= 4 else frozenset(
                f for f, x in counts.items() if x / n >= 0.2
            )
            if key in ARCHETYPES:
                name, description = ARCHETYPES[key]
                out[c["cluster_id"]] = {"label": name, "description": description}
            else:
                print(f"  ! no hardcoded label for families {sorted(counts)}; using fallback")
                out[c["cluster_id"]] = _fallback_label(c, "Uncharted Crossroads")
        return out

    return label


def _fingerprint(genres: list[str]) -> str:
    # Genre fingerprint as in app.services.labelling._fingerprint.  All dumps
    # come from one library, so matching labels on genres alone is fine here.
    return "|".join(sorted(g.lower() for g in genres))


def dump_labeller(dumps: list[dict]):
    known: dict[str, dict] = {}
    for dump in dumps:
        for c in dump.get("clusters", []):
            if c.get("label"):
                known[_fingerprint(c.get("top_genres", []))] = {
                    "label": c["label"], "description": c.get("description", ""),
                }

    def label(clusters: list[dict]) -> dict[int, dict]:
        out = {}
        for c in clusters:
            fp = _fingerprint(c.get("top_genres", []))
            out[c["cluster_id"]] = known.get(fp) or _fallback_label(c)
        missing = sum(1 for c in clusters if _fingerprint(c.get("top_genres", [])) not in known)
        if missing:
            print(f"  ! {missing}/{len(clusters)} clusters had no label in the dumps; using generic labels")
        return out

    return label


def tracks_from_dump(dump: dict) -> list[dict]:
    """Recover the analysed tracks (in server order) from a saved response."""
    keys = ("track_id", "track_name", "artist_name", "album_art_url", "spotify_url",
            "genres", "time_ranges")
    return [{k: p.get(k) for k in keys} for p in dump["points"]]


def build(tracks: list[dict], labeller, ingest_stats: dict, meta: dict) -> dict:
    features, feature_cols = build_features(tracks)
    result = run_pipeline_all_k(features, feature_cols, tracks)

    by_k = {}
    for k in K_VALUES:
        body = result.for_k(k)
        labels = labeller(body["clusters"])
        for cluster in body["clusters"]:
            cluster["label"] = labels[cluster["cluster_id"]]["label"]
            cluster["description"] = labels[cluster["cluster_id"]]["description"]
        body["ingest"] = dict(ingest_stats)
        by_k[str(k)] = body
        print(f"  k={k}: " + " · ".join(
            f"{c['label']} ({c['track_count']})" for c in body["clusters"]
        ))

    return {
        "meta": {**meta, "default_k": DEFAULT_K, "k_values": list(K_VALUES)},
        "by_k": by_k,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--from-dump", nargs="+", metavar="JSON",
                        help="saved /api/analysis/clusters response(s) to build from")
    parser.add_argument("--description",
                        help="text shown after 'Sample profile —' in the banner "
                             "(required with --from-dump)")
    parser.add_argument("-o", "--output", type=Path, default=DEFAULT_OUTPUT)
    args = parser.parse_args()
    if args.from_dump and not (args.description or "").strip():
        # Never claim "shared with permission" on someone's behalf by default
        parser.error(
            "--description is required with --from-dump: it is shown in the demo "
            "banner, so describe whose listening data this is (and that they agreed)"
        )

    if args.from_dump:
        dumps = [json.loads(Path(p).read_text(encoding="utf-8")) for p in args.from_dump]
        tracks = tracks_from_dump(dumps[0])
        n = len(tracks)
        ingest_stats = dumps[0].get("ingest") or {
            "total_fetched": n, "total_after_dedup": n, "total_after_drop": n,
        }
        meta = {"source": "dump", "description": args.description.strip()}
        labeller = dump_labeller(dumps)
    else:
        tracks = synthetic_library()
        n = len(tracks)
        n_artists = len({t["artist_name"] for t in tracks})
        ingest_stats = {
            "total_fetched": sum(len(t["time_ranges"]) for t in tracks),
            "total_after_dedup": n,
            "total_after_drop": n,
        }
        meta = {
            "source": "synthetic",
            "description": args.description or (
                f"a synthetic library of {n} tracks by {n_artists} well-known artists, "
                "not a real listener's history."
            ),
        }
        labeller = synthetic_labeller(tracks)

    print(f"Building demo from {meta['source']} data ({n} tracks)...")
    demo = build(tracks, labeller, ingest_stats, meta)

    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(
        json.dumps(demo, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8"
    )
    print(f"Wrote {args.output} ({args.output.stat().st_size / 1024:.0f} KB)")


if __name__ == "__main__":
    main()
