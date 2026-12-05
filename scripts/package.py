"""Create a verified Obsidian plugin archive from the freshly built files."""
import hashlib
import json
import re
import zipfile
from pathlib import Path

root = Path(__file__).resolve().parent.parent
build = root / 'dist' / 'easynotessync'
manifest = json.loads((build / 'manifest.json').read_text(encoding='utf-8'))
version = manifest.get('version')
if manifest.get('id') != 'easynotessync' or not isinstance(version, str) or not re.fullmatch(r'\d+\.\d+\.\d+', version):
    raise SystemExit('Invalid plugin manifest')
source_manifest = json.loads((root / 'manifest.json').read_text(encoding='utf-8'))
package = json.loads((root / 'package.json').read_text(encoding='utf-8'))
if source_manifest != manifest or package.get('version') != version:
    raise SystemExit('Plugin version or build manifest does not match the source')
names = ('main.js', 'manifest.json', 'styles.css')
output = root / 'dist' / f'easynotessync-{version}.zip'
temporary = output.with_suffix('.zip.tmp')
if output.exists():
    try:
        with zipfile.ZipFile(output) as archive:
            identical = sorted(archive.namelist()) == sorted(f'easynotessync/{name}' for name in names) and all(
                hashlib.sha256(archive.read(f'easynotessync/{name}')).digest() == hashlib.sha256((build / name).read_bytes()).digest()
                for name in names
            )
    except (OSError, zipfile.BadZipFile, KeyError):
        identical = False
    if identical:
        print(f'Existing archive matches {output}')
        raise SystemExit(0)
    raise SystemExit('This version already has different packaged files; increase the version before packaging')
try:
    with zipfile.ZipFile(temporary, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
        for name in names:
            archive.write(build / name, f'easynotessync/{name}')
    with zipfile.ZipFile(temporary) as archive:
        if sorted(archive.namelist()) != sorted(f'easynotessync/{name}' for name in names):
            raise RuntimeError('Unexpected archive contents')
        for name in names:
            actual = hashlib.sha256(archive.read(f'easynotessync/{name}')).digest()
            expected = hashlib.sha256((build / name).read_bytes()).digest()
            if actual != expected:
                raise RuntimeError(f'Archive verification failed: {name}')
    temporary.replace(output)
finally:
    temporary.unlink(missing_ok=True)
print(f'Created and verified {output}')
