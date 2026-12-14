#!/usr/bin/env python3
"""Fetch the CEF (Chromium Embedded Framework) minimal distribution for a macOS target.

`src-tauri/build.rs` and `scripts/cef-bundle.sh` expect `CEF_PATH` to be a flat directory that
contains `Chromium Embedded Framework.framework`, the cmake/include/libcef_dll sources and an
`archive.json` describing the distribution. `cef-dll-sys` would download and lay that out itself
during the build, but CI needs the distribution *before* the build (cached, sha1-verified), so this
script reproduces the same layout ahead of time.

Usage:
  python3 scripts/cef_fetch.py --target aarch64-apple-darwin
  python3 scripts/cef_fetch.py --target x86_64-apple-darwin --dest "$RUNNER_TEMP/cef"

Version and archive type stay pinned to the `cef-dll-sys` entry in `src-tauri/Cargo.lock`: the
crate version carries the CEF version in its build metadata (`158.1.1+158.0.7` → `158.0.7`) and
`cef-dll-sys` always links the `minimal` archive of that version.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import sys
import tarfile
import tempfile
import urllib.error
import urllib.request
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DEST = Path.home() / ".local" / "share" / "cef"
DEFAULT_BASE_URL = "https://cef-builds.spotifycdn.com"
DEFAULT_LOCK = ROOT / "src-tauri" / "Cargo.lock"
FRAMEWORK_NAME = "Chromium Embedded Framework.framework"

# 与 download-cef 的 check_archive_json 保持同一套语义：只看归档名里的 CEF 版本。
ARCHIVE_NAME_PATTERN = re.compile(r"^cef_binary_([^+]+)(:?\+.+)?$")
LOCK_PACKAGE_PATTERN = re.compile(
    r'\[\[package\]\]\s*\nname = "cef-dll-sys"\s*\nversion = "([^"]+)"'
)

PLATFORM_KEYS = {
    "aarch64-apple-darwin": "macosarm64",
    "x86_64-apple-darwin": "macosx64",
}

# download-cef 在 macOS 上会把这些条目从解包目录搬到目标目录（Resources 留在 framework 内）。
MOVED_ENTRIES = ("CMakeLists.txt", "cmake", "include", "libcef_dll", "CREDITS.html")


class FetchError(RuntimeError):
    pass


def cef_version_from_lock(lock_text: str) -> str:
    """`cef-dll-sys` 版本号里的 build metadata 就是 CEF 版本（见 download-cef::default_version）。"""
    match = LOCK_PACKAGE_PATTERN.search(lock_text)
    if not match:
        raise FetchError('package "cef-dll-sys" not found in Cargo.lock')
    crate_version = match.group(1)
    if "+" in crate_version:
        return crate_version.split("+", 1)[1]
    return crate_version


def parse_archive_version(archive_name: str) -> str | None:
    match = ARCHIVE_NAME_PATTERN.match(archive_name)
    return match.group(1) if match else None


def version_key(version: str) -> tuple[int, ...]:
    return tuple(int(part) for part in version.split("."))


def select_minimal_file(index: dict, target: str, cef_version: str) -> dict:
    """返回 `{name, sha1, type}`：目标平台、该 CEF 版本的 minimal 归档。"""
    platform_key = PLATFORM_KEYS.get(target)
    if platform_key is None:
        raise FetchError(f"unsupported target: {target}")
    platform = index.get(platform_key) or {}
    prefix = f"{cef_version}+"
    release = next(
        (entry for entry in platform.get("versions", []) if entry.get("cef_version", "").startswith(prefix)),
        None,
    )
    if release is None:
        raise FetchError(f"CEF {cef_version} is not published for {platform_key}")
    minimal = next((f for f in release.get("files", []) if f.get("type") == "minimal"), None)
    if minimal is None:
        raise FetchError(f"CEF {cef_version} for {platform_key} has no minimal archive")
    return minimal


def existing_distribution_is_usable(dest: Path, cef_version: str, target: str) -> bool:
    """目标目录已经装好可用分发时跳过下载（与 cef-dll-sys 的版本判断一致，外加架构校验）。"""
    archive_json = dest / "archive.json"
    if not (dest / FRAMEWORK_NAME).is_dir() or not archive_json.is_file():
        return False
    try:
        archive = json.loads(archive_json.read_text())
        archive_name = str(archive.get("name", ""))
        archive_version = parse_archive_version(archive_name)
        if archive_version is None:
            return False
        if f"_{PLATFORM_KEYS[target]}_" not in archive_name:
            return False
        return version_key(archive_version) <= version_key(cef_version)
    except (OSError, ValueError, json.JSONDecodeError):
        return False


def sha1_of(path: Path) -> str:
    digest = hashlib.sha1()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def download(url: str, destination: Path) -> None:
    request = urllib.request.Request(url, headers={"User-Agent": "grok-app-cef-fetch"})
    with urllib.request.urlopen(request) as response, destination.open("wb") as handle:
        shutil.copyfileobj(response, handle)


def _safe_archive_path(name: str, base: tuple[str, ...] = ()) -> tuple[str, ...]:
    path = PurePosixPath(name)
    if path.is_absolute():
        raise FetchError(f"archive member has an absolute path: {name}")
    parts = list(base)
    for part in path.parts:
        if part in ("", "."):
            continue
        if part == "..":
            if not parts:
                raise FetchError(f"archive member escapes extraction directory: {name}")
            parts.pop()
        else:
            parts.append(part)
    return tuple(parts)


def _validate_archive_members(members: list[tarfile.TarInfo]) -> None:
    for member in members:
        member_path = _safe_archive_path(member.name)
        if member.isdir() or member.isreg():
            continue
        if member.issym():
            _safe_archive_path(member.linkname, member_path[:-1])
        elif member.islnk():
            _safe_archive_path(member.linkname)
        else:
            raise FetchError(f"unsupported archive member type: {member.name}")


def extract_minimal(archive: Path, dest: Path) -> None:
    """解包 minimal 归档并落成扁平布局：framework 在根，其余源码目录同级。"""
    dest.parent.mkdir(parents=True, exist_ok=True)
    workdir = Path(tempfile.mkdtemp(prefix="cef-extract.", dir=dest.parent))
    try:
        with tarfile.open(archive, "r:bz2") as tar:
            members = tar.getmembers()
            _validate_archive_members(members)
            # tar 过滤器保留权限与符号链接；前置校验也保护不支持过滤器的旧版 Python。
            try:
                tar.extractall(workdir, members=members, filter="tar")
            except TypeError:
                tar.extractall(workdir, members=members)
        extracted = workdir / archive.name[: -len(".tar.bz2")]
        release = extracted / "Release"
        if not release.is_dir():
            raise FetchError(f"archive has no Release/ directory: {archive.name}")
        staging = dest.parent / f"{dest.name}.incoming"
        shutil.rmtree(staging, ignore_errors=True)
        shutil.move(str(release), str(staging))
        for entry in MOVED_ENTRIES:
            source = extracted / entry
            if source.exists():
                shutil.move(str(source), str(staging / entry))
        (staging / "archive.json").write_text(json.dumps({"type": "minimal", "name": archive.name, "sha1": sha1_of(archive)}, indent=2) + "\n")
        shutil.rmtree(dest, ignore_errors=True)
        staging.rename(dest)
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


def fetch(target: str, dest: Path, lock: Path, base_url: str, force: bool) -> dict:
    cef_version = cef_version_from_lock(lock.read_text())
    if not force and existing_distribution_is_usable(dest, cef_version, target):
        print(f"CEF {cef_version} already present at {dest}")
        return {"cef_version": cef_version, "dest": str(dest), "downloaded": False}

    index_url = f"{base_url.rstrip('/')}/index.json"
    with urllib.request.urlopen(urllib.request.Request(index_url, headers={"User-Agent": "grok-app-cef-fetch"})) as response:
        index = json.loads(response.read(32 * 1024 * 1024))
    minimal = select_minimal_file(index, target, cef_version)
    archive_name = minimal["name"]
    archive_version = parse_archive_version(archive_name)
    if archive_version is None or version_key(archive_version) > version_key(cef_version):
        raise FetchError(f"archive {archive_name} is newer than pinned CEF {cef_version}")

    download_dir = Path(tempfile.mkdtemp(prefix="cef-download.", dir=dest.parent if dest.parent.exists() else None))
    try:
        archive = download_dir / archive_name
        print(f"Downloading {base_url.rstrip('/')}/{archive_name}")
        download(f"{base_url.rstrip('/')}/{archive_name}", archive)
        actual = sha1_of(archive)
        if actual != minimal["sha1"]:
            raise FetchError(f"sha1 mismatch for {archive_name}: expected {minimal['sha1']}, got {actual}")
        extract_minimal(archive, dest)
    finally:
        shutil.rmtree(download_dir, ignore_errors=True)

    if not (dest / FRAMEWORK_NAME).is_dir():
        raise FetchError(f"{FRAMEWORK_NAME} missing under {dest} after extraction")
    print(f"CEF {cef_version} ready at {dest}")
    return {"cef_version": cef_version, "dest": str(dest), "downloaded": True, "archive": archive_name}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--target", required=True, choices=sorted(PLATFORM_KEYS))
    parser.add_argument("--dest", type=Path, default=Path(os.environ.get("CEF_PATH", DEFAULT_DEST)))
    parser.add_argument("--lock", type=Path, default=DEFAULT_LOCK)
    parser.add_argument("--base-url", default=os.environ.get("CEF_DOWNLOAD_URL", DEFAULT_BASE_URL))
    parser.add_argument("--force", action="store_true", help="re-download even when the destination is usable")
    args = parser.parse_args(argv)

    try:
        fetch(args.target, args.dest.expanduser(), args.lock, args.base_url, args.force)
    except (FetchError, OSError, urllib.error.URLError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
