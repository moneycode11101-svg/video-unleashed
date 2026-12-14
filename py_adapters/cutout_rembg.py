import argparse
import importlib.util
import json
from pathlib import Path
from tempfile import NamedTemporaryFile

p = argparse.ArgumentParser()
p.add_argument("src", nargs="?", type=Path)
p.add_argument("--out", type=Path)
p.add_argument("--crop", action="store_true")
p.add_argument("--check", action="store_true")
a = p.parse_args()
if a.check:
    print(json.dumps({"rembg": importlib.util.find_spec("rembg") is not None}))
    raise SystemExit(0)
if not a.src or not a.out:
    p.error("src and --out are required")
try:
    from PIL import Image
    from rembg import remove
except ImportError:
    p.error("Install the optional backend with pip install 'rembg[cpu]'")
with Image.open(a.src) as source:
    result = remove(source).convert("RGBA")
if a.crop:
    box = result.getchannel("A").getbbox()
    if box:
        result = result.crop(box)
a.out.parent.mkdir(parents=True, exist_ok=True)
with NamedTemporaryFile(dir=a.out.parent, delete=False) as f:
    tmp = Path(f.name)
try:
    result.save(tmp, format="PNG")
    tmp.replace(a.out)
finally:
    tmp.unlink(missing_ok=True)
