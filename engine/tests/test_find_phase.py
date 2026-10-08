"""The resolve-time FIND phase: audio pages located while the link is fetched.

Three outcomes must stay distinguishable:
  - found        → track.source_url set (download skips its search)
  - not found    → track.find_error set (UI shows a red, unselectable row)
  - pending      → neither (budget expired; searched at download time)
"""

import threading

from starlette.testclient import TestClient

from app import jobs, main
from app.models import Collection, Track


def _track(tid: str, source: str | None = None) -> Track:
    return Track(
        id=tid,
        title=f"Track {tid}",
        artists=["Someone"],
        album="An album",
        duration_ms=180_000,
        cover_url=None,
        source_url=source,
    )


def _collection(*tracks: Track) -> Collection:
    return Collection(
        kind="album", name="An album", owner="Someone", cover_url=None, tracks=list(tracks)
    )


def test_find_sets_source_url_for_every_track(monkeypatch):
    monkeypatch.setattr(
        main.downloader,
        "search_source",
        lambda track, **kw: f"https://www.youtube.com/watch?v={track.id}",
    )
    collection = _collection(_track("a"), _track("b"))

    main.find_sources(collection, budget=5)

    assert [t.source_url for t in collection.tracks] == [
        "https://www.youtube.com/watch?v=a",
        "https://www.youtube.com/watch?v=b",
    ]
    assert all(t.find_error is None for t in collection.tracks)


def test_find_records_the_reason_when_nothing_is_found(monkeypatch):
    def no_results(track, **kw):
        raise main.downloader.DownloadError("No results found")

    monkeypatch.setattr(main.downloader, "search_source", no_results)
    collection = _collection(_track("a"))

    main.find_sources(collection, budget=5)

    track = collection.tracks[0]
    assert track.source_url is None
    assert track.find_error is not None
    assert "No results" in track.find_error


def test_find_never_touches_tracks_that_already_have_a_source(monkeypatch):
    calls = []
    monkeypatch.setattr(main.downloader, "search_source", lambda *a, **k: calls.append(1))
    collection = _collection(_track("a", source="https://www.youtube.com/watch?v=native"))

    main.find_sources(collection, budget=5)

    assert calls == []
    assert collection.tracks[0].source_url == "https://www.youtube.com/watch?v=native"


def test_budget_expiry_leaves_the_track_pending_not_missing(monkeypatch):
    """Past the budget a track must stay neutral: still searchable at download
    time, and never reported as unfindable."""
    release = threading.Event()

    def slow(track, **kw):
        release.wait(10)
        return "https://www.youtube.com/watch?v/late"

    monkeypatch.setattr(main.downloader, "search_source", slow)
    collection = _collection(_track("a"))
    try:
        main.find_sources(collection, budget=0.05)

        track = collection.tracks[0]
        assert track.source_url is None  # pending → searched at download time
        assert track.find_error is None  # NOT reported as missing
    finally:
        release.set()


def test_resolve_endpoint_runs_the_find_phase_only_when_asked(monkeypatch):
    monkeypatch.setattr(main, "resolve_any", lambda url: _collection(_track("a")))
    monkeypatch.setattr(
        main.downloader, "search_source", lambda track, **kw: "https://www.youtube.com/watch?v=found"
    )
    client = TestClient(main.app)

    found = client.post("/api/resolve", json={"url": "https://example.com/x", "find": True})
    assert found.status_code == 200
    assert found.json()["tracks"][0]["source_url"] == "https://www.youtube.com/watch?v=found"

    def fail_search(*a, **k):
        raise AssertionError("searched without find=True")

    monkeypatch.setattr(main.downloader, "search_source", fail_search)
    plain = client.post("/api/resolve", json={"url": "https://example.com/x"})
    assert plain.status_code == 200
    assert plain.json()["tracks"][0]["source_url"] is None


def test_download_reapplies_pre_found_sources(monkeypatch):
    """The job must start with the finder's URLs instead of re-searching."""
    monkeypatch.setattr(main, "resolve_any", lambda url: _collection(_track("a")))
    monkeypatch.setattr(jobs._executor, "submit", lambda *a, **k: None)
    client = TestClient(main.app)
    response = None
    try:
        response = client.post(
            "/api/download",
            json={
                "url": "https://example.com/x",
                "track_ids": ["a"],
                "lyrics": False,
                "sources": {"a": "https://www.youtube.com/watch?v=pre"},
            },
        )
        assert response.status_code == 200, response.text
        job = jobs.get(response.json()["job_id"])
        assert job is not None
        assert job.tracks["a"].track.source_url == "https://www.youtube.com/watch?v=pre"
    finally:
        if response is not None and response.status_code == 200:
            jobs._jobs.pop(response.json()["job_id"], None)
