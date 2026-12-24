"""Read only the active production pool limits. No connection URLs or users leave the host."""
import json
import re
import subprocess

def docker(*args):
    return subprocess.check_output(['/usr/bin/docker', *args], text=True, timeout=3, stderr=subprocess.DEVNULL)

def snapshot():
    counts = dict(api=0, worker=0, scheduler=0, video=0)
    names = docker('ps', '--format', '{{.Names}}').splitlines()
    for name in names:
        match = re.fullmatch(r'ikigen-cn-production-(api|worker|scheduler|video-tickets)(?:-blue|-green)?-\d+', name)
        if match:
            role = match[1]
            counts['video' if role == 'video-tickets' else role] += 1
    result = {'counts': counts}
    proxy = 'ikigen-prod-pgbouncer-pgbouncer-1'
    if proxy not in names:
        return result
    path = '/opt/ikigen/prod-pgbouncer/deploy/prod/pgbouncer.ini'
    fmt = '{{range .Mounts}}{{if eq .Destination "/etc/pgbouncer/pgbouncer.ini"}}{{.Source}}:{{.RW}}{{end}}{{end}}'
    if docker('inspect', '--format', fmt, proxy).strip() != path + ':false':
        return result
    with open(path, encoding='utf8') as file:
        section = ''
        for line in file:
            line = line.strip()
            if line.startswith('['):
                section = line
            if section == '[users]':
                match = re.fullmatch(r'ikigen_prod_(app|batch)\s*=\s*pool_size=(\d{1,5})\s+reserve_pool_size=(\d{1,5})', line)
                if match:
                    result[match[1]] = [int(match[2]), int(match[3])]
            if section == '[pgbouncer]':
                match = re.fullmatch(r'max_client_conn\s*=\s*(\d{1,6})', line)
                if match:
                    result['clients'] = int(match[1])
    return result

print(json.dumps(snapshot()))
