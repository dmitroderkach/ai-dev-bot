"""The Lambdas' dependencies layer (modules/stack/lambda/build_layer.py, run by build-layer.sh): exactly the hash-pinned
wheels of requirements.lock, extracted as stored, the same tree on every host. Fake wheels and a fake index, no network.

Run: python3 -m unittest discover -s modules/stack/lambda/tests
"""

import hashlib
import io
import json
import os
import shutil
import stat
import sys
import tempfile
import unittest
import zipfile

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import build_layer  # noqa: E402
from build_layer import LayerError, Wheel  # noqa: E402

LAMBDA_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
FILES = "https://files.pythonhosted.org/packages/00/00/"
# A fixed member time: the fake wheels are the same bytes in every run
STAMP = (2020, 1, 1, 0, 0, 0)
SHEBANG = b"#!"
INSTALLER_FILES = {"INSTALLER", "REQUESTED", "direct_url.json"}

TOOL = "tool-1.0-py3-none-any.whl"
TOOL_FILES = {
    "tool/__init__.py": b"VALUE = 1\n",
    "tool/cli.py": b"def main():\n    return 0\n",
    "tool-1.0.dist-info/METADATA": b"Metadata-Version: 2.1\nName: tool\nVersion: 1.0\n",
    "tool-1.0.dist-info/WHEEL": b"Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
    "tool-1.0.dist-info/entry_points.txt": b"[console_scripts]\ntool = tool.cli:main\n",
    "tool-1.0.dist-info/RECORD": b"tool/__init__.py,,\ntool/cli.py,,\ntool-1.0.dist-info/RECORD,,\n",
    # What an installer would turn into an executable with the host's interpreter: never in the layer
    "tool-1.0.data/scripts/tool-script": b"#!python\nimport tool\n",
    # Installed into the root like the rest
    "tool-1.0.data/purelib/tool_extra.py": b"EXTRA = 2\n",
}
NATIVE = "native-2.0-cp312-abi3-manylinux_2_17_x86_64.whl"
NATIVE_FILES = {
    "native/__init__.py": b"from native._lib import f\n",
    "native/_lib.abi3.so": b"\x7fELF fake",
    "native-2.0.dist-info/METADATA": b"Metadata-Version: 2.1\nName: native\nVersion: 2.0\n",
    "native-2.0.dist-info/WHEEL": (
        b"Wheel-Version: 1.0\nRoot-Is-Purelib: false\nTag: cp312-abi3-manylinux_2_17_x86_64\n"
    ),
    "native-2.0.dist-info/RECORD": b"native/__init__.py,,\n",
}


def wheel_bytes(files, symlinks=()):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for name, content in files.items():
            info = zipfile.ZipInfo(name, STAMP)
            info.external_attr = ((stat.S_IFLNK if name in symlinks else stat.S_IFREG) | 0o644) << 16
            archive.writestr(info, content)
    return buffer.getvalue()


def sha(data):
    return hashlib.sha256(data).hexdigest()


def snapshot(root):
    """{relative path: bytes} of every file under root."""
    tree = {}
    for directory, _dirs, files in os.walk(root):
        for name in files:
            path = os.path.join(directory, name)
            with open(path, "rb") as file:
                tree[os.path.relpath(path, root).replace(os.sep, "/")] = file.read()
    return tree


class FakeFetch:
    """fetch(url, prefix): the bytes served for url; counts the calls."""

    def __init__(self, served):
        self.served = served
        self.calls = []

    def __call__(self, url, prefix=build_layer.FILES_PREFIX):
        self.calls.append(url)
        if not url.startswith(prefix) or url not in self.served:
            raise LayerError(f"not served: {url}")
        return self.served[url]


