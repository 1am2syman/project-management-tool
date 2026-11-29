"""Checked, consented handoff to an updater that outlives the bundled runtime."""
from __future__ import annotations

import hashlib
import json
import os
import secrets
import shutil
import subprocess
import tempfile
import threading
import time
from pathlib import Path


class UpdateError(Exception):
    pass


def git(repo: Path, *args: str, timeout: int = 20) -> bytes:
    env = {**os.environ, 'GIT_TERMINAL_PROMPT': '0', 'GCM_INTERACTIVE': 'never'}
    try:
        result = subprocess.run(['git', '-C', str(repo), *args], capture_output=True,
                                env=env, timeout=timeout, creationflags=0x08000000 if os.name == 'nt' else 0)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise UpdateError('Could not run Git. Check that Git for Windows is installed and try again.') from error
    if result.returncode:
        # Git output can contain remote credentials or local filenames. Keep it out of API errors.
        raise UpdateError('Could not check the published version. Check the internet connection and that this copy follows a published Git branch.')
    return result.stdout


def installed_commit(repo: Path) -> str | None:
    try:
        return git(repo, 'rev-parse', 'HEAD').decode('ascii').strip()
    except UpdateError:
        return None


def checkout_state(repo: Path) -> tuple[str, bool]:
    """Bind approval to tracked changes and the contents of untracked app files."""
    digest = hashlib.sha256()
    for args in [('rev-parse', 'HEAD'), ('status', '--porcelain=v1', '-uall'),
                 ('diff', 'HEAD', '--binary'), ('diff', '--cached', '--binary')]:
        digest.update(git(repo, *args))
        digest.update(b'\0')
    untracked = git(repo, 'ls-files', '--others', '--exclude-standard', '-z')
    for name in untracked.split(b'\0'):
        if not name:
            continue
        path = repo / os.fsdecode(name)
        digest.update(name)
        try:
            with path.open('rb') as stream:
                for chunk in iter(lambda: stream.read(1024 * 1024), b''):
                    digest.update(chunk)
        except OSError as error:
            raise UpdateError('A changed app file could not be read. Close programs using the app folder, then check again.') from error
    dirty = bool(git(repo, 'status', '--porcelain=v1', '-uall').strip())
    return digest.hexdigest(), dirty


class UpdateService:
    def __init__(self, repo: Path, *, launch_args: list[str], data_file: Path, port: int,
                 instance: str, directory: Path, enabled: bool):
        self.repo = repo.resolve()
        self.launch_args = launch_args
        self.data_file = str(data_file.resolve())
        self.port = port
        self.instance = instance
        self.directory = directory
        self.enabled = enabled
        self.lock = threading.Lock()
        self.plan = None
        self.started = False

    def capability(self):
        return {'available': self.enabled, 'starting': self.started}

    def check(self):
        if not self.enabled:
            raise UpdateError('In-app updates require a Windows Git installation. Use update.bat from a cloned app folder.')
        if not self.lock.acquire(blocking=False):
            raise UpdateError('An update check is already in progress.')
        try:
            if self.started:
                raise UpdateError('Plan is already updating. Wait for it to reopen.')
            self.plan = None
            if not (self.repo / '.git').is_dir():
                raise UpdateError('This copy is not a Git clone. Install a cloned copy to use updates.')
            protected = [Path(self.data_file)]
            if '--profile-dir' in self.launch_args:
                protected.append(Path(self.launch_args[self.launch_args.index('--profile-dir') + 1]))
            if any(path.resolve().is_relative_to(self.repo) for path in protected):
                raise UpdateError('Saved data and browser profiles must be outside the app folder before updating. Reopen Plan with an external data folder and browser profile.')
            git(self.repo, 'rev-parse', '--verify', '@{u}')
            git(self.repo, 'fetch', '--prune', timeout=60)
            target = git(self.repo, 'rev-parse', '@{u}').decode('ascii').strip()
            head = git(self.repo, 'rev-parse', 'HEAD').decode('ascii').strip()
            state, dirty = checkout_state(self.repo)
            repair = bool(git(self.repo, 'clean', '-ndx', '-e', '__pycache__/', '--', 'src').strip())
            token = secrets.token_urlsafe(24)
            self.plan = {'token': token, 'target': target, 'head': head, 'state': state,
                         'backup': dirty, 'available': head != target or dirty or repair,
                         'expires': time.monotonic() + 600}
            return {'token': token, 'available': self.plan['available'], 'backupRequired': dirty,
                    'current': head[:12], 'target': target[:12]}
        finally:
            self.lock.release()

    def start(self, token, backup):
        with self.lock:
            plan = self.plan
            if self.started:
                if plan and token == plan['token']:
                    return  # Reconcile a lost response without launching a second helper.
                raise UpdateError('Plan is already updating.')
            if not plan or not isinstance(token, str) or not secrets.compare_digest(token, plan['token']) or time.monotonic() > plan['expires']:
                raise UpdateError('The update check expired. Check for updates again.')
            if not plan['available']:
                raise UpdateError('Plan is already up to date.')
            if plan['backup'] and backup is not True:
                raise UpdateError('Choose to back up changed app files before updating.')
            if checkout_state(self.repo)[0] != plan['state']:
                self.plan = None
                raise UpdateError('App files changed since the check. Check for updates again before continuing.')
            self._launch_helper(plan, backup is True)
            self.started = True

    def _launch_helper(self, plan, backup):
        # Keep executable scripts and logs outside the tree Git will replace.
        self.directory.mkdir(parents=True, exist_ok=True)
        job = Path(tempfile.mkdtemp(prefix='update-', dir=self.directory))
        shutil.copyfile(Path(__file__).with_name('update_helper.ps1'), job / 'update.ps1')
        shutil.copyfile(self.repo / 'update.bat', job / 'update.bat')
        config = {'repo': str(self.repo), 'parent': os.getpid(), 'target': plan['target'],
                  'head': plan['head'], 'backup': backup,
                  'commandLine': subprocess.list2cmdline(self.launch_args),
                  'dataFile': self.data_file, 'port': self.port, 'instance': self.instance,
                  'desktop': '--app' in self.launch_args}
        (job / 'config.json').write_text(json.dumps(config, ensure_ascii=True), encoding='utf-8')
        # Windows PowerShell can exit silently without executing -File under
        # DETACHED_PROCESS. CREATE_NO_WINDOW survives parent exit and runs it.
        flags = (0x08000000 | 0x00000200) if os.name == 'nt' else 0
        try:
            with (job / 'helper.log').open('wb') as log:
                proc = subprocess.Popen(['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
                                         '-File', str(job / 'update.ps1')], cwd=str(job),
                                        stdin=subprocess.DEVNULL, stdout=log,
                                        stderr=subprocess.STDOUT, creationflags=flags)
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                if (job / 'ready').exists():
                    return
                if proc.poll() is not None:
                    break
                time.sleep(0.05)
            # The helper will never modify files before its parent exits. Kill it
            # on a failed handshake so a later ordinary Quit cannot start an update.
            proc.kill()
            proc.wait(timeout=5)
        except (OSError, subprocess.TimeoutExpired) as error:
            raise UpdateError('Could not start the updater. Plan is still open; close it and run update.bat instead.') from error
        raise UpdateError('The updater did not become ready. Plan is still open; close it and run update.bat instead.')
