"""The Lambdas' dependencies layer (lambda/layer/python, zipped by Terraform: data.archive_file.lambda_deps_layer) from
hash-pinned wheels: the same files, byte for byte, on every host (CodeBuild tf-plan and template-apply, the dev worker,
a laptop), whatever Python and pip the host has. No pip and no installer run: an installer writes files of its own
(console scripts with the host interpreter in their shebang, RECORD / INSTALLER / REQUESTED / direct_url.json), and
those differ between hosts, so the layer's hash did too and every gate plan replaced the layer.

  build   (build-layer.sh) every wheel of requirements.lock, from the cache or files.pythonhosted.org, checked against
          its pinned sha256 (a mismatch fails, nothing is used), extracted as stored in the wheel: the importable files
          and the wheel's own .dist-info (METADATA, WHEEL, its RECORD, entry_points.txt: importlib.metadata works);
          `<name>.data/purelib|platlib` merged into the root, `<name>.data/scripts` dropped, any other `.data` part
          fails. Prints the layer's tree digest and fails (the previous layer left in place) unless it is layer.sha256.
  lock    after a change of requirements.txt: per pin the one wheel for Lambda's python3.12 on x86_64 (manylinux, glibc
          2.34 of Amazon Linux 2023) from PyPI's JSON API, as pip would pick it; writes requirements.lock, builds the
          layer and writes its digest to layer.sha256. Commit all three.

The tree digest: sha256 over the lines `<sha256 of the file>  <path relative to lambda/layer>` of every file, sorted by
path (bytes), each ending in a newline; the same as
`cd lambda/layer && find . -type f | sed 's|^\\./||' | LC_ALL=C sort | xargs shasum -a 256 | shasum -a 256`.
Terraform zips exactly these paths and bytes (no directory entries, no timestamps, output_file_mode), so the same digest
means the same layer zip.

Stdlib only, any Python 3.9+; build-layer.sh runs it isolated (`python3 -I`: no PYTHON* variables, no user site, not
the script's directory on sys.path). The wheel cache: $XDG_CACHE_HOME/ai-dev-bot/wheels (default ~/.cache/...), files
named after the wheel and checked against the lock like a download.

Run: python3 modules/stack/lambda/build_layer.py [build|lock]
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import re
import shutil
import stat
import sys
import tempfile
import time
import urllib.error
import urllib.request
import zipfile
from typing import NamedTuple

HERE = os.path.dirname(os.path.abspath(__file__))
REQUIREMENTS = "requirements.txt"
LOCK = "requirements.lock"
DIGEST = "layer.sha256"
LAYER = "layer"
# The layer's directory on Lambda's sys.path (/opt/python); its tracked placeholder stays in the layer
SITE = "python"
PLACEHOLDER = ".gitkeep"

# Lambda's runtime (modules/stack: runtime python3.12, architectures x86_64; Amazon Linux 2023: glibc 2.34)
PYTHON = (3, 12)
GLIBC = (2, 34)
ARCH = "x86_64"
# manylinux aliases of PEP 600's glibc versions (PEP 513, 571, 599)
LEGACY_MANYLINUX = {17: "manylinux2014", 12: "manylinux2010", 5: "manylinux1"}
OLDEST_GLIBC_MINOR = 5

INDEX_URL = "https://pypi.org/pypi/{name}/{version}/json"
INDEX_PREFIX = "https://pypi.org/pypi/"
FILES_PREFIX = "https://files.pythonhosted.org/"
ATTEMPTS = 3
TIMEOUT_SECONDS = 60
BACKOFF_SECONDS = 2
SERVER_ERROR = 500

# `<name>.data/<scheme>/`: the schemes merged into the layer's root, and the one left out (scripts an installer would
# turn into host-specific executables); any other scheme (headers, data) has no place on Lambda's sys.path
DATA_ROOT_SCHEMES = ("purelib", "platlib")
DATA_DROPPED_SCHEMES = ("scripts",)

PIN = re.compile(r"([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)==([A-Za-z0-9.+!_-]+)")
SHA256 = re.compile(r"[0-9a-f]{64}")


class LayerError(Exception):
    """The layer cannot be built from the pinned inputs (one line for the log and the chat's failure tail)."""


class Wheel(NamedTuple):
    """One line of requirements.lock: a pin and the one wheel file it installs."""

    name: str
    version: str
    sha256: str
    url: str

    @property
    def filename(self):
        return self.url.rsplit("/", 1)[1]


def normalize(name):
    """PEP 503's name normalization (PyJWT, pyjwt and Py_JWT are one project)."""
    return re.sub(r"[-_.]+", "-", name).lower()


def parse_wheel_filename(filename):
    """(normalized name, version, the set of (python, abi, platform) tags) of a wheel's file name (PEP 427, 425)."""
    if not filename.endswith(".whl"):
        raise LayerError(f"{filename}: not a wheel")
    parts = filename[: -len(".whl")].split("-")
    if len(parts) not in (5, 6):
        raise LayerError(f"{filename}: not a wheel file name")
    pythons, abis, platforms = parts[-3:]
    tags = {(p, a, s) for p in pythons.split(".") for a in abis.split(".") for s in platforms.split(".")}
    return normalize(parts[0]), parts[1], tags


def supported_tags():
    """The tags Lambda's Python accepts, best first: the order pip (packaging.tags) gives them for CPython 3.12 on
    manylinux x86_64 with glibc 2.34."""
    major, minor = PYTHON
    platforms = []
    for glibc_minor in range(GLIBC[1], OLDEST_GLIBC_MINOR - 1, -1):
        platforms.append(f"manylinux_{GLIBC[0]}_{glibc_minor}_{ARCH}")
        if glibc_minor in LEGACY_MANYLINUX:
            platforms.append(f"{LEGACY_MANYLINUX[glibc_minor]}_{ARCH}")
    cpython = f"cp{major}{minor}"
    pythons = [f"py{major}{minor}", f"py{major}"] + [f"py{major}{m}" for m in range(minor - 1, -1, -1)]
    tags = [(cpython, cpython, p) for p in platforms]
    tags += [(cpython, "abi3", p) for p in platforms]
    tags += [(cpython, "none", p) for p in platforms]
    for older in range(minor - 1, 1, -1):
        tags += [(f"cp{major}{older}", "abi3", p) for p in platforms]
    tags += [(python, "none", p) for python in pythons for p in platforms]
    tags.append((cpython, "none", "any"))
    tags += [(python, "none", "any") for python in pythons]
    return tags


def wheel_rank(filename, ranks=None):
    """The position of the wheel's best tag in supported_tags() (lower is better); None when Lambda cannot use it."""
    ranks = ranks if ranks is not None else {tag: index for index, tag in enumerate(supported_tags())}
    _name, _version, tags = parse_wheel_filename(filename)
    found = [ranks[tag] for tag in tags if tag in ranks]
    return min(found) if found else None


# -------------------------------------------------------------------------------------------- the pinned inputs


def read_requirements(path):
    """{normalized name: version} of requirements.txt: `NAME==VERSION` lines, comments; anything else fails."""
    pins = {}
    with open(path, encoding="utf-8") as lines:
        for number, raw in enumerate(lines, 1):
            line = raw.split("#", 1)[0].strip()
            if not line:
                continue
            match = PIN.fullmatch(line)
            if not match:
                raise LayerError(f"{REQUIREMENTS}:{number}: not a NAME==VERSION pin: {line}")
            name = normalize(match.group(1))
            if name in pins:
                raise LayerError(f"{REQUIREMENTS}:{number}: {name} pinned twice")
            pins[name] = match.group(2)
    return pins


def read_lock(path):
    """The wheels of requirements.lock (`NAME==VERSION SHA256 URL` lines, comments), each checked against its URL."""
    wheels = []
    with open(path, encoding="utf-8") as lines:
        for number, raw in enumerate(lines, 1):
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            fields = line.split()
            match = PIN.fullmatch(fields[0]) if len(fields) == 3 else None
            if not match or not SHA256.fullmatch(fields[1]) or not fields[2].startswith(FILES_PREFIX):
                raise LayerError(f"{LOCK}:{number}: not `NAME==VERSION SHA256 {FILES_PREFIX}...whl`: {line}")
            wheel = Wheel(normalize(match.group(1)), match.group(2), fields[1], fields[2])
            name, version, _tags = parse_wheel_filename(wheel.filename)
            if (name, version) != (wheel.name, wheel.version):
                raise LayerError(f"{LOCK}:{number}: {wheel.filename} is not {wheel.name}=={wheel.version}")
            if wheel_rank(wheel.filename) is None:
                raise LayerError(f"{LOCK}:{number}: {wheel.filename} does not run on Lambda's python3.12 x86_64")
            wheels.append(wheel)
    return wheels


def check_lock(pins, wheels):
    """The lock has exactly one wheel per pin of requirements.txt, at the pinned version."""
    locked = {wheel.name: wheel.version for wheel in wheels}
    if len(locked) != len(wheels):
        raise LayerError(f"{LOCK} has a package twice")
    if locked != pins:
        differ = sorted(n for n in set(locked) | set(pins) if locked.get(n) != pins.get(n))
        raise LayerError(
            f"{LOCK} does not match {REQUIREMENTS} ({', '.join(differ)}): "
            "run `python3 modules/stack/lambda/build_layer.py lock` and commit what it writes"
        )


def read_digest(path):
    with open(path, encoding="utf-8") as digest:
        value = digest.read().strip()
    if not SHA256.fullmatch(value):
        raise LayerError(f"{DIGEST}: not a sha256: {value}")
    return value


# -------------------------------------------------------------------------------------------- the wheels


def download(url, prefix=FILES_PREFIX):
    """The bytes at `url` (https, under `prefix` only); retried on network and server errors."""
    if not url.startswith(prefix):
        raise LayerError(f"{url}: only {prefix} is fetched")
    last = None
    for attempt in range(1, ATTEMPTS + 1):
        try:
            with urllib.request.urlopen(url, timeout=TIMEOUT_SECONDS) as response:
                return response.read()
        except urllib.error.HTTPError as error:
            last = error
            if error.code < SERVER_ERROR:
                break
        except OSError as error:
            last = error
        if attempt < ATTEMPTS:
            time.sleep(BACKOFF_SECONDS * attempt)
    raise LayerError(f"download of {url} failed: {last}")


def default_cache():
    base = os.environ.get("XDG_CACHE_HOME") or os.path.join(os.path.expanduser("~"), ".cache")
    return os.path.join(base, "ai-dev-bot", "wheels")


def sha256_of(data):
    return hashlib.sha256(data).hexdigest()


def wheel_bytes(wheel, cache, fetch):
    """The wheel's bytes, checked against the lock: from the cache when its copy matches, else downloaded (and cached).
    A download that does not match fails: nothing of it is used or cached."""
    cached = os.path.join(cache, wheel.filename) if cache else None
    if cached and os.path.isfile(cached):
        with open(cached, "rb") as file:
            data = file.read()
        if sha256_of(data) == wheel.sha256:
            return data
    data = fetch(wheel.url)
    actual = sha256_of(data)
    if actual != wheel.sha256:
        raise LayerError(f"{wheel.filename}: sha256 {actual}, {LOCK} pins {wheel.sha256}: not using it")
    if cached:
        try:
            os.makedirs(cache, exist_ok=True)
            handle, partial = tempfile.mkstemp(prefix=".partial-", dir=cache)
            with os.fdopen(handle, "wb") as file:
                file.write(data)
            os.replace(partial, cached)
        except OSError as error:
            # Only the cache: the next build downloads it again
            print(f"build-layer: not cached ({error})", file=sys.stderr)
    return data


def checked_parts(wheel, member):
    """The path components of a wheel member: relative, no `.` / `..` / empty parts, printable ASCII (no Unicode
    normalization differences between file systems)."""
    parts = member.split("/")
    for part in parts:
        if part in ("", ".", "..") or "\\" in part or not (part.isascii() and part.isprintable()):
            raise LayerError(f"{wheel.filename}: unsafe path {member!r}")
    return parts


def layer_parts(wheel, member):
    """Where a wheel member goes in the layer's site directory, or None when it stays out."""
    parts = checked_parts(wheel, member)
    if not parts[0].endswith(".data"):
        return parts
    if len(parts) < 3:
        raise LayerError(f"{wheel.filename}: {member} is outside a .data scheme")
    if parts[1] in DATA_DROPPED_SCHEMES:
        return None
    if parts[1] not in DATA_ROOT_SCHEMES:
        raise LayerError(f"{wheel.filename}: {member}: .data/{parts[1]} has no place in a Lambda layer")
    return parts[2:]


def extract(wheel, data, site, seen):
    """The wheel's files into `site` exactly as stored. `seen` (lower-cased path → its spelling, whether it is a file,
    the wheel) keeps two members from landing on one file or a file on a directory, also on a case-insensitive file
    system (macOS), where a path differing only in case would merge."""
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        members = [info for info in archive.infolist() if not info.is_dir()]
        names = [info.filename for info in members]
        if len(set(names)) != len(names):
            raise LayerError(f"{wheel.filename}: a member is stored twice")
        if len({name.split("/", 1)[0] for name in names if name.split("/", 1)[0].endswith(".dist-info")}) != 1:
            raise LayerError(f"{wheel.filename}: not exactly one .dist-info directory")
        for info in sorted(members, key=lambda member: member.filename):
            if stat.S_ISLNK(info.external_attr >> 16):
                raise LayerError(f"{wheel.filename}: {info.filename} is a symbolic link")
            parts = layer_parts(wheel, info.filename)
            if parts is None:
                continue
            for depth in range(1, len(parts) + 1):
                prefix, is_file = "/".join(parts[:depth]), depth == len(parts)
                first = seen.get(prefix.lower())
                if first is None:
                    seen[prefix.lower()] = (prefix, is_file, wheel.filename)
                elif first[0] != prefix or is_file or first[1]:
                    raise LayerError(f"{prefix} of {wheel.filename} collides with {first[0]} of {first[2]}")
            path = os.path.join(site, *parts)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "xb") as file:
                file.write(archive.read(info))


