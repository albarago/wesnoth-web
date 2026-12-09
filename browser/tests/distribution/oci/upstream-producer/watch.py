#!/usr/bin/env python3
"""Discover an official stable tag, then build and verify it privately before publishing."""
import argparse
import fcntl
import hashlib
from datetime import datetime, timezone
from html.parser import HTMLParser
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
from urllib.request import Request, urlopen

ROOT = Path('/opt/wesnoth'); INSTALL = ROOT/'producer'; STATE = Path('/var/lib/wesnoth-producer')
SDK = 'emscripten/emsdk@sha256:4e332f7343b6f66320bf72f7ecc01a3d9f3866721a13b0e5c7b96505d6ab148a'
BROWSER = 'mcr.microsoft.com/playwright@sha256:56be08aca06bf736a928da2e3235a3b63ef71ee97313beb18c6019fea791aba4'
SDK_ID = 'sha256:2201eb584927360c99d163b27f2f23b8821cdd46fc22be8332c1fa63a49416d6'
BROWSER_ID = 'sha256:9136e3eed8fcfb9b5cc675b53efe44ffd2e4789bd5fb73f417ab441c8e87571d'
ORIGIN = 'https://api.github.com/repos/wesnoth/wesnoth/git/'
VERSION = re.compile(r'(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)')
RELEASE = re.compile(r'wesnoth-web-('+VERSION.pattern+r')-([a-f0-9]{12})')
CONTAINER = 'wesnoth-upstream-worker'; GIB=1024**3
POINTER = Path('/var/lib/wesnoth-update/inbox/latest.json')


def version(value):
    if not isinstance(value,str) or not VERSION.fullmatch(value): raise ValueError('Invalid upstream stable version')
    parts=tuple(map(int,value.split('.')))
    if parts[1]%2: raise ValueError('Official recommendation is a development series')
    return parts


class Recommendation(HTMLParser):
    def __init__(self): super().__init__(); self.versions=[]
    def handle_starttag(self,tag,attrs):
        attrs=dict(attrs)
        if tag=='div' and attrs.get('id')=='stable' and 'data-recommended' in attrs:
            self.versions.append(attrs.get('data-version'))


def fetch(url, limit=2_000_000):
    with urlopen(Request(url,headers={'User-Agent':'Wesnoth-private-stable-watcher/1.0'}), timeout=25) as response:
        if response.geturl()!=url: raise ValueError('Unexpected redirect for '+url)
        data=response.read(limit+1)
    if len(data)>limit: raise ValueError('Upstream response exceeds size limit')
    return data.decode('utf-8')


def discover(get=fetch):
    parser=Recommendation(); parser.feed(get('https://www.wesnoth.org/')); parser.close()
    if len(parser.versions)!=1: raise ValueError('No unique officially recommended stable version')
    tag=parser.versions[0];version(tag)
    ref=json.loads(get(ORIGIN+'ref/tags/'+tag))
    if ref.get('ref')!='refs/tags/'+tag: raise ValueError('Tag reference mismatch')
    obj=ref['object']
    if not re.fullmatch('[a-f0-9]{40}',obj['sha']): raise ValueError('Invalid tag object')
    if obj['type']=='tag':
        annotated=json.loads(get(ORIGIN+'tags/'+obj['sha']))
        if annotated['sha']!=obj['sha'] or annotated['tag']!=tag: raise ValueError('Annotated tag mismatch')
        obj=annotated['object']
    base=obj['sha']
    if obj['type']!='commit' or not re.fullmatch('[a-f0-9]{40}',base): raise ValueError('Not an immutable tag commit')
    header=get(f'https://raw.githubusercontent.com/wesnoth/wesnoth/{base}/src/wesconfig.h')
    if re.findall(r'^#define VERSION "([^"\n]+)"$',header,re.M)!=[tag]: raise ValueError('Upstream VERSION differs from tag')
    return tag,base


def read(path): return json.loads(path.read_text())

def save(path,value):
    tmp=path.with_suffix('.tmp');tmp.write_text(json.dumps(value,indent=2)+'\n');os.replace(tmp,path)

def now(): return datetime.now(timezone.utc).isoformat(timespec='seconds')

def out(*cmd): return subprocess.check_output(cmd,text=True).strip()

def idle(min_available=2*GIB):
    try:
        status=json.loads(fetch('http://127.0.0.1:8042/maintenance/status'))
        sockets=out('ss','-Hnt','state','established','( sport = :8041 or sport = :15000 )')
        available=int(next(s.split()[1] for s in Path('/proc/meminfo').read_text().splitlines() if s.startswith('MemAvailable:')))*1024
        return status['phase']=='ready' and status['online']==0 and not sockets and available>=min_available
    except (OSError,ValueError,KeyError,subprocess.CalledProcessError): return False


