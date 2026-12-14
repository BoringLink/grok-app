"""cef_fetch 只下载锁定的 minimal 归档，并落成 cef-dll-sys 期望的扁平布局。"""

from __future__ import annotations

import io
import json
import shutil
import tarfile
import tempfile
import unittest
from pathlib import Path

import cef_fetch

LOCK_WITH_BUILD_METADATA = """
[[package]]
name = "cef"
version = "158.1.0+158.0.7"

[[package]]
name = "cef-dll-sys"
version = "158.1.0+158.0.7"
source = "registry+https://github.com/rust-lang/crates.io-index"
"""

INDEX = {
    "macosarm64": {
        "versions": [
            {
                "cef_version": "157.0.1+g1+chromium-157.0.1.1",
                "files": [{"type": "minimal", "name": "cef_binary_157.0.1+old_macosarm64_minimal.tar.bz2", "sha1": "0" * 40}],
            },
            {
                "cef_version": "158.0.7+g8900448+chromium-158.0.8127.108",
                "files": [
                    {"type": "client", "name": "cef_binary_158.0.7+full_macosarm64_client.tar.bz2", "sha1": "1" * 40},
                    {"type": "minimal", "name": "cef_binary_158.0.7+full_macosarm64_minimal.tar.bz2", "sha1": "2" * 40},
                ],
            },
        ]
    },
    "macosx64": {"versions": []},
}


def _fake_archive(directory: Path, name: str) -> Path:
    """构造一个 minimal 归档：Release/ 里放 framework，外层放 cmake 源码目录。"""
    archive_path = directory / name
    root = name[: -len(".tar.bz2")]
    with tarfile.open(archive_path, "w:bz2") as tar:
        for relative in (
            "Release/Chromium Embedded Framework.framework/Chromium Embedded Framework",
            "Release/Chromium Embedded Framework.framework/Resources/icudtl.dat",
            "CMakeLists.txt",
            "cmake/cef_macros.cmake",
            "include/cef_app.h",
            "libcef_dll/CMakeLists.txt",
            "CREDITS.html",
            "Debug/Chromium Embedded Framework.framework/Chromium Embedded Framework",
        ):
            payload = relative.encode()
            info = tarfile.TarInfo(f"{root}/{relative}")
            info.size = len(payload)
            info.mode = 0o755
            tar.addfile(info, io.BytesIO(payload))
    return archive_path


def _archive_with_members(
    directory: Path, name: str, members: list[tuple[str, str, str | bytes]]
) -> Path:
    archive_path = directory / name
    with tarfile.open(archive_path, "w:bz2") as tar:
        for member_name, kind, value in members:
            info = tarfile.TarInfo(member_name)
            if kind == "symlink":
                info.type = tarfile.SYMTYPE
                info.linkname = str(value)
                tar.addfile(info)
            else:
                payload = value.encode() if isinstance(value, str) else value
                info.size = len(payload)
                tar.addfile(info, io.BytesIO(payload))
    return archive_path


class CefVersionFromLockTest(unittest.TestCase):
    def test_build_metadata_is_the_cef_version(self) -> None:
        self.assertEqual(cef_fetch.cef_version_from_lock(LOCK_WITH_BUILD_METADATA), "158.0.7")

    def test_missing_package_fails(self) -> None:
        with self.assertRaises(cef_fetch.FetchError):
            cef_fetch.cef_version_from_lock('[[package]]\nname = "tauri"\nversion = "2.0.0"\n')

    def test_version_without_build_metadata_is_used_as_is(self) -> None:
        lock = '[[package]]\nname = "cef-dll-sys"\nversion = "158.0.7"\n'
        self.assertEqual(cef_fetch.cef_version_from_lock(lock), "158.0.7")


class SelectMinimalFileTest(unittest.TestCase):
    def test_picks_minimal_file_of_pinned_version(self) -> None:
        minimal = cef_fetch.select_minimal_file(INDEX, "aarch64-apple-darwin", "158.0.7")
        self.assertEqual(minimal["name"], "cef_binary_158.0.7+full_macosarm64_minimal.tar.bz2")

    def test_unknown_version_fails(self) -> None:
        with self.assertRaises(cef_fetch.FetchError):
            cef_fetch.select_minimal_file(INDEX, "aarch64-apple-darwin", "159.0.0")

    def test_unsupported_target_fails(self) -> None:
        with self.assertRaises(cef_fetch.FetchError):
            cef_fetch.select_minimal_file(INDEX, "x86_64-pc-windows-msvc", "158.0.7")

    def test_platform_without_pinned_version_fails(self) -> None:
        with self.assertRaises(cef_fetch.FetchError):
            cef_fetch.select_minimal_file(INDEX, "x86_64-apple-darwin", "158.0.7")