# -------------------------------------------------------------------------------------------- the layer


def tree_digest(root):
    """sha256 over `<sha256 of the file>  <relative path>` lines of every file under `root`, sorted by path (bytes)."""
    entries = []
    for directory, subdirectories, files in os.walk(root):
        for name in subdirectories + files:
            path = os.path.join(directory, name)
            if os.path.islink(path):
                raise LayerError(f"{path} is a symbolic link")
        for name in files:
            path = os.path.join(directory, name)
            relative = os.path.relpath(path, root).replace(os.sep, "/")
            with open(path, "rb") as file:
                entries.append((relative.encode(), sha256_of(file.read())))
    digest = hashlib.sha256()
    for relative, file_digest in sorted(entries):
        digest.update(file_digest.encode() + b"  " + relative + b"\n")
    return digest.hexdigest(), len(entries)


def build(lambda_dir=HERE, fetch=download, cache=None, expected=None):
    """Builds lambda/layer from the lock in a staging directory and puts it in place only when its tree digest is
    `expected` (any digest when None). `fetch(url)`: download (tests pass their own). Returns (digest, files)."""
    pins = read_requirements(os.path.join(lambda_dir, REQUIREMENTS))
    wheels = read_lock(os.path.join(lambda_dir, LOCK))
    check_lock(pins, wheels)
    staging = tempfile.mkdtemp(prefix=".layer-", dir=lambda_dir)
    try:
        os.chmod(staging, 0o755)
        site = os.path.join(staging, SITE)
        os.mkdir(site)
        open(os.path.join(site, PLACEHOLDER), "wb").close()
        seen = {PLACEHOLDER: (PLACEHOLDER, True, "the layer")}
        for wheel in sorted(wheels):
            extract(wheel, wheel_bytes(wheel, cache, fetch), site, seen)
        digest, count = tree_digest(staging)
        if expected is not None and digest != expected:
            raise LayerError(
                f"the layer's tree sha256 is {digest}, {DIGEST} has {expected}: the layer was not replaced "
                f"(after changing {REQUIREMENTS}: `python3 modules/stack/lambda/build_layer.py lock`)"
            )
        layer = os.path.join(lambda_dir, LAYER)
        if os.path.lexists(layer):
            shutil.rmtree(layer)
        os.rename(staging, layer)
    finally:
        if os.path.isdir(staging):
            shutil.rmtree(staging)
    return digest, count


