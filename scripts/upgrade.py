#!/usr/bin/env python3
"""Drain every configured scope before activating an installed local release."""
import argparse,hashlib,json,os,plistlib,re,sqlite3,subprocess,time
from pathlib import Path


def scope_paths(home,config,registry_bytes):
    """Match GroupRegistry/databasePath and the separately bound private inbox."""
    valid=lambda chat:isinstance(chat,str) and re.fullmatch(r'oc_[a-zA-Z0-9_-]+',chat)
    primary=config.get('chatId')
    if not valid(primary):raise RuntimeError('Invalid primary chat')
    seeds=config.get('chatIds',[primary])
    if not isinstance(seeds,list) or not seeds or primary not in seeds or not all(map(valid,seeds)):
        raise RuntimeError('Invalid configured groups')
    if registry_bytes is not None:
        registry=json.loads(registry_bytes);groups=registry.get('groups')
        if registry.get('version')!=1 or registry.get('primary')!=primary or not isinstance(groups,dict):
            raise RuntimeError('Invalid group registry')
        if any(not valid(chat) or not isinstance(entry,dict) or entry.get('status') not in ('active','pending','denied','purging') for chat,entry in groups.items()):
            raise RuntimeError('Invalid group registry entry')
        chats=[chat for chat,entry in groups.items() if entry['status']=='active']
    else:chats=seeds
    paths=[Path('state.sqlite') if chat==primary else Path('groups')/chat/'state.sqlite' for chat in chats]
    if config.get('privateChatId'):
        if not valid(config['privateChatId']):raise RuntimeError('Invalid private chat')
        paths.append(Path('private/state.sqlite'))
    for relative in paths:
        path=home/relative
        if not path.is_file() or not path.resolve().is_relative_to(home):raise RuntimeError('Configured scope database missing or outside state directory')
    return list(dict.fromkeys(paths))


