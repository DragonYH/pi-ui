"""Locate or cache the two pinned Maple Mono NF CN v7.9 faces."""

from hashlib import file_digest
from os import environ
from pathlib import Path
from shutil import copyfileobj
from tempfile import TemporaryDirectory
from urllib.request import urlopen
from zipfile import ZipFile

FONT_HASHES = {
    "MapleMono-NF-CN-Regular.ttf": "bb8e8e8c263896f42555107202f1847f7a42c340a3e532df9c4d585c9794411c",
    "MapleMono-NF-CN-Bold.ttf": "9e0c22a032c255b2da2c073d6cca6f8cf6fd6f214ae5407eb9f1aa523713729b",
}
ZIP_NAME = "MapleMono-NF-CN.zip"
ZIP_URL = f"https://github.com/subframe7536/maple-font/releases/download/v7.9/{ZIP_NAME}"
ZIP_HASH = "af913b6322905348b3f50e4397fedc35b3a880db5effcce7969003051dcd3e94"


def verify(path, expected):
    with path.open("rb") as source:
        if file_digest(source, "sha256").hexdigest() != expected:
            raise ValueError(f"Incorrect Maple Mono NF CN v7.9 checksum for {path}")


def verified_fonts(directory):
    paths = tuple(directory / name for name in FONT_HASHES)
    for path in paths:
        if not path.is_file():
            raise FileNotFoundError(f"Missing font file: {path}")
        verify(path, FONT_HASHES[path.name])
    return paths


def maple_font_paths(cache):
    explicit = environ.get("MAPLE_FONT_DIR")
    if explicit is not None:
        requirement = "MAPLE_FONT_DIR must point to a directory containing both Maple Mono NF CN v7.9 faces"
        if not explicit:
            raise ValueError(requirement)
        try:
            return verified_fonts(Path(explicit).expanduser())
        except (OSError, RuntimeError, ValueError) as error:
            raise ValueError(f"{requirement}: {error}") from error

    for directory in (Path.home() / ".local/share/fonts", cache):
        try:
            return verified_fonts(directory)
        except (OSError, ValueError):
            continue

    cache.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=cache) as temporary:
        temporary = Path(temporary)
        download = temporary / ZIP_NAME
        try:
            with urlopen(ZIP_URL, timeout=60) as source, download.open("wb") as target:
                copyfileobj(source, target)
        except OSError as error:
            raise RuntimeError(f"Could not download {ZIP_URL}; set MAPLE_FONT_DIR to the v7.9 faces") from error
        verify(download, ZIP_HASH)
        with ZipFile(download) as archive:
            members = {Path(name).name: name for name in archive.namelist()}
            for name in FONT_HASHES:
                with archive.open(members[name]) as source, (temporary / name).open("wb") as target:
                    copyfileobj(source, target)
        return tuple(path.replace(cache / path.name) for path in verified_fonts(temporary))
