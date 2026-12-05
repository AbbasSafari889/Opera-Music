"""What "original" quality promises and delivers.

An original download keeps the upload's own audio without re-encoding, but it
must arrive as a pure audio file: a video's combined mp4 has the song's audio
inside it, and shipping a music video where a song was promised is the kind of
"m4a with bad quality" this pipeline is meant to avoid. _keep_original is the
guarantee — a copy-codec remux that drops the picture, never re-encodes.
"""

import shutil
import subprocess

import pytest

from app import downloader

FFMPEG = shutil.which("ffmpeg")
FFPROBE = shutil.which("ffprobe")


def test_safe_filename_is_capped_for_windows():
    """A 300-char title plus a 300-char artist used to exceed the OS limit and
    fail the download with an opaque filesystem error."""
    out = downloader.safe_filename("A" * 300 + " - " + "T" * 300)
    assert 0 < len(out) <= 120


def test_cover_mime_is_sniffed_from_bytes():
    assert downloader._sniff_cover(b"\x89PNG\r\n\x1a\nrest") == "image/png"
    assert downloader._sniff_cover(b"GIF89a....") == "image/gif"
    assert downloader._sniff_cover(b"RIFF\x00\x00\x00\x00WEBPVP8 ") == "image/webp"
    assert downloader._sniff_cover(b"\xff\xd8\xff\xe0jpeg") == "image/jpeg"


def test_clean_partials_preserves_a_track_with_a_dotted_title(tmp_path):
    dest = tmp_path / "Artist - Song"
    partial = tmp_path / "Artist - Song.f140.m4a.part-Frag1"
    other_track = tmp_path / "Artist - Song.Live.m4a"
    partial.touch()
    other_track.touch()

    downloader._clean_partials(dest)

    assert not partial.exists()
    assert other_track.exists()


def _ffmpeg(args: list[str], out: str) -> None:
    subprocess.run(
        [FFMPEG, "-y", *args, out], check=True, capture_output=True, timeout=120
    )


def _streams(path, kind: str) -> list[str]:
    result = subprocess.run(
        [
            FFPROBE,
            "-v",
            "error",
            "-select_streams",
            kind,
            "-show_entries",
            "stream=codec_name",
            "-of",
            "csv=p=0",
            str(path),
        ],
        check=True,
        capture_output=True,
        text=True,
        timeout=120,
    )
    return [line for line in result.stdout.splitlines() if line]


@pytest.mark.skipif(not FFMPEG or not FFPROBE, reason="ffmpeg/ffprobe required")
def test_combined_mp4_is_remuxed_to_pure_m4a(tmp_path):
    dest = tmp_path / "song"
    _ffmpeg(
        [
            "-f",
            "lavfi",
            "-i",
            "color=c=black:s=32x32:d=1",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=1",
            "-c:v",
            "libx264",
            "-c:a",
            "aac",
            "-shortest",
        ],
        str(dest) + ".mp4",
    )

    out = downloader._keep_original(dest)

    assert out == tmp_path / "song.m4a"
    assert not dest.with_name("song.mp4").exists()  # the video file is gone
    assert _streams(out, "v") == []  # no picture track
    assert len(_streams(out, "a")) == 1


@pytest.mark.skipif(not FFMPEG or not FFPROBE, reason="ffmpeg/ffprobe required")
def test_a_real_m4a_passes_through_untouched(tmp_path):
    dest = tmp_path / "song"
    _ffmpeg(["-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "aac"], str(dest) + ".m4a")

    out = downloader._keep_original(dest)

    assert out.name == "song.m4a"
    assert dest.with_name("song.m4a").exists()
    assert len(_streams(out, "a")) == 1
