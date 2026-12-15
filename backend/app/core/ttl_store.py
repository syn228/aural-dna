"""Tiny in-memory key/value store with per-entry expiry and a size cap.

Used for OAuth states, user sessions and cached analysis results.  Everything
lives in process memory (Render free tier = one instance), so the store only
has to be cheap and bounded:

* expired entries are dropped lazily on ``get`` and swept on every ``set``;
* once ``max_items`` is reached, the entries closest to expiry are evicted;
* with ``sliding=True`` a successful ``get`` pushes the expiry forward
  (idle timeout rather than absolute timeout).
"""

import time
from collections.abc import Callable
from typing import Any


class TTLStore:
    def __init__(
        self,
        ttl: float,
        max_items: int,
        *,
        sliding: bool = False,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.ttl = ttl
        self.max_items = max_items
        self.sliding = sliding
        self._clock = clock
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
            return default
        if self.sliding:
            self._data[key] = (now + self.ttl, value)
        return value

    def set(self, key: str, value: Any) -> None:
        now = self._clock()
        self._sweep(now)
        self._data.pop(key, None)
        while len(self._data) >= self.max_items:
            # Evict whichever entry would expire soonest (≈ least recently used
            # for sliding stores).
            oldest = min(self._data, key=lambda k: self._data[k][0])
            del self._data[oldest]
        self._data[key] = (now + self.ttl, value)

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
        for k in expired:
            del self._data[k]
