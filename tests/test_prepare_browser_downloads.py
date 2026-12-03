"""Runtime preparation survives transient downloads without trusting bad assets."""
import hashlib
import importlib.util
from io import BytesIO
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError, URLError


ROOT = Path(__file__).resolve().parents[1]


class BrowserDependencyDownloadTests(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.spec_from_file_location('runtime_download_test', ROOT/'scripts/prepare-browser.py')
        self.prepare = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.prepare)
        temporary = tempfile.TemporaryDirectory(dir=ROOT/'.tmp', prefix='runtime-download-')
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.content = b'fixed public dependency'
        self.item = dict(file='dependency.whl', url='https://runtime.invalid/dependency.whl',
                         sha256=hashlib.sha256(self.content).hexdigest())
        for name in ('pyodide.asm.js', 'pyodide.asm.wasm', 'pyodide.js', 'pyodide.mjs',
                     'python_stdlib.zip', 'pyodide-lock.json'):
            path = self.root/'web/node_modules/pyodide'/name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b'test asset')
        worker = self.root/'web/node_modules/coi-serviceworker/coi-serviceworker.js'
        worker.parent.mkdir(parents=True)
        worker.write_text('''                    if (response.status === 0) {
                        return response;
                    }''', encoding='utf-8')
        (self.root/'scripts').mkdir()
        (self.root/'scripts/browser-wheels.json').write_text(json.dumps([self.item]), encoding='utf-8')
        (self.root/'gate_schedule').mkdir()
        (self.root/'gate_schedule/__init__.py').write_text('', encoding='utf-8')
        public = self.root/'.tmp/browser-public'
        for name, value in dict(ROOT=self.root, PUBLIC=public, RUNTIME=public/'runtime',
                                PYODIDE=public/'runtime/pyodide', CACHE=self.root/'.tmp/cache').items():
            self.prepare.__dict__[name] = value
        self.cache = self.prepare.CACHE/self.item['file']

    def prepare_runtime(self, responses):
        with patch.object(self.prepare.urllib.request, 'urlopen', side_effect=responses) as download:
            # The production backoff runs only for failed network attempts.
            with patch('time.sleep'):
                self.prepare.main()
        return download

    def test_tls_handshake_timeout_recovers_and_builds_verified_runtime(self):
        download = self.prepare_runtime([URLError(TimeoutError('TLS handshake timed out')), BytesIO(self.content)])
        self.assertEqual(2, download.call_count)
        self.assertEqual(self.content, self.cache.read_bytes())
        self.assertEqual(self.content, (self.prepare.PYODIDE/self.item['file']).read_bytes())
        self.assertTrue((self.prepare.RUNTIME/'gate_schedule.zip').is_file())

    def test_exhausted_timeouts_name_dependency_and_leave_no_bad_cache(self):
        with self.assertRaisesRegex(RuntimeError, r'dependency\.whl'):
            self.prepare_runtime([TimeoutError('offline')]*3)
        self.assertFalse(self.cache.exists())
        self.assertFalse((self.prepare.PYODIDE/self.item['file']).exists())

    def test_warm_cache_does_not_contact_network(self):
        self.cache.parent.mkdir(parents=True)
        self.cache.write_bytes(self.content)
        download = self.prepare_runtime([AssertionError('warm cache must not use network')])
        download.assert_not_called()
        self.assertEqual(self.content, (self.prepare.PYODIDE/self.item['file']).read_bytes())

    def test_corrupt_cache_is_rejected_before_installation(self):
        self.cache.parent.mkdir(parents=True)
        self.cache.write_bytes(b'corrupt')
        with self.assertRaisesRegex(ValueError, '缓存校验失败'):
            self.prepare_runtime([AssertionError('corrupt cache must not bypass verification')])
        self.assertFalse((self.prepare.PYODIDE/self.item['file']).exists())

    def test_wrong_download_hash_is_not_cached_or_retried(self):
        with patch.object(self.prepare.urllib.request, 'urlopen', return_value=BytesIO(b'bad bytes')) as download:
            with self.assertRaisesRegex(ValueError, '运行依赖校验失败'):
                self.prepare.main()
        self.assertEqual(1, download.call_count)
        self.assertFalse(self.cache.exists())

    def test_temporary_http_failure_recovers_but_missing_asset_stops(self):
        temporary = HTTPError(self.item['url'], 503, 'unavailable', {}, None)
        self.assertEqual(2, self.prepare_runtime([temporary, BytesIO(self.content)]).call_count)
        self.cache.unlink()
        missing = HTTPError(self.item['url'], 404, 'not found', {}, None)
        with patch.object(self.prepare.urllib.request, 'urlopen', side_effect=missing) as download:
            with self.assertRaisesRegex(RuntimeError, r'dependency\.whl'):
                self.prepare.main()
        self.assertEqual(1, download.call_count)
        self.assertFalse(self.cache.exists())


if __name__ == '__main__':
    unittest.main()