class LayerTestCase(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)
        self.lambda_dir = os.path.join(self.dir, "lambda")
        self.cache = os.path.join(self.dir, "cache")
        os.mkdir(self.lambda_dir)
        self.wheels = {TOOL: wheel_bytes(TOOL_FILES), NATIVE: wheel_bytes(NATIVE_FILES)}
        self.fetch = FakeFetch({FILES + name: data for name, data in self.wheels.items()})
        self.pin({"tool": "1.0", "native": "2.0"})

    def pin(self, pins, wheels=None):
        """requirements.txt with `pins`, requirements.lock with the served wheels (or `wheels`)."""
        with open(os.path.join(self.lambda_dir, "requirements.txt"), "w") as file:
            file.write("# pins\n" + "".join(f"{name}=={version}  # why\n" for name, version in pins.items()))
        wheels = wheels if wheels is not None else self.wheels
        with open(os.path.join(self.lambda_dir, "requirements.lock"), "w") as file:
            file.write("# generated\n")
            for name, data in wheels.items():
                package, version = name.split("-")[:2]
                file.write(f"{package}=={version} {sha(data)} {FILES}{name}\n")

    def build(self, **kwargs):
        options = {"lambda_dir": self.lambda_dir, "fetch": self.fetch, "cache": self.cache}
        options.update(kwargs)
        return build_layer.build(**options)

    @property
    def layer(self):
        return os.path.join(self.lambda_dir, "layer")


class TheLayerTest(LayerTestCase):
    def test_the_wheels_as_stored_and_nothing_an_installer_adds(self):
        self.build()
        tree = snapshot(self.layer)
        stored = {**TOOL_FILES, **NATIVE_FILES}
        expected = {f"python/{name}": data for name, data in stored.items() if ".data/" not in name}
        expected["python/tool_extra.py"] = TOOL_FILES["tool-1.0.data/purelib/tool_extra.py"]
        expected["python/.gitkeep"] = b""
        self.assertEqual(expected, tree)
        self.assertFalse([path for path in tree if path.startswith("python/bin/") or ".data/" in path])
        self.assertFalse([path for path, data in tree.items() if data.startswith(SHEBANG)])
        self.assertFalse([path for path in tree if path.rsplit("/", 1)[-1] in INSTALLER_FILES])
        # The wheel's own RECORD and entry points, byte for byte (importlib.metadata reads them)
        self.assertEqual(TOOL_FILES["tool-1.0.dist-info/RECORD"], tree["python/tool-1.0.dist-info/RECORD"])
        self.assertEqual(
            TOOL_FILES["tool-1.0.dist-info/entry_points.txt"], tree["python/tool-1.0.dist-info/entry_points.txt"]
        )

    def test_two_builds_are_byte_identical(self):
        first_digest, count = self.build()
        first = snapshot(self.layer)
        downloads = len(self.fetch.calls)
        umask = os.umask(0o077)
        try:
            second_digest, _count = self.build()
        finally:
            os.umask(umask)
        self.assertEqual(first, snapshot(self.layer))
        self.assertEqual(first_digest, second_digest)
        self.assertEqual(len(first), count)
        self.assertEqual(downloads, len(self.fetch.calls), "the second build takes the wheels from the cache")

    def test_the_tree_digest_is_sha256_over_sorted_file_lines(self):
        digest, _count = self.build()
        lines = "".join(f"{sha(data)}  {path}\n" for path, data in sorted(snapshot(self.layer).items()))
        self.assertEqual(sha(lines.encode()), digest)

    def test_a_digest_other_than_the_committed_one_keeps_the_previous_layer(self):
        digest, _count = self.build()
        before = snapshot(self.layer)
        self.pin({"tool": "1.0"}, {TOOL: self.wheels[TOOL]})
        with self.assertRaisesRegex(LayerError, "tree sha256 .* has " + digest):
            self.build(expected=digest)
        self.assertEqual(before, snapshot(self.layer))
        # No staging directory left behind
        self.assertEqual(["layer", "requirements.lock", "requirements.txt"], sorted(os.listdir(self.lambda_dir)))


