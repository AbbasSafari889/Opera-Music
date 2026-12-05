"""Regression tests for Opera Music v1.8.9 engine fixes."""

import json
from starlette.testclient import TestClient

from app import analytics, downloader, jobs, lyrics, main, net, ytdlp
from app.models import Track


def test_error_kind_treats_reload_as_bot_check():
    assert net.error_kind("ERROR: [youtube] xyz: The page needs to be reloaded") == "bot_check"


def test_keep_original_supports_native_mp3(tmp_path):
    stem = tmp_path / "track"
    mp3 = tmp_path / "track.mp3"
    mp3.write_bytes(b"ID3\x04\x00\x00\x00\x00\x00\x00")
    assert downloader._keep_original(stem) == mp3
    assert downloader._downloaded_audio(stem, include_mp3=False) is None


def test_ytdlp_excludes_tv_downgraded_with_cookiefile(monkeypatch, tmp_path):
    cookie_file = tmp_path / "cookies.txt"
    cookie_file.write_text("# Netscape HTTP Cookie File\n")
    monkeypatch.setattr(ytdlp, "COOKIEFILE_LIVE", str(cookie_file))
    monkeypatch.setattr(ytdlp, "_cookies_from_browser", "")
    monkeypatch.delenv("YTDLP_PLAYER_CLIENTS", raising=False)
    monkeypatch.delenv("YTDLP_COOKIES_FROM_BROWSER", raising=False)

    opts = ytdlp.base_opts()
    assert opts["cookiefile"] == str(cookie_file)
    assert opts["extractor_args"]["youtube"]["player_client"] == ["default,-tv_downgraded"]


def test_jobs_start_deduplicates_duplicate_track_ids(monkeypatch):
    monkeypatch.setattr(jobs._executor, "submit", lambda *a, **k: None)
    t1 = Track(id="dup1", title="First", artists=["A"], album="", duration_ms=1000, cover_url=None)
    t2 = Track(id="dup1", title="Second", artists=["A"], album="", duration_ms=1000, cover_url=None)
    job = jobs.start("Test", [t1, t2])
    try:
        assert len(job.tracks) == 1
        assert job.tracks["dup1"].track.title == "First"
    finally:
        jobs._jobs.pop(job.id, None)


def test_genius_scraper_preserves_breaks_and_unescapes(monkeypatch):
    state = {
        "songPage": {
            "lyricsData": {
                "body": {"html": "<p>Line &amp; 1<br>Line &#x27;2&#x27;</p>"}
            }
        }
    }
    html = f"<html><script>window.__PRELOADED_STATE__ = JSON.parse('{json.dumps(json.dumps(state))[1:-1]}');</script></html>"

    class FakeResp:
        def __enter__(self):
            return self
        def __exit__(self, *args):
            return False
        def read(self):
            return html.encode("utf-8")

    monkeypatch.setattr(lyrics, "urlopen", lambda *a, **k: FakeResp())
    out = lyrics._genius_lyrics_from_page("/songs/test")
    assert out == "Line & 1\nLine '2'"


def test_analytics_recent_clamps_negative_limit(monkeypatch, tmp_path):
    monkeypatch.setattr(analytics, "DB_PATH", tmp_path / "analytics.db")
    monkeypatch.setattr(analytics, "_queue", None)
    analytics.start()
    try:
        assert analytics.recent(-5) == []
    finally:
        analytics._queue = None


def test_download_endpoint_ignores_unsafe_sources(monkeypatch):
    captured = {}

    def fake_resolve(url):
        from app.models import Collection
        return Collection(
            kind="track",
            name="T",
            owner="A",
            cover_url=None,
            tracks=[Track(id="t1", title="T", artists=["A"], album="", duration_ms=1000, cover_url=None)],
        )

    def fake_start(name, tracks, quality, embed_lyrics, owner, visitor):
        captured["source_url"] = tracks[0].source_url
        return jobs.Job(id="fakejob1234", name=name)

    monkeypatch.setattr(main, "resolve_any", fake_resolve)
    monkeypatch.setattr(jobs, "start", fake_start)

    client = TestClient(main.app)
    res = client.post(
        "/api/download",
        json={
            "url": "https://open.spotify.com/track/t1",
            "track_ids": ["t1"],
            "sources": {"t1": "file:///C:/Windows/win.ini"},
        },
    )
    assert res.status_code == 200
    assert captured["source_url"] is None
