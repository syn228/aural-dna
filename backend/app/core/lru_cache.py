"""Small bounded LRU cache for process-wide results (e.g. LLM responses).

Unlike ``TTLStore`` there is no expiry, and every operation is O(1), so it can
be updated in a loop on the event loop without a sweep over all entries.
"""

from collections import OrderedDict
from typing import Any


class LRUCache:
    def __init__(self, max_items: int) -> None:
        self.max_items = max_items
        self._data: OrderedDict[str, Any] = OrderedDict()

    def get(self, key: str, default: Any = None) -> Any:
        if key not in self._data:
            return default
        self._data.move_to_end(key)
        return self._data[key]

    def set(self, key: str, value: Any) -> None:
        self._data[key] = value
        self._data.move_to_end(key)
        while len(self._data) > self.max_items:
            self._data.popitem(last=False)  # least recently used

    def clear(self) -> None:
        self._data.clear()

    def __contains__(self, key: object) -> bool:
        return key in self._data

    def __len__(self) -> int:
        return len(self._data)
