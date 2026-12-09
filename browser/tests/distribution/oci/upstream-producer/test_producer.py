from contextlib import ExitStack
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import stage
import watch


class ProducerTests(unittest.TestCase):
    def data(self):
        base='a'*40;tag='1.18.8';obj='b'*40
        return {'https://www.wesnoth.org/':'<div id="dev" data-version="1.19.30"></div><div data-recommended id="stable" data-version="1.18.8"></div>',
            watch.ORIGIN+'ref/tags/'+tag:json.dumps({'ref':'refs/tags/'+tag,'object':{'type':'tag','sha':obj}}),
            watch.ORIGIN+'tags/'+obj:json.dumps({'tag':tag,'sha':obj,'object':{'type':'commit','sha':base}}),
            'https://raw.githubusercontent.com/wesnoth/wesnoth/'+base+'/src/wesconfig.h':'#define VERSION "'+tag+'"\n'}
    def test_discovery(self):
        data=self.data(); self.assertEqual(watch.discover(data.__getitem__),('1.18.8','a'*40)); data[next(k for k in data if 'raw.githubusercontent' in k)]='#define VERSION "1.19.30"'; self.assertRaises(ValueError,watch.discover,data.__getitem__)
    def test_same_version_no_work(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(watch,'STATE',Path(temp)),patch.object(watch,'discover',return_value=('1.18.8','a'*40)),patch.object(watch,'release',return_value=(Path('current'),'1.18.8',{'base_commit':'a'*40})),patch.object(watch,'idle',side_effect=AssertionError('No build probe allowed')):
            watch.tick();self.assertEqual(watch.read(Path(temp)/'status.json')['outcome'],'current');(Path(temp)/'upstream-tags.json').write_text('{"1.18.8":"changed"}');self.assertRaises(ValueError,watch.tick)
    def test_candidate_gates(self):
        # A later stable series is automatically eligible. All safety decisions come from observable state.
        with tempfile.TemporaryDirectory() as directory, ExitStack() as control:
            state=Path(directory); (state/'work').mkdir(); live=state/'current'; live.mkdir(); (live/'source').mkdir()
            patch_file=live/'source/browser-backport.patch'; patch_file.write_bytes(b''); import hashlib
            (live/'SHA256SUMS').write_text(hashlib.sha256(b'').hexdigest()+'  source/browser-backport.patch\n')
            manifest={'base_commit':'a'*40,'source_commit':'c'*40}; base='b'*40
            for attr,val in [('STATE',state),('POINTER',state/'latest.json')]:control.enter_context(patch.object(watch,attr,val))
            control.enter_context(patch.object(watch,'release',return_value=(live,'1.18.8',manifest)))
            control.enter_context(patch.object(watch,'discover',return_value=('1.20.0',base)))
            idle=control.enter_context(patch.object(watch,'idle',return_value=False))
            images=control.enter_context(patch.object(watch,'image')); worker=control.enter_context(patch.object(watch,'isolated'))
            shell=control.enter_context(patch.object(watch.subprocess,'run'));control.enter_context(patch.object(watch.shutil,'disk_usage',return_value=type('Disk',(),{'free':22*watch.GIB})()))
            watch.tick();self.assertEqual(watch.read(state/'status.json')['outcome'],'deferred-players-or-memory'); images.assert_not_called()
            idle.return_value=True;watch.save(watch.POINTER,{'archive':'wesnoth-web-1.20.0-'+'d'*12+'.tar.gz'})
            watch.tick();self.assertEqual(watch.read(state/'status.json')['outcome'],'publisher-has-candidate');images.assert_not_called()
            watch.POINTER.unlink();worker.side_effect=[None,RuntimeError('Replay mismatch')]
            with self.assertRaisesRegex(RuntimeError,'Replay mismatch'):watch.tick()
            self.assertEqual([c.args[1] for c in worker.call_args_list],['build.sh','verify.sh']);self.assertEqual(shell.call_count,1)
            self.assertEqual(shell.call_args.args[0],[watch.INSTALL/'build-network.sh']);self.assertFalse((state/'published.json').exists())

    def test_image_store(self):
        actual='registry/sdk@sha256:000'; digest='sha256:000'; arch='sha256:111'; config='sha256:222'
        for active,indexed in [(config,False),(digest,False),(digest,True),(arch,True)]:
            responses=[active+' arm64'];
            if active!=config:
                if indexed:responses.append(json.dumps({'manifests':[{'platform':{'os':'linux','architecture':'arm64'},'digest':arch}]}))
                responses.append(json.dumps({'config':{'digest':config}}))
            with patch.object(watch.subprocess,'run',return_value=type('Command',(),{'returncode':0})()),patch.object(watch,'out',side_effect=responses):watch.image(actual,config)

    def test_deterministic_rebase_and_conflict(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);up=root/'up';up.mkdir();git=lambda *args:stage.git(up,*args);git('init','-q');git('config','user.name','Fixture');git('config','user.email','fixture@localhost');(up/'src').mkdir();(up/'src/wesconfig.h').write_text('#define VERSION "1.18.9"\n');(up/'port.txt').write_text('one\n');git('add','.');git('commit','-qm','base');git('tag','1.18.9');sha=git('rev-parse','HEAD');(up/'port.txt').write_text('two\n');difference=root/'up.patch';difference.write_text(git('diff')+'\n');one=stage.stage(root/'candidate',str(up),'1.18.9',sha,str(difference));two=stage.stage(root/'candidate',str(up),'1.18.9',sha,str(difference));self.assertEqual(one,two);difference.write_text(difference.read_text().replace('-one','-does-not-match'));self.assertRaises(subprocess.CalledProcessError,stage.stage,root/'candidate',str(up),'1.18.9',sha,str(difference))


if __name__=='__main__': unittest.main()