def release():
    current=(ROOT/'current').resolve(strict=True);match=RELEASE.fullmatch(current.name)
    if not match or current.parent!=ROOT/'releases':raise ValueError('Invalid active release')
    manifest=read(current/'build/build-manifest.json')
    if manifest['source_commit'][:12]!=match[2]:raise ValueError('Active release provenance mismatch')
    return current,match[1],manifest


def image(image,expected):
    check=subprocess.run(['docker','image','inspect','--format','{{.Id}}',image],capture_output=True,text=True)
    if check.returncode:
        if not idle():raise InterruptedError('Image pull deferred for existing player')
        if shutil.disk_usage(STATE).free<6*GIB:raise OSError('Image pull requires a 6 GiB disk reserve')
        proc=subprocess.Popen(['docker','pull','--platform','linux/arm64',image])
        try:
            while proc.poll() is None:
                time.sleep(4)
                if proc.poll() is None and (not idle(min_available=GIB) or shutil.disk_usage(STATE).free<5*GIB):raise InterruptedError('Image pull deferred for a player or low system resources')
            if proc.returncode:raise RuntimeError('Could not pull pinned image '+image)
        finally:
            if proc.poll() is None:proc.terminate();proc.wait(timeout=15)
    actual,arch=out('docker','image','inspect','--format','{{.Id}} {{.Architecture}}',image).split()
    digest=image.split('@',1)[1]
    if actual!=expected:  # The containerd image store reports a manifest or image-index digest as Id.
        manifest=json.loads(out('ctr','-n','moby','content','get',digest))
        arm=digest
        if 'manifests' in manifest:
            arm,=[m['digest'] for m in manifest['manifests'] if m.get('platform',{}).get('architecture')=='arm64' and m['platform'].get('os')=='linux']
            manifest=json.loads(out('ctr','-n','moby','content','get',arm))
        if actual in (arm,digest):actual=manifest['config']['digest']
    if actual!=expected or arch!='arm64':raise ValueError('Unexpected image identity or architecture: '+image)


def isolated(image,script,job,*,network,env=(),inputs=(),name=CONTAINER,timeout=24*3600):
    with (STATE/'worker.lock').open('a') as lock:
        try:fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:raise InterruptedError('Another private producer task is running')
        run_worker(image,script,job,network,env,inputs,name,timeout)


