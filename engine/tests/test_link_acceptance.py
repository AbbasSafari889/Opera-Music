"""Link acceptance across the five platforms, and the artist-attribution rule.

Two invariants live here:

1. A link from Spotify / Deezer / Apple Music / YouTube / SoundCloud is
   resolved AND downloaded — it never bounces off the generic "unsupported
   link" error, whatever URL shape the platform handed out.

2. The artist written into the downloaded file (Track.artists → ID3 TPE1)
   comes from the *source link*: a YouTube link credits the video's channel,
   every other platform keeps its own catalog artist verbatim — even though
   the audio itself was found by searching YouTube for it.
"""

import time
from pathlib import Path

import pytest
from starlette.testclient import TestClient

from app import deezer, downloader, embed, itunes, jobs, main, soundcloud, ytdlp
from app.models import Collection, ProviderError, Track

# The five platforms, each as the link a person would actually paste.
FIVE_LINKS = {
    "spotify": "https://open.spotify.com/track/4uLU6MxD5B5XQ1SgvVaqmO",
    "deezer": "https://www.deezer.com/en/track/3135556",
    "apple_music": "https://music.apple.com/us/album/shape-of-you/1440833098?i=1440833101",
    "youtube": "https://www.youtube.com/watch?v=JGwWNGJdvx8",
    "soundcloud": "https://soundcloud.com/somebody/some-track",
}


# --------------------------------------------------------------------------
# helpers


DEEZER_TRACK_JSON = {
    "id": 3135556,
    "title": "A Song",
    "artist": {"name": "Catalog Artist"},
    "album": {"title": "An Album"},
    "duration": 200,
}


def fake_collection(name: str, artist: str, source_url: str | None = None) -> Collection:
    return Collection(
        kind="track",
        name=name,
        owner=artist,
        cover_url=None,
        tracks=[
            Track(
                id="t1",
                title=name,
                artists=[artist],
                album="",
                duration_ms=180_000,
                # cover_url stays None on purpose: embed_tags fetches it over
                # the network otherwise, and these tests must stay offline.
                cover_url=None,
                source_url=source_url,
                preview_url=None,
            )
        ],
    )


def patch_providers(monkeypatch) -> None:
    """Stand-in resolvers so resolve_any's *routing* is what is under test."""
    monkeypatch.setattr(deezer, "resolve", lambda url: fake_collection("Deezer", "Catalog Artist"))
    monkeypatch.setattr(itunes, "resolve", lambda url: fake_collection("Apple", "Catalog Artist"))
    monkeypatch.setattr(embed, "resolve", lambda kind, sid: fake_collection("Spotify", "Catalog Artist"))
    monkeypatch.setattr(
        soundcloud, "resolve", lambda url: fake_collection("SC", "SoundCloud User", source_url=url)
    )
    monkeypatch.setattr(
        ytdlp, "resolve", lambda url: fake_collection("YT", "Channel Name", source_url=url)
    )


def fake_download_audio(url, dest, on_progress=None, quality="192", should_cancel=None):
    """Write a minimal MP3 instead of fetching one — the tagging path is real."""
    mp3 = Path(str(dest) + ".mp3")
    frame = bytearray(417)
    frame[0], frame[1], frame[2], frame[3] = 0xFF, 0xFB, 0x90, 0x00  # MPEG-1 Layer III
    mp3.write_bytes(bytes(frame) * 4)
    if on_progress:
        on_progress(1.0)
    return mp3


def patch_downloader(monkeypatch) -> None:
    """Take the network out of download_track: fake search + fake bytes."""
    monkeypatch.setattr(downloader.shutil, "which", lambda name: "/fake/ffmpeg")
    monkeypatch.setattr(
        downloader,
        "search_source",
        lambda track, exclude=frozenset(), prefix="ytsearch8": "https://www.youtube.com/watch?v=fake",
    )
    monkeypatch.setattr(downloader, "download_audio", fake_download_audio)


