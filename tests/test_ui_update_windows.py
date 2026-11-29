"""Real detached PowerShell/cmd/runtime handoff in a disposable Windows clone."""
import base64
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import closing
from http.client import HTTPConnection
from pathlib import Path

from src.project_management_tool.persistence import ProjectStorage

ROOT = Path(__file__).resolve().parents[1]
STATE = {'workbook': {'active': 's1', 'nextSheet': 2, 'sheets': [
    {'id': 's1', 'name': 'Preserved workspace', 'data': {'tasks': [{'id': 1, 'name': 'Saved before update'}], 'links': []}}
]}, 'templates': [], 'preferences': {'auto': False}, 'history': {}, 'browser': {}}


@unittest.skipUnless(sys.platform == 'win32' and shutil.which('git'), 'Windows, PowerShell and Git required')
class WindowsUIUpdateTests(unittest.TestCase):
    def test_real_helper_updates_and_restarts_the_saved_workspace(self):
        self.run_update(desktop=False)

    @unittest.skipUnless(os.environ.get('PLAN_TEST_DESKTOP') == '1', 'Requires the logged-in Windows desktop session')
    def test_real_desktop_window_reopens_after_update(self):
        self.run_update(desktop=True)

    def run_update(self, *, desktop):
        with tempfile.TemporaryDirectory(prefix='Plan UI update ') as work:
            root = Path(work)
            remote, seed, repo = [root / name for name in ('published.git', 'publisher', 'installed app')]
            env = os.environ.copy()
            for key in list(env):
                if key.startswith(('GIT_', 'PLAN_UPDATE_')):
                    del env[key]
            config = root / 'gitconfig'
            config.write_text('')
            local = root / 'local app data'
            local.mkdir()
            env.update(GIT_CONFIG_GLOBAL=str(config), GIT_CONFIG_NOSYSTEM='1', GIT_TERMINAL_PROMPT='0', LOCALAPPDATA=str(local))

            def git(folder, *args):
                result = subprocess.run(['git', '-C', str(folder), *args], capture_output=True, env=env, timeout=60)
                self.assertEqual(result.returncode, 0, result.stderr)
                return result.stdout.decode().strip()

            git(root, 'init', '--bare', '--initial-branch=main', str(remote))
            git(root, 'clone', str(remote), str(seed))
            shutil.copytree(ROOT / 'src', seed / 'src', ignore=shutil.ignore_patterns('__pycache__'))
            shutil.copytree(ROOT / 'runtime', seed / 'runtime')
            for name in ('start.py', 'update.bat', '.gitignore', '.gitattributes'):
                if (ROOT / name).exists():
                    shutil.copyfile(ROOT / name, seed / name)
            git(seed, 'add', '.')
            git(seed, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-m', 'Installed version')
            git(seed, 'push', 'origin', 'main')
            git(root, 'clone', str(remote), str(repo))
            (seed / 'release-marker.txt').write_text('Published update')
            git(seed, 'add', '.')
            git(seed, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-m', 'Published update')
            git(seed, 'push', 'origin', 'main')
            target = git(seed, 'rev-parse', 'HEAD')
            # Exercise explicit backup consent with both tracked and untracked changes.
            (repo / 'start.py').write_bytes((repo / 'start.py').read_bytes() + b'\n# Local app customization\n')
            (repo / 'notes.txt').write_text('Back this up')
            data, updates = root / 'saved work', root / 'updates'
            ProjectStorage(data).write(None, STATE)
            if desktop:
                repo_key = hashlib.sha256(str(repo.resolve()).lower().encode()).hexdigest()[:16]
                updates = local / 'Plan' / 'updates' / repo_key
                args = ['-B', str(repo / 'start.py'), '--app', '--port', '0', '--data-dir', str(data),
                        '--profile-dir', str(root / 'browser profile'), '--file-access', 'off']
            else:
                args = ['-B', str(ROOT / 'tests/windows_update_server.py'), '--repo', str(repo),
                        '--data', str(data), '--updates', str(updates)]
            proc = subprocess.Popen([str(repo / 'runtime/windows-x64/python.exe'), *args],
                                    cwd=repo, env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
            port = None
            helper_pid = None
            new_instance = None
            try:
                assert proc.stdout is not None
                first_line = proc.stdout.readline().strip()
                if desktop:
                    match = re.search(r'http://127\.0\.0\.1:(\d+)/', first_line)
                    self.assertIsNotNone(match, first_line)
                    assert match is not None
                    port = int(match[1])
                else:
                    port = int(first_line)
                origin = f'http://127.0.0.1:{port}'
                def request(path, body=None):
                    with closing(HTTPConnection('127.0.0.1', port, timeout=30)) as conn:
                        conn.request('GET' if body is None else 'POST', path, body=None if body is None else json.dumps(body),
                                     headers={'Origin': origin, 'Content-Type': 'application/json', 'X-Plan-Update': '1'})
                        response = conn.getresponse()
                        return response.status, json.loads(response.read())
                _, health = request('/api/health')
                if desktop:
                    deadline = time.monotonic() + 30
                    while not health['desktopReady'] and time.monotonic() < deadline:
                        time.sleep(0.2)
                        _, health = request('/api/health')
                    self.assertTrue(health['desktopReady'], 'Initial app window did not connect')
                status, saved = request('/api/projects')
                self.assertEqual(status, 200, saved)
                status, plan = request('/api/update/check', {})
                self.assertEqual(status, 200, plan)
                self.assertTrue(plan['backupRequired'])
                self.assertEqual(request('/api/update/start', {'token': plan['token'], 'backup': False, 'revision': saved['revision']})[0], 409)
                status, started = request('/api/update/start', {'token': plan['token'], 'backup': True, 'revision': saved['revision']})
                details = '\n'.join(p.read_text(encoding='utf-8-sig', errors='replace') for p in updates.glob('update-*/*') if p.suffix in ('.json', '.log'))
                self.assertEqual((status, started), (200, {'starting': True}), details)
                proc.wait(timeout=15)
                self.assertEqual(proc.returncode, 0)
                deadline = time.monotonic() + 75
                result = None
                while time.monotonic() < deadline:
                    results = list(updates.glob('update-*/result.json'))
                    if results:
                        try:
                            result = json.loads(results[0].read_text(encoding='utf-8-sig'))
                        except (OSError, json.JSONDecodeError):
                            result = None  # PowerShell may still hold the status file open.
                        if result and result['status'] in ('success', 'failed'):
                            break
                    time.sleep(0.2)
                logs = '\n'.join(p.read_text(errors='replace') for p in updates.glob('update-*/*.log'))
                self.assertIsNotNone(result, logs)
                assert result is not None
                self.assertEqual(result['status'], 'success', f'{result}\n{logs}')
                _, new_health = request('/api/health')
                new_instance = new_health['instance']
                self.assertNotEqual(new_instance, health['instance'])
                self.assertEqual(new_health['build'], target)
                self.assertTrue(new_health['desktopReady'])
                self.assertEqual(new_health['dataFile'], health['dataFile'])
                self.assertEqual(request('/api/projects')[1]['state']['workbook'], STATE['workbook'])
                self.assertEqual(git(repo, 'rev-parse', 'HEAD'), target)
                self.assertEqual(git(repo, 'status', '--porcelain'), '')
                self.assertEqual(git(repo, 'show', 'stash@{0}^3:notes.txt'), 'Back this up')
                self.assertIn('Local app customization', git(repo, 'show', 'stash@{0}:start.py'))
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait(10)
                if port:
                    try:
                        with closing(HTTPConnection('127.0.0.1', port, timeout=5)) as conn:
                            conn.request('POST', '/api/shutdown', body=b'', headers={'Origin': f'http://127.0.0.1:{port}', 'X-Plan-Shutdown': '1'})
                            conn.getresponse().read()
                    except OSError:
                        pass
                # Avoid leaving runtime handles or an invisible error dialog in session 0.
                for ready in updates.glob('update-*/ready'):
                    try:
                        helper_pid = int(ready.read_text(encoding='utf-8-sig').strip())
                        subprocess.run(['taskkill', '/PID', str(helper_pid), '/T', '/F'], capture_output=True, timeout=10)
                    except (ValueError, OSError):
                        pass
                if proc.stdout is not None:
                    proc.stdout.close()
                # Chromium may still be releasing its profile after shutdown,
                # especially if an assertion interrupted startup. Stop only
                # processes whose command line names this disposable test root.
                cleanup_script = "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:PLAN_TEST_CLEANUP_ROOT) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
                encoded = base64.b64encode(cleanup_script.encode('utf-16le')).decode('ascii')
                subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
                               env={**env, 'PLAN_TEST_CLEANUP_ROOT': str(root)}, capture_output=True, timeout=20)
                time.sleep(1)
