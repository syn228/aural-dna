from app.core.ttl_store import TTLStore


class FakeClock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


def test_entries_expire_after_ttl():
    clock = FakeClock()
    store = TTLStore(ttl=10, max_items=10, clock=clock)
    store.set("a", 1)
    clock.now += 9.9
    assert store.get("a") == 1
    clock.now += 0.1
    assert store.get("a") is None
    assert len(store) == 0


def test_sliding_ttl_refreshes_on_access():
    clock = FakeClock()
    store = TTLStore(ttl=10, max_items=10, sliding=True, clock=clock)
    store.set("a", 1)
    for _ in range(5):
        clock.now += 8
        assert store.get("a") == 1  # each access pushes expiry forward
    clock.now += 10
    assert store.get("a") is None


def test_fixed_ttl_does_not_slide():
    clock = FakeClock()
    store = TTLStore(ttl=10, max_items=10, clock=clock)
    store.set("a", 1)
    clock.now += 8
    assert store.get("a") == 1
    clock.now += 8
    assert store.get("a") is None


def test_size_cap_evicts_soonest_expiring():
    clock = FakeClock()
    store = TTLStore(ttl=100, max_items=3, sliding=True, clock=clock)
    for key in "abc":
        store.set(key, key)
        clock.now += 1
    store.get("a")  # "a" is now the most recently used
    store.set("d", "d")
    assert len(store) == 3
    assert store.get("b") is None
    assert {store.get(k) for k in "acd"} == {"a", "c", "d"}


def test_set_sweeps_expired_entries():
    clock = FakeClock()
    store = TTLStore(ttl=10, max_items=100, clock=clock)
    for i in range(50):
        store.set(str(i), i)
    clock.now += 11
    store.set("new", 1)
    assert store._data.keys() == {"new"}


def test_pop_is_single_use_and_respects_expiry():
    clock = FakeClock()
    store = TTLStore(ttl=10, max_items=10, clock=clock)
    store.set("a", 1)
    assert store.pop("a") == 1
    assert store.pop("a") is None
    store.set("b", 2)
    clock.now += 10
    assert store.pop("b") is None
    assert store.pop(None) is None


def test_on_evict_fires_for_expiry_and_size_cap_only():
    clock = FakeClock()
    evicted = []
    store = TTLStore(
        ttl=10, max_items=2, clock=clock, on_evict=lambda k, v: evicted.append((k, v)),
    )
    store.set("a", 1)
    clock.now += 11
    assert store.get("a") is None                  # lazy expiry on get
    assert evicted == [("a", 1)]

    store.set("b", 2)
    clock.now += 11
    store.set("c", 3)                              # sweep on set
    assert evicted[-1] == ("b", 2)

    store.set("d", 4)
    store.set("e", 5)                              # size cap evicts "c"
    assert evicted[-1] == ("c", 3)

    store.set("d", 44)                             # overwrite: not an eviction
    store.pop("e")                                 # explicit pop: not an eviction
    store.clear()
    assert evicted == [("a", 1), ("b", 2), ("c", 3)]