def pick_wheel(name, version, index):
    """The lock line of `name==version` from PyPI's JSON for that release: the wheel pip would install on Lambda."""
    ranks = {tag: rank for rank, tag in enumerate(supported_tags())}
    candidates = []
    for file in index.get("urls", []):
        filename = file.get("filename", "")
        if file.get("packagetype") != "bdist_wheel" or not filename.endswith(".whl"):
            continue
        if parse_wheel_filename(filename)[:2] != (name, version):
            continue
        rank = wheel_rank(filename, ranks)
        if rank is not None:
            candidates.append((rank, filename, file))
    if not candidates:
        raise LayerError(f"{name}=={version}: no wheel for Lambda's python3.12 x86_64 on PyPI (no builds from source)")
    _rank, filename, file = min(candidates)
    wheel = Wheel(name, version, file["digests"]["sha256"], file["url"])
    if wheel.filename != filename or not SHA256.fullmatch(wheel.sha256) or not wheel.url.startswith(FILES_PREFIX):
        raise LayerError(f"{name}=={version}: unexpected PyPI entry for {filename}")
    return wheel


LOCK_HEADER = """\
# Generated by `python3 modules/stack/lambda/build_layer.py lock` from requirements.txt; do not edit by hand. Per
# pin the one wheel for Lambda's python3.12 on x86_64 (manylinux, glibc 2.34) and its sha256: build-layer.sh installs
# exactly these files and nothing else. layer.sha256 is the tree digest of the layer they make.
"""


