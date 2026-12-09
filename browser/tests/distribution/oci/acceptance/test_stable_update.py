import importlib.util
from pathlib import Path
import tarfile
import io
import hashlib
import json
import shutil
import subprocess
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

module = importlib.util.spec_from_file_location('stable_update', Path(__file__).resolve().parents[1]/'stable-update.py')
u = importlib.util.module_from_spec(module)
module.loader.exec_module(u)


class StableUpdates(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        paths = {'BASE': self.base, 'DEPLOY': self.base/'deploy', 'STATE': self.base/'state', 'INBOX':self.base/'state/inbox', 'JOURNAL':self.base/'state/journal', 'APPLIED':self.base/'state/applied', 'QUARANTINED':self.base/'state/failed', 'SCHEMA':self.base/'state/schema', 'HISTORY':self.base/'state/history', 'ERROR':self.base/'state/error'}
        paths.update({'RETRY':self.base/'state/retry','ROUTES':self.base/'etc/relay.json','RELAY_NETWORK':self.base/'etc/systemd/70-wesnoth-official-series.conf'})
        p = patch.multiple(u, **paths); p.start(); self.addCleanup(p.stop)
        u.INBOX.mkdir(parents=True); (u.BASE/'releases').mkdir()
        self.old = u.BASE/'releases/wesnoth-web-1.18.8-aaaaaaaabbbb'; self.old.mkdir(); (u.BASE/'current').symlink_to(self.old)
        self.archive = u.INBOX/'wesnoth-web-1.18.8-0123456789ab.tar.gz'; self.new = u.BASE/'releases'/self.archive.name.removesuffix('.tar.gz')

    def tar(self, files=None):
        full = '0123456789ab'+'c'*28
        contents={f'site/{x}':b'x' for x in ('wesnoth.wasm','index.html','wesnoth.js','wesnoth.data','wesnoth.data.js','credits.html')}
        contents['build/build-manifest.json']=json.dumps({'source_commit':full,'variant':'stable'}).encode()
        if files: contents.update(files)
        sums=''.join(f'{hashlib.sha256(data).hexdigest()}  {name}\n' for name,data in contents.items()); contents['SHA256SUMS']=sums.encode()
        with tarfile.open(self.archive,'w:gz') as tar:
            for name,data in contents.items():
                info=tarfile.TarInfo(self.new.name+'/'+name); info.size=len(data); tar.addfile(info,io.BytesIO(data))
        return {'archive':self.archive.name,'generation':1,'sha256':u.digest(self.archive)}

    def test_verify_archive_and_reuse(self):
        item=self.tar(); self.assertEqual(u.stage(item),self.new); self.assertEqual(u.stage(item),self.new); self.assertEqual((self.new/'site/index.html').read_bytes(),b'x')

    @unittest.skipUnless(shutil.which('brotli'), 'requires the Brotli CLI')
    def test_precompress_verifies_payloads_and_pins_both_releases(self):
        self.new.mkdir()
        for release in (self.old, self.new):
            site = release/'site'
            site.mkdir()
            for filename in u.COMPRESSIBLE:
                (site/filename).write_bytes((release.name + filename).encode()*1000)
        u.pin_assets(self.old)
        for release in (self.old, self.new):
            u.precompress_assets(release)
            u.precompress_assets(release)
        u.pin_assets(self.new, self.old)
        for release in (self.old, self.new):
            pin = self.new/'site'/('assets-'+release.name[-12:])
            self.assertEqual(json.loads((pin/'brotli-sizes.json').read_bytes()),
                             {name: (pin/(name+'.br')).stat().st_size for name in u.COMPRESSIBLE})
            for filename in u.COMPRESSIBLE:
                sidecar = pin/(filename+'.br')
                self.assertTrue(sidecar.samefile(release/'site'/sidecar.name))
                decoded = subprocess.check_output(['brotli', '-dc', sidecar])
                self.assertEqual(decoded, (pin/filename).read_bytes())

    def test_reject_unexpected_site_or_escape(self):
        for files in ({'site/secret':b'x'},{'../escape': b'x'}):
            with self.subTest(files=files), self.assertRaises(ValueError):u.stage(self.tar(files))
            self.assertFalse(self.new.exists()); self.assertFalse((self.base/'escape').exists())

    def test_music_filename_must_match_its_content_hash(self):
        content = b'encoded soundtrack'
        digest = hashlib.sha256(content).hexdigest()
        name = f'site/music/{digest}.ogg'
        with self.assertRaisesRegex(ValueError, 'Wrong site inventory'):
            u.stage(self.tar({name: b'different content'}))
        directory = u.stage(self.tar({name: content}))
        self.assertEqual((directory / name).read_bytes(), content)

    def test_progress_is_best_effort_and_cleared_on_reopen(self):
        txn = {'mode': '--client-only', 'closure': 'live', 'closedAt': 10}
        path = self.base / 'progress.json'
        with patch.object(u, 'PROGRESS', path):
            u.show_progress(txn, 'switching', [[1, 3]])
            self.assertEqual(u.read(path)['samples'], [[1, 3]])
            self.assertEqual(path.stat().st_mode & 0o777, 0o640)
            u.show_progress(txn, 'rollback')
            self.assertEqual(u.read(path)['stage'], 'rollback')
            u.show_progress(txn, None)
            self.assertFalse(path.exists())
            with patch.object(u, 'write', side_effect=OSError('read-only')), patch.object(u.sys, 'stderr', new=io.StringIO()):
                u.show_progress(txn, 'checking')

    def test_invalid_checkpoint(self):
        for modify in ({'generation':True},{'archive':'../abc.tar.gz'},{'sha256':'a'*63},{'extra':1}):
            with self.subTest(modify=modify),self.assertRaises(ValueError):u.candidate({**self.tar(),**modify})

    def test_publish_idempotence_and_active_pending_semver_floor(self):
        item=self.tar();u.write(u.INBOX/'latest.json',{**item,'generation':10})
        def push(name,gen):
            u.publish(SimpleNamespace(archive=self.base/name,sha256=item['sha256'],generation=gen))
        push(self.archive.name,1);self.assertEqual(u.read(u.INBOX/'latest.json')['generation'],10)
        with self.assertRaisesRegex(ValueError,'stable game version'):push('wesnoth-web-1.18.7-0123456789ab.tar.gz',99)
        u.write(u.INBOX/'latest.json',{**item,'archive':'wesnoth-web-1.20.0-0123456789ab.tar.gz'})
        with self.assertRaisesRegex(ValueError,'stable game version'):push(self.archive.name,99)

    def test_busy_or_late_connection_no_switch(self):
        item=self.tar(); u.write(u.INBOX/'latest.json',item)
        for close_ok in (False,True):
            with patch.object(u,'control',return_value=close_ok) as ctl, patch.object(u,'backend_connections',return_value=True), patch.object(u,'activate') as activation:
                u.switch_if_idle(item,self.new,self.old,'full'); activation.assert_not_called(); self.assertFalse(u.JOURNAL.exists()); self.assertFalse(u.APPLIED.exists()); self.assertEqual(ctl.call_count,2 if close_ok else 1)

    def test_rollback_before_reopen_and_quarantine(self):
        self.new.joinpath('site').mkdir(parents=True)
        self.new.joinpath('site/wesnoth.wasm').write_bytes(b'new')
        item=self.tar(); u.write(u.INBOX/'latest.json',item); calls=[]
        def activate(name, mode):
            calls.append(('activate', name));
            if name==self.new.name: raise RuntimeError('health')
        def control(path,method): calls.append(('control',path)); return True
        with patch.object(u,'control',side_effect=control),patch.object(u,'backend_connections',return_value=False),patch.object(u,'activate',side_effect=activate),patch.object(u,'prepare',return_value='full'),patch.object(u,'require_space'):
            with self.assertRaises(RuntimeError): u.switch_if_idle(item,self.new,self.old,'full')
        self.assertEqual(calls,[('control','close-if-idle'),('activate',self.new.name),('activate',self.old.name),('control','open')]); self.assertFalse(u.JOURNAL.exists()); self.assertEqual(u.read(u.QUARANTINED),item)

    def test_recover_crash_after_commit_preserves_new_release(self):
        item=self.tar();u.write(u.JOURNAL,{'phase':'committed','candidate':item,'previous':self.old.name,'mode':'full'})
        with patch.object(u,'control') as ctl,patch.object(u,'activate') as activation,patch.object(u,'storage_schema',return_value=22): u.recover()
        activation.assert_not_called();ctl.assert_called_once_with('open','POST');self.assertEqual(u.read(u.APPLIED),item)

    def test_incompatible_legacy_storage_is_rejected(self):
        directory=u.stage(self.tar()); u.write(u.SCHEMA,22)
        with self.assertRaisesRegex(ValueError,'schema 22'):u.verify_storage(directory)
        (directory/'site/index.html').write_text('IDBFS.DB_VERSION = Math.max(22, IDBFS.DB_VERSION);')
        u.verify_storage(directory)

    def test_full_build_waits_and_aborts_if_superseded(self):
        item=self.tar(); u.write(u.INBOX/'latest.json',item); calls=[]
        def control(name,method):
            calls.append(name)
            return True
        def build(*args):
            calls.append('build')
            u.write(u.INBOX/'latest.json',{**item,'generation':2})
        with patch.object(u,'control',side_effect=control),patch.object(u,'backend_connections',return_value=False),patch.object(u,'prepare',side_effect=build),patch.object(u,'activate') as activate,patch.object(u,'require_space'):
            u.switch_if_idle(item,self.new,self.old,'full')
        self.assertEqual(calls,['close-if-idle','build','open']);activate.assert_not_called()

    def test_prune_preserves_current_previous_fallback_and_manual_releases(self):
        def create(label):
            d=u.BASE/'releases'/('wesnoth-web-1.18.8-'+label*12);d.mkdir()
            (d/'.created-by-stable-updater').touch(); (d/'.update-source.json').touch()
            return d
        prior=create('b');fallback=create('c');stale=create('d');manual=create('e')
        (manual/'.created-by-stable-updater').unlink()
        u.write(u.SCHEMA,22);u.write(u.HISTORY,[{'name':self.old.name,'schema':22},{'name':prior.name,'schema':21},{'name':fallback.name,'schema':22},{'name':stale.name,'schema':22}])
        with patch.object(u.subprocess,'run',return_value=type('Result',(),{'returncode':1})()):u.prune()
        self.assertTrue(all(p.is_dir() for p in [self.old,prior,fallback,manual]));self.assertFalse(stale.exists())

    def test_series_config_only_adds_verified_pairs(self):
        custom={'name':'friends.example','port':15100,'connectHost':'10.1.0.2'}
        config={'origin':'https://game.example','port':8041,'routes':[custom,{'name':u.OFFICIAL_MP,'port':15000}]}
        ips={u.OFFICIAL_MP:'95.217.86.148',u.OFFICIAL_ADDONS:'95.217.86.149'}
        new=u.series_config(config,14997,15020,ips)
        self.assertEqual(new['routes'][0],custom)
        self.assertEqual(new['routes'][1:],[
            {'name':u.OFFICIAL_MP,'port':15000,'connectHost':ips[u.OFFICIAL_MP]},
            {'name':u.OFFICIAL_MP,'port':14997,'connectHost':ips[u.OFFICIAL_MP]},
            {'name':u.OFFICIAL_ADDONS,'port':15020,'connectHost':ips[u.OFFICIAL_ADDONS]}])
        self.assertEqual(len(config['routes']),2)
        config['routes'][1]['connectHost']='override.example'
        with self.assertRaisesRegex(ValueError,'operator override'):u.series_config(config,14997,15020,ips)
        with self.assertRaises(ValueError):u.series_config(config,22,15020,ips)

    def test_series_network_restore_precedes_rollback_and_reopening(self):
        original='{\"routes\":[]}\\n'; u.ROUTES.parent.mkdir(parents=True);u.ROUTES.write_text(original)
        plan={'original':original,'config':{'routes':[{'name':u.OFFICIAL_MP,'port':14997}]},'oldNetwork':None,'network':'[Service]\\nIPAddressAllow=95.217.86.148/32\\n'}
        item=self.tar();u.write(u.JOURNAL,{'phase':'switching','candidate':item,'previous':self.old.name,'mode':'full','series':plan})
        with patch.object(u,'run') as run:
            u.set_series(plan,False)
            self.assertEqual(u.read(u.ROUTES),plan['config']);self.assertTrue(u.RELAY_NETWORK.is_file())
            with patch.object(u,'activate') as activate,patch.object(u,'control') as ctl:u.recover()
            self.assertEqual(run.call_count,2);activate.assert_called_once_with(self.old.name,'full');ctl.assert_called_once_with('open','POST')
        self.assertEqual(u.ROUTES.read_text(),original);self.assertFalse(u.RELAY_NETWORK.exists());self.assertEqual(u.read(u.RETRY)['candidate'],item);self.assertFalse(u.QUARANTINED.exists())

    def test_cold_build_failure_reopens_and_schedules_retry(self):
        item=self.tar();u.write(u.INBOX/'latest.json',item)
        with patch.object(u,'control',return_value=True) as ctl, patch.object(u,'backend_connections',return_value=False), patch.object(u,'require_space'),patch.object(u,'prepare',side_effect=TimeoutError('build')):
            with self.assertRaises(TimeoutError):u.switch_if_idle(item,self.new,self.old,'full')
        self.assertEqual(ctl.call_args.args,('open','POST'));self.assertFalse(u.QUARANTINED.exists());self.assertEqual(u.read(u.RETRY)['attempts'],1)

    def test_busy_grace_and_untracked_stock_prevent_heavy_staging(self):
        item=self.tar();u.write(u.INBOX/'latest.json',item)
        for active,grace,stock in [(1,0,False),(0,5000,False),(0,0,True)]:
            with self.subTest(active=active,grace=grace,stock=stock),patch.object(u,'control',return_value={'phase':'open','active':active,'graceRemainingMs':grace}),patch.object(u,'backend_connections',return_value=stock),patch.object(u,'stage') as stage,patch.object(u,'prepare') as prepare:
                u.tick()
                stage.assert_not_called();prepare.assert_not_called()


    def test_live_switch_pins_both_versions_and_never_closes_admission(self):
        item = self.tar()
        u.stage(item)
        self.old.joinpath('site').mkdir()
        self.old.joinpath('site/wesnoth.wasm').write_bytes(b'old')
        u.pin_assets(self.old)
        u.write(u.INBOX/'latest.json', item)

        def activate(name, mode):
            self.assertEqual((name, mode), (self.new.name, '--client-only'))
            current = u.BASE/'current'
            current.unlink()
            current.symlink_to(self.new)

        census = {'phase': 'open', 'active': 2, 'graceRemainingMs': 0, 'releasePinning': True}
        with patch.object(u, 'control', return_value=census) as control, \
                patch.object(u, 'same_server_and_relay', return_value=True), \
                patch.object(u, 'storage_schema', return_value=22), \
                patch.object(u, 'prepare'), patch.object(u, 'activate', side_effect=activate):
            u.tick()
        self.assertEqual(u.read(u.APPLIED), item)
        self.assertTrue(all(call.args == ('status', 'GET') for call in control.call_args_list))
        for release in (self.old, self.new):
            self.assertEqual((release/'site/assets-aaaaaaaabbbb/wesnoth.wasm').read_bytes(), b'old')
            self.assertEqual((release/'site/assets-0123456789ab/wesnoth.wasm').read_bytes(), b'x')


if __name__ == '__main__':
    unittest.main()