class ExistingDistributionTest(unittest.TestCase):
    def _dest(self, root: Path, name: str) -> Path:
        dest = root / "cef"
        (dest / cef_fetch.FRAMEWORK_NAME).mkdir(parents=True)
        (dest / "archive.json").write_text(json.dumps({"type": "minimal", "name": name, "sha1": "2" * 40}))
        return dest

    def test_usable_when_version_and_arch_match(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            dest = self._dest(Path(tmp), "cef_binary_158.0.7+full_macosarm64_minimal.tar.bz2")
            self.assertTrue(cef_fetch.existing_distribution_is_usable(dest, "158.0.7", "aarch64-apple-darwin"))

    def test_rejects_other_arch(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            dest = self._dest(Path(tmp), "cef_binary_158.0.7+full_macosarm64_minimal.tar.bz2")
            self.assertFalse(cef_fetch.existing_distribution_is_usable(dest, "158.0.7", "x86_64-apple-darwin"))

    def test_rejects_newer_archive(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            dest = self._dest(Path(tmp), "cef_binary_159.0.0+full_macosarm64_minimal.tar.bz2")
            self.assertFalse(cef_fetch.existing_distribution_is_usable(dest, "158.0.7", "aarch64-apple-darwin"))

    def test_rejects_missing_framework(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            dest = self._dest(Path(tmp), "cef_binary_158.0.7+full_macosarm64_minimal.tar.bz2")
            (dest / cef_fetch.FRAMEWORK_NAME).rmdir()
            self.assertFalse(cef_fetch.existing_distribution_is_usable(dest, "158.0.7", "aarch64-apple-darwin"))


class ExtractMinimalTest(unittest.TestCase):
    def test_flat_layout_with_archive_json(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            download_dir = root / "download"
            download_dir.mkdir()
            name = "cef_binary_158.0.7+full_macosarm64_minimal.tar.bz2"
            archive = _fake_archive(download_dir, name)
            dest = root / "cef"
            cef_fetch.extract_minimal(archive, dest)

            self.assertTrue((dest / "Chromium Embedded Framework.framework" / "Chromium Embedded Framework").is_file())
            self.assertTrue((dest / "include" / "cef_app.h").is_file())
            self.assertTrue((dest / "libcef_dll" / "CMakeLists.txt").is_file())
            self.assertFalse((dest / "Debug").exists())
            archive_json = json.loads((dest / "archive.json").read_text())
            self.assertEqual(archive_json["name"], name)
            self.assertEqual(archive_json["type"], "minimal")
            self.assertEqual(archive_json["sha1"], cef_fetch.sha1_of(archive))
            self.assertEqual(list(dest.parent.glob("cef.incoming")), [])

    def test_archive_without_release_dir_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            archive = root / "cef_binary_158.0.7+full_macosarm64_minimal.tar.bz2"
            with tarfile.open(archive, "w:bz2") as tar:
                info = tarfile.TarInfo("cef_binary_158.0.7+full_macosarm64_minimal/CMakeLists.txt")
                info.size = 0
                tar.addfile(info)
            with self.assertRaises(cef_fetch.FetchError):
                cef_fetch.extract_minimal(archive, root / "cef")

    def test_absolute_member_is_rejected_without_writing_outside(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            outside = root.parent / f"{root.name}-absolute-payload"
            archive = _archive_with_members(
                root,
                "absolute.tar.bz2",
                [(str(outside), "file", "payload")],
            )
            with self.assertRaises(cef_fetch.FetchError):
                cef_fetch.extract_minimal(archive, root / "cef")
            self.assertFalse(outside.exists())

    def test_parent_traversal_member_is_rejected_without_writing_outside(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            outside = root.parent / f"{root.name}-traversal-payload"
            archive = _archive_with_members(
                root,
                "traversal.tar.bz2",
                [(f"../../{outside.name}", "file", "payload")],
            )
            with self.assertRaises(cef_fetch.FetchError):
                cef_fetch.extract_minimal(archive, root / "cef")
            self.assertFalse(outside.exists())

    def test_external_symlink_is_rejected_without_writing_outside(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            target_dir = root.parent / f"{root.name}-symlink-target"
            target_dir.mkdir()
            self.addCleanup(shutil.rmtree, target_dir, ignore_errors=True)
            archive = _archive_with_members(
                root,
                "symlink.tar.bz2",
                [
                    ("cef/escape", "symlink", str(target_dir)),
                    ("cef/escape/payload", "file", "payload"),
                ],
            )
            with self.assertRaises(cef_fetch.FetchError):
                cef_fetch.extract_minimal(archive, root / "cef")
            self.assertFalse((target_dir / "payload").exists())

    def test_relative_external_symlink_is_rejected_without_writing_outside(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            target_dir = root.parent / f"{root.name}-relative-symlink-target"
            target_dir.mkdir()
            self.addCleanup(shutil.rmtree, target_dir, ignore_errors=True)
            archive = _archive_with_members(
                root,
                "relative-symlink.tar.bz2",
                [
                    ("cef/escape", "symlink", f"../../../{target_dir.name}"),
                    ("cef/escape/payload", "file", "payload"),
                ],
            )
            with self.assertRaises(cef_fetch.FetchError):
                cef_fetch.extract_minimal(archive, root / "cef")
            self.assertFalse((target_dir / "payload").exists())


if __name__ == "__main__":
    unittest.main()
