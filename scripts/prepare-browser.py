"""Prepare reproducible, self-hosted browser runtime assets without user data."""
import hashlib
import json
from http.client import IncompleteRead
from pathlib import Path
import shutil
import tempfile
import time
import urllib.error
import urllib.request
from zipfile import ZipFile, ZIP_DEFLATED

ROOT = Path(__file__).resolve().parents[1]
PUBLIC = ROOT / '.tmp' / 'browser-public'
RUNTIME = PUBLIC / 'runtime'
PYODIDE = RUNTIME / 'pyodide'
CACHE = ROOT / '.tmp' / 'browser-wheel-cache'


def patch_coi_serviceworker(source):
    needle = '''                    if (response.status === 0) {
                        return response;
                    }'''
    replacement = '''                    if ([0, 204, 205, 304].includes(response.status)) {
                        return response;
                    }'''
    if source.count(needle) != 1:
        raise ValueError('Unsupported coi-serviceworker response handler.')
    return source.replace(needle, replacement)


def cached_dependency(item):
    cached = CACHE / item['file']
    if cached.exists():
        if hashlib.sha256(cached.read_bytes()).hexdigest() != item['sha256']:
            raise ValueError(f"缓存校验失败：{item['file']}")
        return cached
    for attempt in range(3):
        print(f"准备运行依赖：{item['file']}（第{attempt + 1}/3次）", flush=True)
        try:
            with urllib.request.urlopen(item['url'], timeout=30) as response:
                content = response.read()
            break
        except (urllib.error.URLError, TimeoutError, ConnectionError, IncompleteRead) as error:
            retryable = not isinstance(error, urllib.error.HTTPError) or error.code in {408, 429, 500, 502, 503, 504}
            if not retryable or attempt == 2:
                raise RuntimeError(f"运行依赖下载失败：{item['file']}；请检查网络后重新运行，已校验缓存保留") from error
            time.sleep(attempt + 1)
    if hashlib.sha256(content).hexdigest() != item['sha256']:
        raise ValueError(f"运行依赖校验失败：{item['file']}")
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(dir=CACHE, prefix='download-', suffix='.part', delete=False) as output:
            temporary = Path(output.name)
            output.write(content)
        temporary.replace(cached)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
    return cached


def main():
    PYODIDE.mkdir(parents=True, exist_ok=True)
    CACHE.mkdir(parents=True, exist_ok=True)
    package = ROOT / 'web' / 'node_modules' / 'pyodide'
    for name in ('pyodide.asm.js', 'pyodide.asm.wasm', 'pyodide.js', 'pyodide.mjs', 'python_stdlib.zip', 'pyodide-lock.json'):
        shutil.copyfile(package / name, PYODIDE / name)
    manifest = json.loads((ROOT / 'scripts' / 'browser-wheels.json').read_text(encoding='utf-8'))
    for item in manifest:
        shutil.copyfile(cached_dependency(item), PYODIDE / item['file'])
    service_worker = ROOT / 'web' / 'node_modules' / 'coi-serviceworker' / 'coi-serviceworker.js'
    patched_service_worker = patch_coi_serviceworker(service_worker.read_text(encoding='utf-8'))
    (PUBLIC / 'coi-serviceworker.js').write_text(patched_service_worker, encoding='utf-8')
    (PUBLIC / '.nojekyll').write_bytes(b'')
    excluded = {'server.py', 'web.py', 'cli.py', 'portable.py', '__main__.py'}
    with ZipFile(RUNTIME / 'gate_schedule.zip', 'w', ZIP_DEFLATED) as archive:
        for path in sorted((ROOT / 'gate_schedule').glob('*.py')):
            if path.name not in excluded:
                archive.writestr('gate_schedule/' + path.name, path.read_bytes())
    print('Browser runtime prepared; source only, no personnel/configuration/history.')


if __name__ == '__main__':
    main()
