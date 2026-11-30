"""Disposable Git checkouts and HTTP boundaries for consented UI updates."""
import json
import os
import shutil
import subprocess
import tempfile
import threading
import unittest
from contextlib import closing
from http.client import HTTPConnection
from pathlib import Path
from unittest import mock

from src.project_management_tool import create_server, updater

ROOT = Path(__file__).resolve().parents[1]


@unittest.skipUnless(shutil.which('git'), 'Git required')
class UpdateServiceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='Plan update ')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        config = self.root / 'gitconfig'
        config.write_text('')
        self.env = mock.patch.dict(os.environ, {'GIT_CONFIG_GLOBAL': str(config), 'GIT_CONFIG_NOSYSTEM': '1',
                                               'GIT_TERMINAL_PROMPT': '0'})
        self.env.start()
        self.addCleanup(self.env.stop)
        self.remote, self.seed, self.repo = [self.root / name for name in ('remote.git', 'publisher', 'installed app')]
        self.run_git(self.root, 'init', '--bare', '--initial-branch=main', str(self.remote))
        self.run_git(self.root, 'clone', str(self.remote), str(self.seed))
        (self.seed / 'src').mkdir()
        (self.seed / 'src' / 'app.txt').write_text('old')
        (self.seed / '.gitignore').write_text('__pycache__/\n*.tmp\n*.egg-info\n')
        (self.seed / 'update.bat').write_bytes((ROOT / 'update.bat').read_bytes())
        self.commit('old')
        self.run_git(self.seed, 'push', 'origin', 'main')
        self.run_git(self.root, 'clone', str(self.remote), str(self.repo))
        self.service = updater.UpdateService(self.repo, launch_args=['-B', str(self.repo / 'start.py'), '--app', '--port', '5179'],
                                             data_file=self.root / 'data' / 'plan.db', port=5179,
                                             instance='old-instance', directory=self.root / 'updates', enabled=True)
        self.launch = mock.patch.object(self.service, '_launch_helper')
        self.launcher = self.launch.start()
        self.addCleanup(self.launch.stop)

    def run_git(self, cwd, *args):
        result = subprocess.run(['git', '-C', str(cwd), *args], capture_output=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout.decode().strip()

    def commit(self, message):
        self.run_git(self.seed, 'add', '.')
        self.run_git(self.seed, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-m', message)

    def publish(self):
        (self.seed / 'src' / 'app.txt').write_text('new')
        self.commit('new')
        self.run_git(self.seed, 'push', 'origin', 'main')
        return self.run_git(self.seed, 'rev-parse', 'HEAD')

    def test_check_fetches_and_pins_commit_without_changing_installed_files(self):
        head = self.run_git(self.repo, 'rev-parse', 'HEAD')
        target = self.publish()
        plan = self.service.check()
        self.assertTrue(plan['available'])
        self.assertFalse(plan['backupRequired'])
        self.assertFalse(plan['restoreOnly'])
        assert self.service.plan is not None
        self.assertEqual(self.service.plan['target'], target)
        self.assertEqual(self.run_git(self.repo, 'rev-parse', 'HEAD'), head)
        self.assertEqual((self.repo / 'src' / 'app.txt').read_text(), 'old')
        self.service.start(plan['token'], False)
        self.service.start(plan['token'], False)
        self.launcher.assert_called_once()
        self.assertTrue(self.service.capability()['starting'])
        with self.assertRaises(updater.UpdateError):
            self.service.start('different-token', False)

    def test_local_changes_require_explicit_backup_and_detect_changed_untracked_content(self):
        note = self.repo / 'note.txt'
        note.write_text('first')
        plan = self.service.check()
        self.assertTrue(plan['available'])
        self.assertTrue(plan['backupRequired'])
        self.assertTrue(plan['restoreOnly'])
        self.assertEqual(plan['current'], plan['target'])
        with self.assertRaisesRegex(updater.UpdateError, 'back up'):
            self.service.start(plan['token'], False)
        note.write_text('second')  # Same status; different bytes must invalidate consent.
        with self.assertRaisesRegex(updater.UpdateError, 'changed since'):
            self.service.start(plan['token'], True)
        self.launcher.assert_not_called()
        plan = self.service.check()
        self.service.start(plan['token'], True)
        self.launcher.assert_called_once()

    def test_clean_repeat_ignores_gitignored_files_in_src(self):
        cache = self.repo / 'src' / '__pycache__'
        cache.mkdir()
        (cache / 'old.pyc').write_bytes(b'cache')
        egg = self.repo / 'src' / 'project_management_tool.egg-info'
        egg.mkdir()
        (egg / 'PKG-INFO').write_text('Metadata-Version: 2.1\n')
        (self.repo / 'src' / 'obsolete.tmp').write_text('stray ignored file')
        plan = self.service.check()
        self.assertFalse(plan['available'])
        self.assertFalse(plan['backupRequired'])
        self.assertTrue(plan['restoreOnly'])
        self.assertEqual(plan['current'], plan['target'])

    def test_failed_handoff_and_expired_or_unknown_approval_leave_app_running(self):
        self.publish()
        plan = self.service.check()
        self.launcher.side_effect = OSError('cannot create process')
        with self.assertRaises(OSError):
            self.service.start(plan['token'], False)
        self.assertFalse(self.service.started)
        assert self.service.plan is not None
        self.service.plan['expires'] = 0
        with self.assertRaisesRegex(updater.UpdateError, 'expired'):
            self.service.start(plan['token'], False)
        with self.assertRaises(updater.UpdateError):
            self.service.start([], False)

    def test_helper_is_copied_outside_checkout_with_preserved_launch_options(self):
        self.publish()
        plan = self.service.check()
        self.launch.stop()
        real_popen = subprocess.Popen
        def spawn(args, **kwargs):
            if args[0] == 'git':
                return real_popen(args, **kwargs)
            job = Path(kwargs['cwd'])
            self.assertFalse(job.is_relative_to(self.repo))
            self.assertEqual((job / 'update.bat').read_bytes(), (ROOT / 'update.bat').read_bytes())
            config = json.loads((job / 'config.json').read_text())
            assert self.service.plan is not None
            self.assertEqual(config['target'], self.service.plan['target'])
            self.assertEqual(config['instance'], 'old-instance')
            self.assertEqual(config['commandLine'], subprocess.list2cmdline(self.service.launch_args))
            self.assertEqual(args[0], 'powershell.exe')
            (job / 'ready').write_text('ready')
            return mock.Mock()
        with mock.patch.object(updater.subprocess, 'Popen', side_effect=spawn):
            self.service.start(plan['token'], False)
        self.assertTrue(self.service.started)

    def test_data_and_browser_profiles_inside_checkout_are_protected(self):
        self.service.data_file = str(self.repo / 'src' / 'plan.db')
        with self.assertRaisesRegex(updater.UpdateError, 'outside the app folder'):
            self.service.check()
        self.service.data_file = str(self.root / 'data' / 'plan.db')
        self.service.launch_args += ['--profile-dir', str(self.repo / 'browser profile')]
        with self.assertRaisesRegex(updater.UpdateError, 'outside the app folder'):
            self.service.check()
        self.launcher.assert_not_called()
        self.assertEqual(self.run_git(self.repo, 'status', '--porcelain'), '')

    def test_unsupported_missing_upstream_and_failed_fetch_do_not_change_app(self):
        self.service.enabled = False
        with self.assertRaises(updater.UpdateError):
            self.service.check()
        self.service.enabled = True
        self.run_git(self.repo, 'branch', '--unset-upstream')
        with self.assertRaises(updater.UpdateError):
            self.service.check()
        self.assertFalse(self.service.started)
        self.assertEqual(self.run_git(self.repo, 'status', '--porcelain'), '')


class UpdateEndpointTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.server = create_server(0, Path(self.temp.name) / 'data', native_files=False)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.stop)
        self.origin = f'http://127.0.0.1:{self.server.server_port}'
        self.service = mock.Mock()
        self.service.started = False
        self.service.capability.return_value = {'available': True, 'starting': False}
        self.service.check.return_value = {'token': 'approval', 'available': True, 'backupRequired': False}
        self.server.update_service = self.service

    def stop(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(5)

    def request(self, path, body=None, headers=None):
        with closing(HTTPConnection('127.0.0.1', self.server.server_port, timeout=15)) as conn:
            conn.request('GET' if body is None else 'POST', path,
                         body=None if body is None else json.dumps(body), headers=headers if headers is not None else
                         {'Origin': self.origin, 'X-Plan-Update': '1', 'Content-Type': 'application/json'})
            response = conn.getresponse()
            return response.status, json.loads(response.read())

    def test_foreign_origin_host_missing_origin_and_header_are_rejected(self):
        for headers in ({}, {'Origin': self.origin}, {'X-Plan-Update': '1'},
                        {'Origin': 'https://evil.test', 'X-Plan-Update': '1'},
                        {'Origin': self.origin, 'X-Plan-Update': '1', 'Host': 'evil.test'}):
            self.assertEqual(self.request('/api/update/check', {}, headers)[0], 403)
        self.service.check.assert_not_called()
        self.assertEqual(self.request('/api/update/check', {})[0], 200)
        self.service.check.assert_called_once()

    def test_start_rejects_changed_revision_and_pending_files_without_shutdown(self):
        body = {'token': 'approval', 'backup': False, 'revision': 'wrong'}
        self.assertEqual(self.request('/api/update/start', body)[0], 409)
        body['revision'] = None
        file_service = mock.Mock()
        file_service.has_pending_operations.return_value = True
        self.server.file_service = file_service
        self.assertEqual(self.request('/api/update/start', body)[0], 409)
        self.service.start.assert_not_called()
        self.assertFalse(self.server.shutdown_requested)

    def test_success_freezes_mutations_stops_server_and_health_identity_is_fixed(self):
        _, first = self.request('/api/health')
        with mock.patch.object(updater, 'installed_commit', return_value='different'):
            _, later = self.request('/api/health')
        self.assertEqual(first['build'], later['build'])
        self.assertTrue(first['instance'])
        with mock.patch.object(self.server, 'request_shutdown') as shutdown:
            status, result = self.request('/api/update/start', {'token': 'approval', 'backup': False, 'revision': None})
            self.assertEqual((status, result), (200, {'starting': True}))
            self.assertTrue(self.server.updating)
            self.assertEqual(self.request('/api/projects/changes', {})[0], 503)
            shutdown.assert_called_once()
        self.service.start.assert_called_once_with('approval', False)

    def test_desktop_health_waits_for_a_connected_app_page(self):
        self.server.app_mode = True
        self.assertFalse(self.request('/api/health')[1]['desktopReady'])
        session = self.server.app_sessions.register_session()
        self.assertTrue(self.request('/api/health')[1]['desktopReady'])
        self.server.app_sessions.unregister_session(session)
        self.assertFalse(self.request('/api/health')[1]['desktopReady'])

    def test_failure_and_bad_body_keep_server_available(self):
        self.service.start.side_effect = updater.UpdateError('No approval')
        self.assertEqual(self.request('/api/update/start', {'token': 'x', 'backup': False, 'revision': None})[0], 409)
        self.assertEqual(self.request('/api/update/start', {'token': 'x'})[0], 400)
        self.assertFalse(self.server.shutdown_requested)
        self.assertFalse(self.server.updating)
        self.assertEqual(self.request('/api/health')[0], 200)
