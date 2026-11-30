import argparse,hashlib,importlib.util,json,os,plistlib,sqlite3,stat,subprocess,tempfile,unittest
from pathlib import Path
from unittest.mock import patch

SCRIPT=Path(__file__).resolve().parents[1]/'scripts/upgrade.py'
spec=importlib.util.spec_from_file_location('collab_upgrade',SCRIPT)
upgrade=importlib.util.module_from_spec(spec);spec.loader.exec_module(upgrade)


class Upgrade(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.base=Path(self.tmp.name).resolve()
        self.root=self.base/'runtime';self.old=self.root/'releases/old';self.new=self.root/'releases/new'
        for release in (self.old,self.new):
            (release/'lib').mkdir(parents=True);(release/'cli.mjs').write_text('runtime')
            (release/'lib/service.mjs').write_text("maintenance:draining")
        self.root.joinpath('current').symlink_to(self.old)
        self.new.joinpath('install-receipt.json').write_text(json.dumps({'version':'new','files':{'cli.mjs':hashlib.sha256(b'runtime').hexdigest()}}))
        self.home=self.base/'state';self.home.mkdir()
        self.settings={'chatId':'oc_primary','chatIds':['oc_primary','oc_second'],'privateChatId':'oc_private','executionMode':'reviewed-autonomy'}
        self.registry={'version':1,'primary':'oc_primary','groups':{name:{'status':'active'} for name in ['oc_primary','oc_second','oc_third','oc_fourth']}}
        self.registry['groups']['oc_pending']={'status':'pending'}
        self.config=self.home/'config.json';self.groups=self.home/'groups.json'
        self.config.write_text(json.dumps(self.settings));self.config.chmod(0o600)
        self.groups.write_text(json.dumps(self.registry));self.groups.chmod(0o600)
        self.scopes=[Path('state.sqlite'),*[Path('groups')/name/'state.sqlite' for name in ['oc_second','oc_third','oc_fourth']],Path('private/state.sqlite')]
        for relative in self.scopes:
            path=self.home/relative;path.parent.mkdir(parents=True,exist_ok=True)
            with sqlite3.connect(path) as db:db.executescript('CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT);CREATE TABLE jobs(id TEXT PRIMARY KEY,state TEXT);CREATE TABLE outbox(id TEXT PRIMARY KEY,state TEXT);')
        self.label='ai.ikigen.agent-collab';self.plist=self.base/'Library/LaunchAgents'/f'{self.label}.plist';self.plist.parent.mkdir(parents=True)
        self.plist.write_bytes(plistlib.dumps({'ProgramArguments':['node',str(self.old/'cli.mjs')],'EnvironmentVariables':{'AGENT_COLLAB_HOME':str(self.home)}}));self.plist.chmod(0o600)
        self.pid=424242;self.nextpid=self.pid+1;self.program=self.old/'cli.mjs';self.loaded=True;self.living={self.pid}
        self.home.joinpath('service.lock').write_text(str(self.pid))
        self.calls=[];self.sleeps=0;self.when_sleep=None;self.when_stop=None;self.fail_new_bootstrap=False;self.delay_new_lock=False
        self.args=argparse.Namespace(root=self.root,state_dir=self.home,release=self.new,service_label=self.label,owner_autonomy=False)
        self.original_config=self.config.read_bytes();self.original_plist=self.plist.read_bytes()

    def tearDown(self):self.tmp.cleanup()

    def execute(self,relative,sql,params=()):
        with sqlite3.connect(self.home/relative,timeout=.01) as db:return db.execute(sql,params).fetchall()

    def kill(self,pid,signal):
        self.assertEqual(signal,0)
        if pid not in self.living:raise ProcessLookupError()

    def sleep(self,seconds):
        self.sleeps+=1
        if self.when_sleep:self.when_sleep(self.sleeps)

    def launch(self,argv,**kwargs):
        self.assertEqual(argv[0],'launchctl');action=argv[1];self.calls.append(action)
        code=0;output=''
        if action=='print':
            if self.loaded:output=f'program = {self.program}\n pid = {self.pid}\n'
            else:code=113
        elif action=='bootout':
            # A fresh writer must be able to enter every DB while launchd stops
            # the listener; holding BEGIN IMMEDIATE here deadlocks real shutdown.
            for relative in self.scopes:
                with sqlite3.connect(self.home/relative,timeout=.01) as db:db.execute('BEGIN IMMEDIATE');db.rollback()
            if self.when_stop:self.when_stop()
            self.loaded=False;self.living.discard(self.pid)
        elif action=='bootstrap':
            selected=Path(plistlib.loads(self.plist.read_bytes())['ProgramArguments'][1])
            if self.fail_new_bootstrap and selected==self.new/'cli.mjs':code=5
            else:
                self.program=selected;self.pid=self.nextpid;self.nextpid+=1;self.living.add(self.pid);self.loaded=True
                if self.delay_new_lock and selected==self.new/'cli.mjs':self.home.joinpath('service.lock').unlink()
                else:self.home.joinpath('service.lock').write_text(str(self.pid))
        else:self.fail('Unexpected launchctl operation: '+action)
        result=subprocess.CompletedProcess(argv,code,stdout=output,stderr='')
        if kwargs.get('check') and code:raise subprocess.CalledProcessError(code,argv)
        return result

    def run_upgrade(self):
        with patch.object(upgrade.Path,'home',return_value=self.base),patch.object(upgrade.subprocess,'run',side_effect=self.launch),patch.object(upgrade.os,'kill',side_effect=self.kill),patch.object(upgrade.time,'sleep',side_effect=self.sleep):
            upgrade.activate(self.args)

    def assert_markers_cleared(self):
        for relative in self.scopes:self.assertEqual(self.execute(relative,"SELECT value FROM meta WHERE key='maintenance:draining'"),[])

    def test_all_active_groups_and_private_wait_for_jobs_and_pending_deliveries_then_back_up(self):
        self.execute(self.scopes[3],"INSERT INTO jobs VALUES('work','running')")
        self.execute(self.scopes[4],"INSERT INTO outbox VALUES('notice','pending')")
        def advance(count):
            for relative in self.scopes:self.assertEqual(self.execute(relative,"SELECT value FROM meta WHERE key='maintenance:draining'"),[(str(os.getpid()),)])
            self.assertNotIn('bootout',self.calls)
            if count==1:self.execute(self.scopes[3],"UPDATE jobs SET state='done'")
            if count==2:self.execute(self.scopes[4],"UPDATE outbox SET state='sent'")
        self.when_sleep=advance;self.run_upgrade()
        self.assertEqual(self.sleeps,2);self.assertEqual(self.calls.count('bootout'),1)
        self.assertEqual((self.root/'current').resolve(),self.new);self.assertEqual(self.program,self.new/'cli.mjs')
        self.assertEqual(self.config.read_bytes(),self.original_config);self.assert_markers_cleared()
        status=json.loads((self.home/'maintenance-status.json').read_text());self.assertEqual(status['state'],'activated');self.assertEqual(status['scopes'],5)
        backup=Path(status['backup']);self.assertEqual(stat.S_IMODE(backup.stat().st_mode),0o700)
        for relative in [*self.scopes,Path('config.json'),Path('groups.json'),Path('service.plist')]:
            self.assertTrue((backup/relative).is_file());self.assertEqual(stat.S_IMODE((backup/relative).stat().st_mode),0o600)

    def test_legacy_single_group_without_registry_still_activates(self):
        self.config.write_text(json.dumps({'chatId':'oc_primary','executionMode':'reviewed-autonomy'}));self.groups.unlink();self.scopes=self.scopes[:1]
        self.run_upgrade();self.assert_markers_cleared()
        self.assertEqual(json.loads((self.home/'maintenance-status.json').read_text())['scopes'],1)
        self.assertEqual(json.loads(self.config.read_text())['executionMode'],'reviewed-autonomy')

    def test_new_pid_waits_for_delayed_lock_without_bootstrapping_a_duplicate_listener(self):
        self.delay_new_lock=True
        def finish_lock(count):
            self.assertTrue(self.loaded);self.assertEqual(self.program,self.new/'cli.mjs')
            self.home.joinpath('service.lock').write_text('' if count==1 else str(self.pid))
        self.when_sleep=finish_lock;self.run_upgrade()
        self.assertEqual(self.sleeps,2);self.assertEqual(self.calls.count('bootstrap'),1);self.assertEqual(self.calls.count('bootout'),1)
        self.assertEqual((self.root/'current').resolve(),self.new);self.assertEqual(self.config.read_bytes(),self.original_config)
        self.assertEqual(json.loads((self.home/'maintenance-status.json').read_text())['state'],'activated');self.assert_markers_cleared()

    def test_missing_active_scope_aborts_without_stopping_the_listener(self):
        self.home.joinpath(self.scopes[-1]).unlink()
        with self.assertRaisesRegex(RuntimeError,'scope database missing'):self.run_upgrade()
        self.assertNotIn('bootout',self.calls);self.assertEqual((self.root/'current').resolve(),self.old)

    def test_competing_marker_is_preserved_while_only_owned_markers_are_cleared(self):
        self.execute(self.scopes[-1],"INSERT INTO meta VALUES('maintenance:draining','other-worker')")
        with self.assertRaisesRegex(RuntimeError,'Another maintenance'):self.run_upgrade()
        for relative in self.scopes[:-1]:self.assertEqual(self.execute(relative,"SELECT value FROM meta WHERE key='maintenance:draining'"),[])
        self.assertEqual(self.execute(self.scopes[-1],"SELECT value FROM meta WHERE key='maintenance:draining'"),[('other-worker',)])
        self.assertNotIn('bootout',self.calls)

    def test_configuration_registry_or_service_pid_change_during_wait_aborts_without_interruption(self):
        for changed in ['config','registry','pid']:
            with self.subTest(changed=changed):
                self.execute(self.scopes[2],"INSERT OR REPLACE INTO jobs VALUES('busy','running')")
                original_registry=self.groups.read_bytes()
                def change(count):
                    if changed=='config':self.config.write_text(json.dumps({**self.settings,'model':'new-owner-choice'}))
                    elif changed=='registry':self.groups.write_text(json.dumps({**self.registry,'updated':True}))
                    else:self.home.joinpath('service.lock').write_text(str(self.pid+100))
                self.when_sleep=change
                with self.assertRaisesRegex(RuntimeError,'changed while draining'):self.run_upgrade()
                self.assertNotIn('bootout',self.calls);self.assert_markers_cleared()
                if changed=='config':self.assertEqual(json.loads(self.config.read_text())['model'],'new-owner-choice')
                self.config.write_bytes(self.original_config);self.groups.write_bytes(original_registry);self.home.joinpath('service.lock').write_text(str(self.pid))

    def test_delivery_queued_during_stop_rolls_back_to_old_listener_without_losing_it(self):
        self.when_stop=lambda:self.execute(self.scopes[4],"INSERT INTO outbox VALUES('late-notice','pending')")
        with self.assertRaisesRegex(RuntimeError,'changed during service stop'):self.run_upgrade()
        self.assertEqual(self.program,self.old/'cli.mjs');self.assertTrue(self.loaded)
        self.assertEqual(self.execute(self.scopes[4],"SELECT state FROM outbox WHERE id='late-notice'"),[('pending',)])
        self.assertEqual((self.root/'current').resolve(),self.old);self.assertEqual(self.config.read_bytes(),self.original_config);self.assert_markers_cleared()

    def test_failed_activation_rolls_back_plist_selection_and_explicit_mode_change(self):
        self.fail_new_bootstrap=True;self.args.owner_autonomy=True
        with self.assertRaises(subprocess.CalledProcessError):self.run_upgrade()
        self.assertEqual((self.root/'current').resolve(),self.old);self.assertEqual(self.plist.read_bytes(),self.original_plist)
        self.assertEqual(self.config.read_bytes(),self.original_config);self.assertEqual(self.program,self.old/'cli.mjs');self.assertTrue(self.loaded)
        self.assert_markers_cleared();self.assertEqual(json.loads((self.home/'maintenance-status.json').read_text())['state'],'failed')

    def test_receipt_or_drain_support_failure_preserves_the_active_service(self):
        self.new.joinpath('cli.mjs').write_text('tampered')
        with self.assertRaisesRegex(RuntimeError,'receipt mismatch'):self.run_upgrade()
        self.new.joinpath('cli.mjs').write_text('runtime');self.old.joinpath('lib/service.mjs').write_text('unsupported')
        with self.assertRaisesRegex(RuntimeError,'lacks drain support'):self.run_upgrade()
        self.assertEqual(self.calls,[]);self.assertEqual((self.root/'current').resolve(),self.old);self.assert_markers_cleared()

    def test_lost_drain_ownership_aborts_without_removing_the_replacement_marker(self):
        self.execute(self.scopes[3],"INSERT INTO jobs VALUES('busy','running')")
        self.when_sleep=lambda count:self.execute(self.scopes[-1],"UPDATE meta SET value='replacement-worker' WHERE key='maintenance:draining'")
        with self.assertRaisesRegex(RuntimeError,'Maintenance ownership changed'):self.run_upgrade()
        self.assertNotIn('bootout',self.calls)
        for relative in self.scopes[:-1]:self.assertEqual(self.execute(relative,"SELECT value FROM meta WHERE key='maintenance:draining'"),[])
        self.assertEqual(self.execute(self.scopes[-1],"SELECT value FROM meta WHERE key='maintenance:draining'"),[('replacement-worker',)])


if __name__=='__main__':unittest.main()