class PinnedWheelsTest(LayerTestCase):
    def test_a_tampered_download_is_rejected_and_not_cached(self):
        tampered = bytearray(self.wheels[TOOL])
        tampered[-1] ^= 1
        self.fetch.served[FILES + TOOL] = bytes(tampered)
        with self.assertRaisesRegex(LayerError, f"{TOOL}: sha256 {sha(bytes(tampered))}, requirements.lock pins"):
            self.build()
        self.assertFalse(os.path.exists(self.layer))
        self.assertFalse(os.path.exists(os.path.join(self.cache, TOOL)))

    def test_a_tampered_cache_copy_is_downloaded_again(self):
        os.makedirs(self.cache)
        with open(os.path.join(self.cache, TOOL), "wb") as file:
            file.write(b"not the wheel")
        self.build()
        self.assertIn(FILES + TOOL, self.fetch.calls)
        with open(os.path.join(self.cache, TOOL), "rb") as file:
            self.assertEqual(self.wheels[TOOL], file.read())

    def test_the_lock_must_match_requirements(self):
        with open(os.path.join(self.lambda_dir, "requirements.txt"), "w") as file:
            file.write("tool==1.1\nnative==2.0\n")
        with self.assertRaisesRegex(LayerError, r"requirements.lock does not match requirements.txt \(tool\)"):
            self.build()

    def test_only_exact_pins(self):
        with open(os.path.join(self.lambda_dir, "requirements.txt"), "w") as file:
            file.write("tool>=1.0\n")
        with self.assertRaisesRegex(LayerError, "not a NAME==VERSION pin"):
            self.build()

    def test_a_wheel_lambda_cannot_run_is_not_locked(self):
        name = "native-2.0-cp312-cp312-macosx_11_0_arm64.whl"
        self.wheels = {TOOL: self.wheels[TOOL], name: wheel_bytes(NATIVE_FILES)}
        self.pin({"tool": "1.0", "native": "2.0"})
        with self.assertRaisesRegex(LayerError, "does not run on Lambda"):
            self.build()


class UnsafeWheelsTest(LayerTestCase):
    def build_with(self, files, symlinks=()):
        data = wheel_bytes({**TOOL_FILES, **files}, symlinks)
        self.fetch.served[FILES + TOOL] = data
        self.pin({"tool": "1.0", "native": "2.0"}, {TOOL: data, NATIVE: self.wheels[NATIVE]})
        self.build()

    def test_paths_outside_the_layer(self):
        for member in ("../evil.py", "/etc/evil.py", "tool/./x.py", "tool\\x.py", "tool/café.py"):
            with self.subTest(member=member), self.assertRaisesRegex(LayerError, "unsafe path"):
                self.build_with({member: b""})

    def test_data_schemes_other_than_the_libraries(self):
        for scheme in ("headers", "data"):
            with self.subTest(scheme=scheme), self.assertRaisesRegex(LayerError, f"data/{scheme} has no place"):
                self.build_with({f"tool-1.0.data/{scheme}/x.h": b""})

    def test_paths_differing_only_in_case(self):
        with self.assertRaisesRegex(LayerError, "Native of tool-1.0-py3-none-any.whl collides with native"):
            self.build_with({"Native/x.py": b""})

    def test_one_file_from_two_wheels(self):
        with self.assertRaisesRegex(LayerError, "native/__init__.py of .* collides"):
            self.build_with({"native/__init__.py": b""})

    def test_symbolic_links(self):
        with self.assertRaisesRegex(LayerError, "symbolic link"):
            self.build_with({"tool/link.py": b"/etc/passwd"}, symlinks=("tool/link.py",))


