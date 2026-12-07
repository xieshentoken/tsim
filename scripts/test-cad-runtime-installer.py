"""Exercise pinned wheel verification and extraction without downloads or installation."""
import hashlib
import importlib.util
from pathlib import Path
import tempfile
import unittest
import zipfile

spec = importlib.util.spec_from_file_location("cad_runtime_setup", Path(__file__).parent / "setup/cad-runtime.py")
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)


class InstallerTests(unittest.TestCase):
    def test_verified_offline_cache_and_corruption(self):
        with tempfile.TemporaryDirectory() as folder:
            cache = Path(folder)
            data = b"pinned wheel"
            wheel = {"filename": "fixture.whl", "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
            with self.assertRaisesRegex(ValueError, "Offline"):
                installer.fetch(wheel, cache, True)
            target = cache / wheel["filename"]
            target.write_bytes(data)
            self.assertEqual(installer.fetch(wheel, cache, True), target)
            target.write_bytes(b"changed bytes")
            with self.assertRaisesRegex(ValueError, "checksum"):
                installer.fetch(wheel, cache, True)
            self.assertEqual(target.read_bytes(), b"changed bytes")

    def test_safe_files_and_rejected_traversal(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            wheel = root / "fixture.whl"
            with zipfile.ZipFile(wheel, "w") as archive:
                archive.writestr("OCP/__init__.py", "fixture")
            installer.extract(wheel, root / "good")
            self.assertEqual((root / "good/OCP/__init__.py").read_text(), "fixture")
            with self.assertRaises(FileExistsError):
                installer.extract(wheel, root / "good")
            for member in ["../escape", "/escape", "OCP/../../escape", "OCP\\escape"]:
                with zipfile.ZipFile(wheel, "w") as archive:
                    archive.writestr(member, "never publish")
                with self.assertRaisesRegex(ValueError, "unsafe"):
                    installer.extract(wheel, root / "bad")
                self.assertFalse((root / "escape").exists())

    def test_symlink_rejected(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            wheel = root / "link.whl"
            with zipfile.ZipFile(wheel, "w") as archive:
                entry = zipfile.ZipInfo("OCP/link")
                entry.create_system = 3
                entry.external_attr = (0o120777 << 16)
                archive.writestr(entry, "../../outside")
            with self.assertRaisesRegex(ValueError, "unsafe"):
                installer.extract(wheel, root / "destination")


if __name__ == "__main__":
    unittest.main()
