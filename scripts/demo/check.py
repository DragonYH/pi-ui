"""Decode and validate the generated README demo images without changing them."""

from pathlib import Path

from PIL import Image, ImageSequence

OUTPUT_DIR = Path(__file__).resolve().parents[2] / "docs/demo"


def check():
    overview_path = OUTPUT_DIR / "overview.webp"
    cover_path = OUTPUT_DIR / "cover.webp"
    for path, limit in ((overview_path, 2 * 1024 * 1024), (cover_path, 128 * 1024)):
        size = path.stat().st_size
        if size > limit:
            raise ValueError(f"{path.name} is {size:,} bytes; limit is {limit:,} bytes")

    with Image.open(overview_path) as overview, Image.open(cover_path) as cover:
        if overview.format != "WEBP" or overview.n_frames < 2:
            raise ValueError("overview.webp must be an animated WebP")
        if overview.info.get("loop") != 0:
            raise ValueError("overview.webp must loop indefinitely")
        if cover.format != "WEBP" or cover.n_frames != 1:
            raise ValueError("cover.webp must be a still WebP")
        if overview.size != cover.size:
            raise ValueError(f"Image dimensions differ: {overview.size} vs {cover.size}")
        if overview.convert("RGB").tobytes() != cover.convert("RGB").tobytes():
            raise ValueError("The first frame of overview.webp does not match cover.webp")

        total_duration = 0
        for frame in ImageSequence.Iterator(overview):
            frame.load()  # Pillow reads WebP frame durations when decoding pixels.
            duration = frame.info.get("duration", 0)
            if duration <= 0:
                raise ValueError(f"overview.webp frame {frame.tell() + 1} must have a positive duration")
            total_duration += duration
        if not 15_000 <= total_duration <= 30_000:
            raise ValueError(f"overview.webp is {total_duration / 1000:.2f}s long; expected 15–30s")

        width, height = overview.size
        print(f"Demo OK: {width}×{height}, {overview.n_frames} looping frames, {total_duration / 1000:.2f}s, matching cover")


if __name__ == "__main__":
    try:
        check()
    except (OSError, ValueError) as error:
        raise SystemExit(f"Demo check failed: {error}") from None