class LockTest(unittest.TestCase):
    CRYPTOGRAPHY = [
        "cryptography-51.0.1-cp311-abi3-macosx_10_9_universal2.whl",
        "cryptography-51.0.1-cp311-abi3-manylinux_2_28_x86_64.whl",
        "cryptography-51.0.1-cp311-abi3-manylinux_2_34_aarch64.whl",
        "cryptography-51.0.1-cp311-abi3-manylinux_2_34_x86_64.whl",
        "cryptography-51.0.1-cp311-abi3-musllinux_1_2_x86_64.whl",
        "cryptography-51.0.1-cp315-abi3.abi3t-manylinux_2_34_x86_64.whl",
        "cryptography-51.0.1-cp39-abi3-manylinux_2_34_x86_64.whl",
        "cryptography-51.0.1-cp311-abi3-manylinux_2_39_x86_64.whl",
        "cryptography-51.0.1.tar.gz",
    ]

    @staticmethod
    def index(filenames):
        return {
            "urls": [
                {
                    "filename": name,
                    "packagetype": "bdist_wheel" if name.endswith(".whl") else "sdist",
                    "url": FILES + name,
                    "digests": {"sha256": sha(name.encode())},
                }
                for name in filenames
            ]
        }

    def test_the_wheel_pip_would_install_on_lambda(self):
        wheel = build_layer.pick_wheel("cryptography", "51.0.1", self.index(self.CRYPTOGRAPHY))
        self.assertEqual("cryptography-51.0.1-cp311-abi3-manylinux_2_34_x86_64.whl", wheel.filename)
        self.assertEqual(Wheel("cryptography", "51.0.1", sha(wheel.filename.encode()), FILES + wheel.filename), wheel)

    def test_the_interpreter_specific_wheel_first(self):
        names = [
            "cffi-2.1.1-cp313-cp313-manylinux2014_x86_64.manylinux_2_17_x86_64.whl",
            "cffi-2.1.1-cp312-cp312-manylinux2014_x86_64.manylinux_2_17_x86_64.whl",
            "cffi-2.1.1-cp312-cp312-manylinux2014_i686.manylinux_2_17_i686.whl",
            "cffi-2.1.1-py3-none-any.whl",
        ]
        self.assertEqual(names[1], build_layer.pick_wheel("cffi", "2.1.1", self.index(names)).filename)

    def test_no_wheel_for_lambda(self):
        with self.assertRaisesRegex(LayerError, "no wheel for Lambda"):
            build_layer.pick_wheel("cffi", "2.1.1", self.index(["cffi-2.1.1-cp312-cp312-win_amd64.whl"]))

    def test_lock_writes_the_lock_and_the_digest_a_build_then_checks(self):
        directory = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, directory)
        data = wheel_bytes(TOOL_FILES)
        entry = {"filename": TOOL, "packagetype": "bdist_wheel", "url": FILES + TOOL, "digests": {"sha256": sha(data)}}
        index = {"urls": [entry]}
        fetch = FakeFetch({"https://pypi.org/pypi/tool/1.0/json": json.dumps(index).encode(), FILES + TOOL: data})
        with open(os.path.join(directory, "requirements.txt"), "w") as file:
            file.write("Tool==1.0\n")
        digest, _count = build_layer.lock(directory, fetch)
        with open(os.path.join(directory, "requirements.lock")) as file:
            self.assertIn(f"\ntool==1.0 {sha(data)} {FILES}{TOOL}\n", file.read())
        self.assertEqual(digest, build_layer.read_digest(os.path.join(directory, "layer.sha256")))
        self.assertEqual((digest, _count), build_layer.build(directory, fetch, expected=digest))


class RepositoryLockTest(unittest.TestCase):
    """The committed inputs agree: one Lambda wheel per pin of requirements.txt, and a digest of the layer they make
    (that digest itself is checked by CI's lambda-layer job, which builds the layer on several Pythons)."""

    def test_the_lock_matches_requirements(self):
        pins = build_layer.read_requirements(os.path.join(LAMBDA_DIR, "requirements.txt"))
        wheels = build_layer.read_lock(os.path.join(LAMBDA_DIR, "requirements.lock"))
        build_layer.check_lock(pins, wheels)
        self.assertEqual({"pyjwt", "cryptography", "cffi", "pycparser", "tzdata"}, set(pins))

    def test_the_digest_is_committed(self):
        build_layer.read_digest(os.path.join(LAMBDA_DIR, "layer.sha256"))


if __name__ == "__main__":
    unittest.main()