def activate(args):
    root=args.root.resolve();release=args.release.resolve();home=args.state_dir.resolve();label=args.service_label
    if not label.startswith('ai.ikigen.agent-collab') or '/' in label:raise RuntimeError('Invalid service label')
    if release.parent!=root/'releases':raise RuntimeError('Release outside managed root')
    receipt=json.loads((release/'install-receipt.json').read_text())
    for name,digest in receipt['files'].items():
        path=release/name
        if not path.resolve().is_relative_to(release) or hashlib.sha256(path.read_bytes()).hexdigest()!=digest:
            raise RuntimeError('Release receipt mismatch')
    plist=Path.home()/'Library/LaunchAgents'/f'{label}.plist';oldplist=plist.read_bytes();definition=plistlib.loads(oldplist)
    oldprogram=Path(definition['ProgramArguments'][1]);oldcli=oldprogram.resolve()
    if oldcli.parent.parent!=root/'releases':raise RuntimeError('Service belongs to another installation')
    if Path(definition.get('EnvironmentVariables',{}).get('AGENT_COLLAB_HOME',str(Path.home()/'.agent-collab'))).resolve()!=home:
        raise RuntimeError('Service state identity mismatch')
    previous=os.readlink(root/'current')
    if (root/'current').resolve()!=oldcli.parent:raise RuntimeError('Current release and service selection disagree')
    if 'maintenance:draining' not in (oldcli.parent/'lib/service.mjs').read_text():
        raise RuntimeError('Active runtime lacks drain support; no process interrupted')
    config=home/'config.json';oldconfig=config.read_bytes();settings=json.loads(oldconfig)
    registry=home/'groups.json';oldregistry=registry.read_bytes() if registry.exists() else None
    paths=scope_paths(home,settings,oldregistry)
    domain=f'gui/{os.getuid()}';service=f'{domain}/{label}';owner=str(os.getpid())
    status=home/'maintenance-status.json';connections=[];temporary=[];stopped=False;selection_changed=False;plist_changed=False;config_changed=False

    def write_private(path,body):
        fd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
        with os.fdopen(fd,'wb') as stream:stream.write(body)

    def replace_private(path,body):
        staging=path.with_name(path.name+'.upgrade-'+owner+'.next')
        write_private(staging,body);temporary.append(staging);os.replace(staging,path)

    def select(target):
        staging=root/('current.upgrade-'+owner+'.next')
        staging.symlink_to(target);temporary.append(staging);os.replace(staging,root/'current')

    def record(state,**fields):
        replace_private(status,(json.dumps({'state':state,'version':receipt['version'],**fields},ensure_ascii=False)+'\n').encode())

    def launch_status():return subprocess.run(['launchctl','print',service],capture_output=True,text=True)

    def alive(pid):
        try:os.kill(pid,0);return True
        except ProcessLookupError:return False

    def identity(pid,cli):
        current=launch_status()
        # launchd reports a new PID before the listener has created its lock.
        # Treat missing or partially written lock contents as not ready yet;
        # the activation loop retains its existing bounded wait budget.
        try:lockpid=int((home/'service.lock').read_text())
        except (FileNotFoundError,ValueError):return False
        return current.returncode==0 and bool(re.search(r'\bpid = '+str(pid)+r'\b',current.stdout)) and str(cli) in current.stdout \
            and lockpid==pid and alive(pid)

    def unchanged():
        return config.read_bytes()==oldconfig and (registry.read_bytes() if registry.exists() else None)==oldregistry \
            and plist.read_bytes()==oldplist and os.readlink(root/'current')==previous

    def idle():
        busy=False
        for _,db in connections:
            if db.execute("SELECT value FROM meta WHERE key='maintenance:draining'").fetchone()!=(owner,):
                raise RuntimeError('Maintenance ownership changed while draining')
            busy=bool(db.execute("SELECT 1 FROM jobs WHERE state='running' UNION ALL SELECT 1 FROM outbox WHERE state='pending' LIMIT 1").fetchone()) or busy
        return not busy

    oldpid=int((home/'service.lock').read_text())
    if oldpid<=0 or not identity(oldpid,oldprogram):raise RuntimeError('Active service PID identity mismatch')
    try:
        for relative in paths:
            db=sqlite3.connect(home/relative,timeout=5,isolation_level=None);connections.append((relative,db))
            # Each insertion commits immediately. Never hold a SQLite writer
            # lock while waiting for another scope, delivery or service exit.
            if db.execute("SELECT value FROM meta WHERE key='maintenance:draining'").fetchone():
                raise RuntimeError('Another maintenance request exists; inspect it')
            db.execute("INSERT INTO meta VALUES('maintenance:draining',?)",(owner,))
        record('waiting-for-idle',scopes=len(connections))
        for _ in range(1800):
            if not unchanged() or not identity(oldpid,oldprogram):raise RuntimeError('Configuration or service identity changed while draining')
            if idle():break
            time.sleep(1)
        else:raise RuntimeError('Still active after 30 minutes; no process interrupted')
        if not unchanged() or not identity(oldpid,oldprogram) or not idle():raise RuntimeError('Drain state changed before service stop')
        stopped=True;subprocess.run(['launchctl','bootout',service],check=True,capture_output=True)
        for _ in range(100):
            if not alive(oldpid):break
            time.sleep(.1)
        else:raise RuntimeError('Old service did not exit; not activating')
        # An incoming message may have queued an outbox row just before bootout.
        # Preserve it and restore the old listener rather than switch mid-send.
        if not unchanged() or not idle():raise RuntimeError('Drain state changed during service stop')
        backup=home/('upgrade-backup-'+str(time.time_ns()));backup.mkdir(mode=0o700)
        write_private(backup/'service.plist',oldplist);write_private(backup/'config.json',oldconfig)
        if oldregistry is not None:write_private(backup/'groups.json',oldregistry)
        for relative,db in connections:
            destination=backup/relative;destination.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
            write_private(destination,b'');saved=sqlite3.connect(destination)
            try:db.backup(saved)
            finally:saved.close()
        definition['ProgramArguments'][1]=str(release/'cli.mjs')
        replace_private(plist,plistlib.dumps(definition));plist_changed=True
        select(release);selection_changed=True
        if args.owner_autonomy:
            updated={**settings,'executionMode':'owner-autonomy'}
            replace_private(config,(json.dumps(updated,ensure_ascii=False,indent=2)+'\n').encode());config_changed=True
        subprocess.run(['launchctl','bootstrap',domain,str(plist)],check=True,capture_output=True)
        for _ in range(100):
            current=launch_status();match=re.search(r'\bpid = (\d+)\b',current.stdout)
            if current.returncode==0 and match:
                newpid=int(match.group(1))
                if newpid!=oldpid and identity(newpid,release/'cli.mjs'):break
            time.sleep(.1)
        else:raise RuntimeError('New service PID or runtime selection not verified')
        record('activated',previous=previous,backup=str(backup),ownerAutonomy=args.owner_autonomy,scopes=len(connections))
    except Exception as error:
        record('failed',error=type(error).__name__+': '+str(error))
        if selection_changed or plist_changed or config_changed:
            # Stop an activated listener before restoring its immutable release.
            current=launch_status()
            if current.returncode==0:
                match=re.search(r'\bpid = (\d+)\b',current.stdout)
                if str(release/'cli.mjs') not in current.stdout or not match:
                    raise RuntimeError('Unverified listener preserved; rollback needs reconciliation') from error
                subprocess.run(['launchctl','bootout',service],check=True,capture_output=True)
                if match:
                    for _ in range(100):
                        if not alive(int(match.group(1))):break
                        time.sleep(.1)
                    else:raise RuntimeError('New listener did not exit; rollback selection preserved') from error
            if plist_changed:replace_private(plist,oldplist)
            if config_changed:replace_private(config,oldconfig)
            if selection_changed:select(previous)
        if stopped and launch_status().returncode!=0:
            if alive(oldpid):raise RuntimeError('Old listener still alive; not starting a duplicate') from error
            subprocess.run(['launchctl','bootstrap',domain,str(plist)],check=True,capture_output=True)
        raise
    finally:
        for _,db in connections:
            try:db.execute("DELETE FROM meta WHERE key='maintenance:draining' AND value=?",(owner,))
            finally:db.close()
        for path in temporary:
            if path.exists() or path.is_symlink():path.unlink()


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--root',type=Path,required=True);parser.add_argument('--state-dir',type=Path,required=True)
    parser.add_argument('--service-label',required=True);parser.add_argument('--release',type=Path,required=True)
    parser.add_argument('--owner-autonomy',action='store_true')
    activate(parser.parse_args())