def lock(lambda_dir=HERE, fetch=download, cache=None):
    """requirements.lock from PyPI for the pins of requirements.txt, then the layer and layer.sha256."""
    pins = read_requirements(os.path.join(lambda_dir, REQUIREMENTS))
    lines = []
    for name, version in sorted(pins.items()):
        url = INDEX_URL.format(name=name, version=version)
        index = json.loads(fetch(url, INDEX_PREFIX).decode("utf-8"))
        wheel = pick_wheel(name, version, index)
        lines.append(f"{name}=={version} {wheel.sha256} {wheel.url}\n")
    with open(os.path.join(lambda_dir, LOCK), "w", encoding="utf-8") as file:
        file.write(LOCK_HEADER + "".join(lines))
    digest, count = build(lambda_dir, fetch, cache)
    with open(os.path.join(lambda_dir, DIGEST), "w", encoding="utf-8") as file:
        file.write(digest + "\n")
    return digest, count


def main(argv):
    command = argv[1] if len(argv) > 1 else "build"
    try:
        if sys.version_info < (3, 9):
            raise LayerError("needs Python 3.9 or newer")
        if command == "build":
            expected = read_digest(os.path.join(HERE, DIGEST))
            digest, count = build(cache=default_cache(), expected=expected)
        elif command == "lock":
            digest, count = lock(cache=default_cache())
            print(f"build-layer: wrote {LOCK} and {DIGEST}")
        else:
            raise LayerError(f"unknown command {command!r} (build, lock)")
    except LayerError as error:
        print(f"build-layer: {error}", file=sys.stderr)
        return 1
    print(f"build-layer: lambda/{LAYER}: {count} files, tree sha256 {digest}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
