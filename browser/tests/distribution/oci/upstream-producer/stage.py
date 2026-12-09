#!/usr/bin/env python3
"""Create a deterministic port commit from a strictly applicable active release patch."""
import os
import hashlib
from pathlib import Path
import re
import subprocess
import sys


def git(repo,*args,env=None):return subprocess.check_output(['git','-C',repo,*args],env=env).decode().strip()


def stage(repo,remote,tag,base,patch):
    if not re.fullmatch(r'\d+\.\d+\.\d+',tag) or not re.fullmatch('[0-9a-f]{40}',base):raise ValueError('Invalid tag/commit')
    repo.mkdir(parents=True,exist_ok=True)
    if not (repo/'.git').is_dir():git(repo,'init','-q')
    if 'origin' in git(repo,'remote').splitlines():git(repo,'remote','set-url','origin',remote)
    else:git(repo,'remote','add','origin',remote)
    ref='refs/tags/'+tag
    git(repo,'fetch','--no-tags','--depth=1','origin','+'+ref+':'+ref)
    if git(repo,'rev-parse',ref+'^{commit}')!=base:raise ValueError('Fetched tag does not match pinned recommendation')
    marker=repo/'.git/wesnoth-build-patch-commit'
    patch_id=hashlib.sha256(Path(patch).read_bytes()).hexdigest()
    fingerprint=repo/'.git/wesnoth-producer-patch-sha256'
    if marker.is_file() and fingerprint.is_file() and fingerprint.read_text().strip()==patch_id:
        existing=marker.read_text().strip()
        if (git(repo,'rev-parse','HEAD')==base and git(repo,'rev-parse',existing+'^')==base and
            git(repo,'write-tree')==git(repo,'rev-parse',existing+'^{tree}') and not git(repo,'diff','--name-only')):
            return existing
    git(repo,'checkout','--force','--detach',base);git(repo,'clean','-ffd')
    git(repo,'apply','--check','--index',patch);git(repo,'apply','--index',patch)
    stamp=git(repo,'show','-s','--format=%ct',base)+' +0000'
    env=dict(os.environ,GIT_AUTHOR_NAME='Wesnoth Web Producer',GIT_COMMITTER_NAME='Wesnoth Web Producer',
        GIT_AUTHOR_EMAIL='producer@localhost',GIT_COMMITTER_EMAIL='producer@localhost',GIT_AUTHOR_DATE=stamp,GIT_COMMITTER_DATE=stamp)
    if re.findall(r'^#define VERSION "([^"\n]+)"$',(repo/'src/wesconfig.h').read_text(),re.M)!=[tag]:raise ValueError('Patch changes stock version')
    tree=git(repo,'write-tree');commit=git(repo,'commit-tree',tree,'-p',base,'-m','Apply maintained browser port to stock Wesnoth '+tag,env=env)
    git(repo,'update-ref','refs/heads/web-producer',commit)
    # Existing build-manifest.py records the checkout as base, indexed tree as compiled tree, and this commit as source.
    marker.write_text(commit+'\n');fingerprint.write_text(patch_id+'\n')
    return commit


if __name__=='__main__':print(stage(Path(sys.argv[1]),'https://github.com/wesnoth/wesnoth.git',sys.argv[2],sys.argv[3],sys.argv[4]))