def run_worker(image,script,job,network,env,inputs,name,timeout):
    cmd=['docker','run','--rm','--pull=never','--name',name,'--platform','linux/arm64','--cpus=.55','--cpu-shares=64',
         '--memory=4g','--memory-swap=4g','--pids-limit=256','--blkio-weight=100','--shm-size=256m','--security-opt','no-new-privileges',
         '--network',network,'--mount',f'type=bind,src={job},dst=/work','--mount',f'type=bind,src={INSTALL},dst=/producer,readonly']
    for mount in inputs:
        src,dst=mount[:2]; readonly=len(mount)==2 or mount[2]
        cmd+=['--mount',f'type=bind,src={src},dst={dst}'+(',readonly' if readonly else '')]
    for v in env:cmd+=['-e',v]
    cmd += ['--entrypoint','/bin/bash',image,'/producer/'+script]
    if not idle():raise InterruptedError('Players or host pressure; deferred')
    deadline=time.monotonic()+timeout
    proc=subprocess.Popen(cmd)
    try:
        while proc.poll() is None:
            time.sleep(4)
            if proc.poll() is not None: break
            if time.monotonic()>deadline:raise TimeoutError(f'{script} exceeded its {timeout} second cap')
            if not idle(min_available=GIB) or shutil.disk_usage(STATE).free<5*GIB:
                raise InterruptedError('Player activity, memory pressure, or disk reserve; worker stopped and progress retained')
        if proc.returncode:raise RuntimeError(f'{script} exited {proc.returncode}')
    finally:
        if proc.poll() is None:
            subprocess.run(['docker','rm','-f',name],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            proc.wait(timeout=20)


def tick(check_only=False):
    current,active,manifest=release(); tag,base=discover()
    summary={'checkedUTC':now(),'recommended':tag,'upstreamCommit':base,'installed':active,'installedRelease':current.name}
    def outcome(value):
        summary['outcome']=value;save(STATE/'status.json',summary);print(json.dumps(summary),flush=True)
    # Keep first-seen commits to identify moved or replaced tags across retries.
    pins_file=STATE/'upstream-tags.json';pins=read(pins_file) if pins_file.exists() else {}
    if tag in pins and pins[tag]!=base:raise ValueError('Published upstream tag moved; review required')
    if version(tag)==version(active) and manifest['base_commit']!=base:raise ValueError('Installed base differs from recommended tag')
    pins[tag]=base;save(pins_file,pins)
    if version(tag)<=version(active):
        prior=STATE/'published.json'
        if prior.exists():
            recorded=read(prior); completed=recorded.get('workspace','')
            if recorded.get('archive')==current.name+'.tar.gz' and re.fullmatch(VERSION.pattern+r'-[a-f0-9]{12}-[a-f0-9]{12}',completed):
                directory=STATE/'work'/completed
                if directory.is_dir() and not directory.is_symlink():shutil.rmtree(directory)
        outcome('current');return
    if check_only:outcome('candidate-detected');return
    # The deployment updater verifies official redirect and add-on routes before activating across series.
    if not idle():outcome('deferred-players-or-memory');return
    published=STATE/'published.json'
    if published.exists() and read(published).get('base')==base and read(published).get('from')==current.name:
        outcome('already-published');return
    pointer=POINTER
    if pointer.exists():
        queued=RELEASE.fullmatch(read(pointer)['archive'].removesuffix('.tar.gz'))
        if not queued:raise ValueError('Invalid publisher pointer')
        if version(queued[1])>=version(tag):outcome('publisher-has-candidate');return
    job=STATE/'work'/f'{tag}-{base[:12]}-{manifest["source_commit"][:12]}'
    # Keep only the workspace for the active source/port pair. Inbox, live releases and results have independent lifetimes.
    for old in (STATE/'work').iterdir():
        if old!=job and re.fullmatch(VERSION.pattern+r'-[a-f0-9]{12}-[a-f0-9]{12}',old.name) and old.is_dir() and not old.is_symlink():shutil.rmtree(old)
    if not job.exists() and shutil.disk_usage(STATE).free<20*GIB:raise OSError('Candidate needs 20 GiB free to start; live data untouched')
    job.mkdir(parents=True,exist_ok=True);summary['phase']='build';outcome('building')
    image(SDK,SDK_ID);image(BROWSER,BROWSER_ID)
    env=['TAG='+tag,'BASE='+base,'SDK='+SDK,'SDK_ID='+SDK_ID]
    patch=current/'source/browser-backport.patch'
    recorded=re.findall(r'^([a-f0-9]{64})  source/browser-backport\.patch$',(current/'SHA256SUMS').read_text(),re.M)
    if len(recorded)!=1:raise ValueError('No canonical port patch checksum')
    if hashlib.sha256(patch.read_bytes()).hexdigest()!=recorded[0]:raise ValueError('Port patch checksum changed')
    subprocess.run([INSTALL/'build-network.sh'],check=True)
    isolated(SDK,'build.sh',job,network='wesnoth-producer-egress',env=env,inputs=[(patch,'/upstream.patch')]);summary['phase']='verify'
    isolated(BROWSER,'verify.sh',job,network='none',env=env,timeout=3*3600,inputs=[(INSTALL/'project','/work/project',True),(job/'source','/work/project/stable-port',True),(job/'source-package-cache','/work/project/distribution/.cache',False)])
    result=read(job/'verified.json');archive=job/'artifacts'/result['archive'];name=RELEASE.fullmatch(archive.name.removesuffix('.tar.gz'))
    if archive.resolve().parent!=job/'artifacts' or not archive.is_file() or archive.is_symlink():raise ValueError('Archive is outside the candidate directory')
    if not name or name[1]!=tag or name[2]!=result['source_commit'][:12] or not re.fullmatch('[a-f0-9]{64}',result['sha256']):raise ValueError('Candidate verification receipt mismatch')
    if release()[0]!=current or discover()!=(tag,base):outcome('superseded-during-build');return
    pointer=POINTER;previous=read(pointer) if pointer.exists() else {}
    if 'archive' in previous:
        other=RELEASE.fullmatch(previous['archive'].removesuffix('.tar.gz'))
        if not other or version(other[1])>version(tag) or (version(other[1])==version(tag) and previous['archive']!=archive.name):
            outcome('publisher-already-has-equal-or-newer-candidate');return
    # Restore the same publication after a crash without bumping its generation.
    generation=previous.get('generation',0) if previous.get('archive')==archive.name and previous.get('sha256')==result['sha256'] else max(int(time.time()),previous.get('generation',0)+1)
    subprocess.run([ROOT/'deploy/publish-stable',archive,result['sha256'],str(generation)],check=True)
    save(published,{'base':base,'from':current.name,'archive':archive.name,'sha256':result['sha256'],'generation':generation,'workspace':job.name});summary['archive']=archive.name;outcome('published')


if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('--check-only',action='store_true');args=parser.parse_args()
    STATE.mkdir(mode=0o700,exist_ok=True)
    try:tick(args.check_only)
    except InterruptedError as e:
        save(STATE/'status.json',{'checkedUTC':now(),'outcome':'deferred','reason':str(e)});print(str(e),flush=True)
    except Exception as e:
        save(STATE/'status.json',{'checkedUTC':now(),'outcome':'failed','reason':str(e)});raise
