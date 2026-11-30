#!/usr/bin/env python3
"""Stage this bot's registered Codex histories without editing desktop state."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import stat
import tempfile


def readonly(path):
    db = sqlite3.connect('file:' + str(path) + '?mode=ro', uri=True)
    db.row_factory = sqlite3.Row
    return db


def inventory(state, config):
    registry = json.loads((state / 'groups.json').read_text())
    paths = [state / 'state.sqlite' if chat == config['chatId'] else state / 'groups' / chat / 'state.sqlite'
             for chat, record in registry['groups'].items() if record['status'] == 'active']
    if config.get('privateChatId'):
        paths.append(state / 'private/state.sqlite')
    ids = set()
    for path in paths:
        with readonly(path) as db:
            if db.execute("SELECT count(*) FROM jobs WHERE state='running'").fetchone()[0]:
                raise RuntimeError('Baymax still has running work; drain before migration')
            ids.update(row[0] for row in db.execute("SELECT DISTINCT session FROM tasks WHERE runtime='codex' AND session IS NOT NULL"))
    return sorted(ids)


def snapshot(source, session):
    before = source.stat()
    data = source.read_bytes()
    after = source.stat()
    if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
        raise RuntimeError('A source history changed while taking its snapshot')
    meta = []
    running = False
    counts = {}
    for line in data.decode('utf-8').splitlines():
        item = json.loads(line)
        payload = item.get('payload', {})
        if item.get('type') == 'session_meta':
            meta.append(payload)
        if item.get('type') == 'event_msg':
            if payload.get('type') == 'task_started':
                running = True
            elif payload.get('type') in ('task_complete', 'turn_aborted'):
                running = False
        kind = item.get('type', '') + ':' + str(payload.get('type', ''))
        counts[kind] = counts.get(kind, 0) + 1
    if len(meta) != 1 or meta[0].get('id') != session or running:
        raise RuntimeError('Source history identity or idle state is not verified')
    if any(meta[0].get(key) for key in ('history_base', 'forked_from_id', 'parent_thread_id')):
        raise RuntimeError('Dependent history requires an explicitly reviewed migration')
    return data, counts


def stage(state, source_home, destination):
    config = json.loads((state / 'config.json').read_text())
    if config.get('codexHome'):
        raise RuntimeError('An existing Codex isolation configuration was preserved')
    ids = inventory(state, config)
    if destination.exists() or destination.is_symlink():
        raise RuntimeError('Existing destination preserved; inspect its migration receipt')
    source_home = source_home.resolve(strict=True)
    if destination == source_home or source_home in destination.parents:
        raise RuntimeError('Destination must be outside desktop state')
    for name in ('auth.json', 'config.toml'):
        path = source_home / name
        if not path.is_file() or stat.S_IMODE(path.stat().st_mode) != 0o600:
            raise RuntimeError('Existing private auth/config file is missing or not 0600')
    databases = list(source_home.glob('state_*.sqlite'))
    if len(databases) != 1:
        raise RuntimeError('A unique desktop state database is required')
    destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temporary = Path(tempfile.mkdtemp(prefix=destination.name + '.staging-', dir=destination.parent))
    entries = []
    try:
        for name in ('auth.json', 'config.toml', 'AGENTS.md', 'skills', 'plugins', 'rules', 'hooks'):
            path = source_home / name
            if path.exists():
                (temporary / name).symlink_to(path, target_is_directory=path.is_dir())
        for name in ('sessions', 'archived_sessions', 'thread-writer-locks', 'sqlite', 'log'):
            (temporary / name).mkdir(mode=0o700)
        with readonly(databases[0]) as db:
            for session in ids:
                row = db.execute('SELECT * FROM threads WHERE id=?', (session,)).fetchone()
                if not row:
                    raise RuntimeError('Registered Codex session is missing')
                if any(row[key] for key in ('forked_from_id', 'parent_thread_id', 'attached_to_thread_id') if key in row.keys()):
                    raise RuntimeError('Linked Codex session requires a reviewed migration')
                for table in ('thread_dynamic_tools', 'thread_attachments'):
                    if db.execute('SELECT count(*) FROM ' + table + ' WHERE thread_id=?', (session,)).fetchone()[0]:
                        raise RuntimeError('Additional native session resources need migration')
                if db.execute('SELECT count(*) FROM thread_spawn_edges WHERE parent_thread_id=? OR child_thread_id=?', (session, session)).fetchone()[0]:
                    raise RuntimeError('Delegated native sessions need migration')
                path = Path(row['rollout_path']).resolve(strict=True)
                relative = path.relative_to(source_home)
                if relative.parts[0] not in ('sessions', 'archived_sessions'):
                    raise RuntimeError('Native history is outside the verified source')
                data, counts = snapshot(path, session)
                target = temporary / relative
                target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                with open(target, 'xb') as f:
                    os.chmod(target, 0o600)
                    f.write(data)
                    f.flush()
                    os.fsync(f.fileno())
                entries.append({'session': session, 'path': str(relative), 'cwd': row['cwd'],
                                'sha256': hashlib.sha256(data).hexdigest(), 'bytes': len(data), 'eventCounts': counts})
        receipt = {'version': 1, 'sourceHome': str(source_home), 'destination': str(destination),
                   'sessions': entries, 'taskStatesChanged': False, 'modelTurnsStarted': 0}
        file = temporary / 'migration-receipt.json'
        file.write_text(json.dumps(receipt, indent=2) + '\n')
        file.chmod(0o600)
        os.rename(temporary, destination)
    finally:
        if temporary.exists():
            shutil.rmtree(temporary)
    return {'staged': True, 'sessions': len(entries), 'destination': str(destination),
            'sourceStateChanged': False, 'taskStatesChanged': False}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--state-dir', type=Path, default=Path.home() / '.agent-collab')
    parser.add_argument('--source-home', type=Path, default=Path.home() / '.codex')
    parser.add_argument('--destination', type=Path, required=True)
    args = parser.parse_args()
    if not args.destination.is_absolute():
        raise SystemExit('Destination must be absolute')
    print(json.dumps(stage(args.state_dir.resolve(), args.source_home, args.destination)))