def run_download(track: Track, tmp_path: Path) -> Path:
    """Full pipeline for one track with the network faked out."""
    return downloader.download_track(track, tmp_path / "out", lambda stage, frac: None, embed_lyrics=False)


@pytest.fixture(autouse=True)
def isolate_downloads_dir(tmp_path):
    """Job folders land in a throwaway dir; the module global is restored."""
    previous = jobs.DOWNLOADS_DIR
    jobs.set_downloads_dir(tmp_path / "engine-downloads")
    yield
    jobs.DOWNLOADS_DIR = previous


# --------------------------------------------------------------------------
# 1. link acceptance


@pytest.mark.parametrize("platform", list(FIVE_LINKS))
def test_resolve_accepts_every_platform_link(monkeypatch, platform):
    patch_providers(monkeypatch)
    collection = main.resolve_any(FIVE_LINKS[platform])
    assert collection.tracks, f"{platform} link produced no tracks"


def test_url_shapes_from_every_platform_are_accepted(monkeypatch):
    """The shapes people actually paste — shorts, live, legacy hosts, URIs."""
    patch_providers(monkeypatch)
    accepted = [
        "https://youtu.be/abc12345678",
        "https://www.youtube.com/shorts/abc12345678",
        "https://m.youtube.com/watch?v=abc12345678&feature=share",
        "https://www.youtube.com/live/abc12345678",
        "https://www.youtube.com/embed/abc12345678",
        "https://www.youtube-nocookie.com/embed/abc12345678",
        "https://music.youtube.com/watch?v=abc12345678&feature=shared",
        "https://itunes.apple.com/us/album/any-title/1440833098?i=1440833101",
        "https://open.spotify.com/intl-de/track/4uLU6MxD5B5XQ1SgvVaqmO",
        "https://open.spotify.com/user/somebody/playlist/37i9dQZF1DXcBWIGoYBM5M",
        "spotify:track:4uLU6MxD5B5XQ1SgvVaqmO",
        "https://deezer.com/en-us/track/3135556",
        "https://m.deezer.com/track/3135556",
        "https://soundcloud.com/somebody/some-track?in=other/sets/x",
    ]
    for url in accepted:
        collection = main.resolve_any(url)  # must not raise ProviderError
        assert collection.tracks, url


def test_a_link_from_another_site_is_still_unsupported():
    with pytest.raises(ProviderError, match="Unsupported link"):
        main.resolve_any("https://example.com/video/1")


def test_platform_link_of_the_wrong_kind_does_not_say_unsupported(monkeypatch):
    """A recognised platform page names what to paste instead of refusing
    the platform itself."""
    with pytest.raises(ProviderError) as excinfo:
        main.resolve_any("https://open.spotify.com/artist/6DarGDQrVNS6sff3YDqSnW")
    assert "Unsupported link" not in str(excinfo.value)


# --------------------------------------------------------------------------
# 2. artist attribution — YouTube


def _yt_info(**overrides) -> dict:
    info = {
        "id": "vid123",
        "title": "Some Artist - Great Song (Official Video)",
        "uploader": "ActualChannel",
        "channel": "ActualChannel",
        "duration": 200.0,
        "webpage_url": "https://www.youtube.com/watch?v=vid123",
        "thumbnail": "https://i.ytimg.com/vi/vid123/x.jpg",
    }
    info.update(overrides)
    return info


def test_youtube_link_credits_the_channel_not_the_title_split(monkeypatch):
    """The core rule: "Artist - Song" in the title must not invent the artist."""
    monkeypatch.setattr(ytdlp, "_extract", lambda url, flat=True: _yt_info())
    collection = ytdlp.resolve("https://www.youtube.com/watch?v=vid123")
    track = collection.tracks[0]
    assert track.artists == ["ActualChannel"]
    assert collection.owner == "ActualChannel"
    assert track.title.startswith("Some Artist - Great Song")  # title untouched


