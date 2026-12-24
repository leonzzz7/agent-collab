"""Fixed read-only journal projection. Only numeric counters and image revisions leave the host."""
import collections
import json
import re
import subprocess
import sys
import time

PREFIX = 'ikigen-cn-production-'
SERVICES = {PREFIX + f'{service}-{color}-{n}': service
            for service in ('api', 'worker') for color in ('blue', 'green') for n in (1, 2)}
SERVICES.update({PREFIX + service + '-1': service for service in ('scheduler', 'video-tickets')})
SIGNALS = {
    'database connection wait': 'pool', 'worker lease lost': 'lost', 'run lease expired': 'expired',
    'worker heartbeat failed': 'heartbeat', 'process stall detected': 'stall',
    'outbox enqueue deferred': 'queue', 'image provider request failed': 'image',
    'authentication backend failed': 'auth', 'email authentication backend failed': 'auth',
    'supplier cost reconciliation deferred': 'cost', 'configuration refresh kept the last valid release': 'config',
    'video generation queue unavailable': 'video', 'model HTTP attempt failed': 'model',
}
LIMIT = 2000


def summarize(lines, state):
    counts = collections.Counter()
    versions = set()
    for i, line in enumerate(lines):
        if i == LIMIT:
            counts['truncated'] = 1
            break
        counts['seen'] += 1
        try:
            entry = json.loads(line)
            service = SERVICES[entry['CONTAINER_NAME']]
            image = entry.get('IMAGE_NAME')
            digest = state.get('image_digests', {}).get(service, '')
            revision = state.get('IKIGEN_RELEASE', '')
            expected = state.get('IKIGEN_IMAGE_REGISTRY', '') + '/ikigen-' + service + '@' + digest
            if (image == expected and re.fullmatch('sha256:[0-9a-f]{64}', digest)
                    and re.fullmatch('[0-9a-f]{40}', revision)):
                versions.add(revision)
            else:
                versions.add('unmatched')
            row = json.loads(entry['MESSAGE'])
            if not isinstance(row, dict) or row.get('runtime_env_id') != 'cn-production':
                continue
            msg = row.get('msg')
            if not isinstance(msg, str):
                continue
            counts['valid'] += 1
            counts[service] += 1
            if row.get('level') == 'ERROR':
                counts['errors'] += 1
            if msg in SIGNALS:
                counts[SIGNALS[msg]] += 1
            if msg == 'http request' and type(row.get('status')) is int:
                counts['http'] += 1
                if 500 <= row['status'] < 600:
                    counts['server'] += 1
                if row['status'] == 429:
                    counts['limited'] += 1
            if msg == 'model HTTP attempt failed':
                status = row.get('http_status')
                if status == 429:
                    counts['modelLimited'] += 1
                if type(status) is int and 500 <= status < 600:
                    counts['modelServer'] += 1
                if row.get('failure_kind') in ('deadline_exceeded', 'model_idle_timeout'):
                    counts['modelTimeout'] += 1
        except (ValueError, TypeError, KeyError, RecursionError, AttributeError):
            continue
    return dict(counts), sorted(versions)[:2]


def sample(end, state):
    # High-frequency access logs must not displace workers or the scheduler.
    data = collections.Counter()
    versions = set()
    for api in (True, False):
        names = [name for name, role in SERVICES.items() if (role == 'api') == api]
        counts, tags = query(end, state, names)
        data.update(counts)
        versions.update(tags)
    return dict(data), sorted(versions)[:2]


def query(end, state, names):
    args = ['/usr/bin/journalctl', '--quiet', '--no-pager', '-o', 'json',
            '--output-fields=CONTAINER_NAME,IMAGE_NAME,MESSAGE', '--reverse', '-n', str(LIMIT + 1),
            '--since', '@' + str(end-300), '--until', '@' + str(end-1) + '.999999']
    args.extend('CONTAINER_NAME=' + name for name in names)
    with subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as proc:
        result = summarize(proc.stdout, state)
        if proc.wait() != 0:
            raise RuntimeError()
    return result


if __name__ == '__main__':
    end = int(sys.argv[1])
    if not -60 <= time.time() - end <= 2100:
        sys.exit(2)
    try:
        with open('/opt/ikigen/prod/state/current.json', encoding='utf8') as file:
            state = json.load(file)
    except (OSError, ValueError):
        state = {}
    current, versions = sample(end, state)
    previous, _ = sample(end - 300, state)
    print(json.dumps(dict(end=end, current=current, previous=previous, versions=versions)))
