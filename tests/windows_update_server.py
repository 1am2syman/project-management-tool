"""Isolated Windows helper integration fixture, never used by the app launcher."""
import argparse
import sys
from pathlib import Path

ap = argparse.ArgumentParser()
ap.add_argument('--repo', type=Path, required=True)
ap.add_argument('--data', type=Path, required=True)
ap.add_argument('--updates', type=Path, required=True)
a = ap.parse_args()
sys.path.insert(0, str(a.repo / 'src'))
from project_management_tool import create_server, updater  # noqa: E402  # pyright: ignore[reportMissingImports] -- disposable repo/src is added above.

with create_server(0, a.data, native_files=False) as server:
    launch_args = ['-B', str(a.repo / 'start.py'), '--no-open', '--file-access', 'off',
                   '--port', str(server.server_port), '--data-dir', str(a.data)]
    server.update_service = updater.UpdateService(
        a.repo, launch_args=launch_args, data_file=server.file_storage.path,
        port=server.server_port, instance=server.instance_id, directory=a.updates, enabled=True)
    print(server.server_port, flush=True)
    server.serve_forever()