@pytest.mark.parametrize(
    "uploader,expected",
    [
        ("Some Artist - Topic", "Some Artist"),  # YouTube Music auto-channel
        ("LabelVEVO", "Label"),  # trailing VEVO
        ("Plain Channel", "Plain Channel"),
    ],
)
def test_youtube_channel_noise_suffixes_are_stripped(monkeypatch, uploader, expected):
    monkeypatch.setattr(ytdlp, "_extract", lambda url, flat=True: _yt_info(uploader=uploader, channel=uploader))
    collection = ytdlp.resolve("https://www.youtube.com/watch?v=vid123")
    assert collection.tracks[0].artists == [expected]


def test_youtube_entry_without_a_channel_never_splits_the_title(monkeypatch):
    """No channel → "Unknown", not a guess parsed out of the filename."""
    info = _yt_info(uploader="", channel="")
    del info["webpage_url"]
    monkeypatch.setattr(ytdlp, "_extract", lambda url, flat=True: info)
    collection = ytdlp.resolve("https://www.youtube.com/watch?v=vid123")
    assert collection.tracks[0].artists == ["Unknown"]


# --------------------------------------------------------------------------
# 2. artist attribution — catalog providers keep their exact artist


def test_deezer_link_keeps_the_catalog_artist(monkeypatch):
    monkeypatch.setattr(deezer, "_get", lambda path, **params: DEEZER_TRACK_JSON)
    collection = deezer.resolve("https://www.deezer.com/track/3135556")
    assert collection.tracks[0].artists == ["Catalog Artist"]


def test_catalog_artist_reaches_the_downloaded_file_id3(monkeypatch, tmp_path):
    """The bug this guards: audio found via a YouTube search must still be
    credited to the catalog artist, never to the channel it was fetched from.
    """
    monkeypatch.setattr(deezer, "_get", lambda path, **params: DEEZER_TRACK_JSON)
    track = deezer.resolve("https://www.deezer.com/track/3135556").tracks[0]
    patch_downloader(monkeypatch)

    out = run_download(track, tmp_path)

    from mutagen.id3 import ID3

    assert ID3(out)["TPE1"].text == ["Catalog Artist"]


def test_youtube_link_reaches_the_downloaded_file_id3(monkeypatch, tmp_path):
    """Same pipeline, YouTube origin: TPE1 is the channel."""
    track = Track(
        id="vid123",
        title="Some Artist - Great Song",
        artists=["ActualChannel"],  # what ytdlp.resolve produced above
        album="",
        duration_ms=200_000,
        cover_url=None,
        source_url="https://www.youtube.com/watch?v=vid123",
        preview_url=None,
    )
    patch_downloader(monkeypatch)

    out = run_download(track, tmp_path)

    from mutagen.id3 import ID3

    assert ID3(out)["TPE1"].text == ["ActualChannel"]


# --------------------------------------------------------------------------
# 3. end-to-end through the API: resolve AND download, all five


@pytest.mark.parametrize("platform", list(FIVE_LINKS))
def test_api_resolve_and_download_every_platform(monkeypatch, platform):
    patch_providers(monkeypatch)
    patch_downloader(monkeypatch)
    client = TestClient(main.app)
    url = FIVE_LINKS[platform]

    resolved = client.post("/api/resolve", json={"url": url})
    assert resolved.status_code == 200, resolved.text
    assert resolved.json()["tracks"]

    started = client.post("/api/download", json={"url": url, "lyrics": False})
    assert started.status_code == 200, started.text
    job_id = started.json()["job_id"]

    deadline = time.monotonic() + 15
    job = jobs.get(job_id)
    while job is not None and not job.finished and time.monotonic() < deadline:
        time.sleep(0.05)
        job = jobs.get(job_id)

    assert job is not None and job.finished, job.as_dict() if job else "job vanished"
    done = sum(1 for t in job.tracks.values() if t.status == "done")
    assert done == 1, f"track failed: {[t.error for t in job.tracks.values()]}"
    state = next(iter(job.tracks.values()))
    assert state.file_path is not None and Path(state.file_path).exists()
