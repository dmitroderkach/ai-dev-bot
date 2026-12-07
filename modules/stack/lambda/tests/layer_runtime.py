"""The built dependencies layer works on Lambda's Python (CI's lambda-layer job, Python 3.12): what the Lambdas use of
it, from the layer alone, not from the host's packages or its time zone files.

- the GitHub App JWT of oncall_schedule.py: PyJWT signs RS256 with an RSA key through cryptography, and verifies it;
- cffi's compiled backend loads (cryptography's bindings need it);
- zoneinfo finds the zones of the tzdata package (dev_bot.py's recurring scheduled tasks);
- importlib.metadata reads the wheels' own .dist-info at the versions of requirements.txt.

Run after build-layer.sh, from modules/stack/lambda: python3.12 -I -S -B tests/layer_runtime.py layer/python
"""

import datetime
import importlib.metadata
import os
import sys
import zoneinfo

SITE = os.path.abspath(sys.argv[1])
LAMBDA_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, SITE)
sys.path.append(LAMBDA_DIR)
# The tzdata package only, not the host's /usr/share/zoneinfo
zoneinfo.reset_tzpath(to=[])

import cffi  # noqa: E402
import cryptography  # noqa: E402
import jwt  # noqa: E402
import tzdata  # noqa: E402
from build_layer import read_requirements  # noqa: E402
from cryptography.hazmat.primitives import serialization  # noqa: E402
from cryptography.hazmat.primitives.asymmetric import rsa  # noqa: E402

PINS = read_requirements(os.path.join(LAMBDA_DIR, "requirements.txt"))
APP_ID = "123456"
ISSUED, EXPIRES = 1_700_000_000, 4_102_444_800
KEY_BITS = 2048
PUBLIC_EXPONENT = 65537
SUMMER = datetime.datetime(2026, 7, 1, 12)
KYIV_SUMMER_OFFSET = datetime.timedelta(hours=3)

for module in (jwt, cffi, cryptography, tzdata):
    assert module.__file__.startswith(SITE + os.sep), f"{module.__name__} from {module.__file__}, not the layer"

key = rsa.generate_private_key(public_exponent=PUBLIC_EXPONENT, key_size=KEY_BITS)
private_pem = key.private_bytes(
    serialization.Encoding.PEM, serialization.PrivateFormat.TraditionalOpenSSL, serialization.NoEncryption()
)
public_pem = key.public_key().public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo)
token = jwt.encode({"iat": ISSUED, "exp": EXPIRES, "iss": APP_ID}, private_pem, algorithm="RS256")
assert jwt.get_unverified_header(token)["alg"] == "RS256"
assert jwt.decode(token, public_pem, algorithms=["RS256"])["iss"] == APP_ID

import _cffi_backend  # noqa: E402

assert _cffi_backend.__file__.startswith(SITE + os.sep), _cffi_backend.__file__

assert SUMMER.replace(tzinfo=zoneinfo.ZoneInfo("Europe/Kyiv")).utcoffset() == KYIV_SUMMER_OFFSET

versions = {name: importlib.metadata.version(name) for name in PINS}
assert versions == PINS, versions
print(f"layer runtime OK on Python {sys.version.split()[0]}: {versions}")
