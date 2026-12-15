"""Tiny in-memory key/value store with per-entry expiry and a size cap.

Used for user sessions, cached analysis results and rate-limit logs.  Everything
lives in process memory (Render free tier = one instance), so the store only
has to be cheap and bounded:

* expired entries are dropped lazily on ``get`` and swept on every ``set``;
* once ``max_items`` is reached, the entries closest to expiry are evicted;
* with ``sliding=True`` a successful ``get`` pushes the expiry forward
  (idle timeout rather than absolute timeout);
* ``on_evict(key, value)``, if given, is called whenever the store itself drops
  an entry (expiry or size cap) — not for ``pop``, ``clear`` or overwrites,
  which the caller asked for.
"""

import logging
import time
from collections.abc import Callable
from typing import Any

logger = logging.getLogger(__name__)


class TTLStore:
    def __init__(
        self,
        ttl: float,
        max_items: int,
        *,
        sliding: bool = False,
        clock: Callable[[], float] = time.monotonic,
        on_evict: Callable[[str, Any], None] | None = None,
    ) -> None:
        self.ttl = ttl
        self.max_items = max_items
        self.sliding = sliding
        self._clock = clock
        self._on_evict = on_evict
        self._data: dict[str, tuple[float, Any]] = {}

    def get(self, key: str | None, default: Any = None) -> Any:
        if key is None:
            return default
        item = self._data.get(key)
        if item is None:
            return default
        expires_at, value = item
        now = self._clock()
        if now >= expires_at:
            del self._data[key]
            self._evicted([(key, value)])
            return default
        if self.sliding:
            self._data[key] = (now + self.ttl, value)
        return value

    def set(self, key: str, value: Any) -> None:
        now = self._clock()
        self._sweep(now)
        self._data.pop(key, None)
        evicted = []
        while len(self._data) >= self.max_items:
            # Evict whichever entry would expire soonest (≈ least recently used
            # for sliding stores).
            oldest = min(self._data, key=lambda k: self._data[k][0])
            evicted.append((oldest, self._data.pop(oldest)[1]))
        self._data[key] = (now + self.ttl, value)
        self._evicted(evicted)

    def pop(self, key: str | None, default: Any = None) -> Any:
        if key is None:
            return default
        item = self._data.pop(key, None)
        if item is None or self._clock() >= item[0]:
            return default
        return item[1]

    def clear(self) -> None:
        self._data.clear()

    def __len__(self) -> int:
        self._sweep(self._clock())
        return len(self._data)

    def _sweep(self, now: float) -> None:
        expired = [k for k, (exp, _) in self._data.items() if now >= exp]
        self._evicted([(k, self._data.pop(k)[1]) for k in expired])

    def _evicted(self, items: list[tuple[str, Any]]) -> None:
        # Called once the store is consistent again, so callbacks may use it
        if self._on_evict is not None:
            for key, value in items:
                try:
                    self._on_evict(key, value)
                except Exception:
                    # A failing callback must not break the unrelated store
                    # operation that triggered the sweep, or skip other items.
                    logger.exception("TTLStore on_evict callback failed for %r", key)
