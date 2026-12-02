#!/usr/bin/env python3
"""Independently verify archive integrity and reconstruct all embedded Git trees."""
import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import tarfile
import tempfile
import shutil


def file_hash(stream):
    h = hashlib.sha256()
    while chunk := stream.read(1024 * 1024): h.update(chunk)
    return h.hexdigest()


def git_hash(kind, data):
    return hashlib.sha1(kind + b' ' + str(len(data)).encode() + b'\0' + data).digest()


def verify_source(path, expected, modules, proofs):
    # Git tree entry ordering compares directory names as though suffixed by /.
    entries = {}
    with tarfile.open(path, 'r|gz') as files:
        for item in files:
            parts = PurePosixPath(item.name).parts
            if len(parts) < 2 or parts[0] != 'wesnoth' or '..' in parts: raise ValueError('Invalid source member')
            if item.issym():
                blob = item.linkname.encode(); mode = b'120000'
            elif item.isfile():
                blob = files.extractfile(item).read(); mode = b'100755' if item.mode & 0o111 else b'100644'
            else: raise ValueError('Unexpected source type')
            parent = entries
            for part in parts[1:-1]: parent = parent.setdefault(part, {})
            if parts[-1] in parent: raise ValueError('Duplicate source member')
            parent[parts[-1]] = (mode, git_hash(b'blob', blob))
    def tree(node):
        encoded = []
        for name, child in node.items():
            mode, hashed = (b'40000', tree(child)) if isinstance(child, dict) else child
            key = name.encode(); encoded.append((key + (b'/' if mode == b'40000' else b''),mode+b' '+key+b'\0'+hashed))
        return git_hash(b'tree',b''.join(x[1] for x in sorted(encoded)))
    for name, module_commit in sorted(modules.items(),key=lambda ref:ref[0].count('/'),reverse=True):
        parts = PurePosixPath(name).parts; parent = entries
        for part in parts[:-1]: parent = parent[part]
        if not isinstance(parent[parts[-1]],dict) or not parent[parts[-1]]: raise ValueError('Missing gitlink source: ' + name)
        proof = bytes.fromhex(proofs[name])
        expected_tree = proof.split(b'\n', 1)[0].removeprefix(b'tree ').decode()
        if git_hash(b'commit',proof).hex() != module_commit or tree(parent[parts[-1]]).hex() != expected_tree:
            raise ValueError('Embedded submodule differs from recorded commit: ' + name)
        parent[parts[-1]] = (b'160000',bytes.fromhex(module_commit))
    actual = tree(entries).hex()
    if actual != expected: raise ValueError(f'Embedded source has Git tree {actual}, expected {expected}')
    return actual


def main():
    cli=argparse.ArgumentParser(description=__doc__);cli.add_argument('archive',type=Path);args=cli.parse_args()
    expected_outer=Path(str(args.archive)+'.sha256').read_text().split()[0]
    with args.archive.open('rb') as stream: outer=file_hash(stream)
    if outer!=expected_outer: raise ValueError('Outer checksum mismatch')
    found={}; meta={}; root=None
    with tempfile.TemporaryDirectory() as temp:
        src=Path(temp)/'source.tgz'
        with tarfile.open(args.archive,'r|gz') as archive:
            for info in archive:
                parts=PurePosixPath(info.name).parts
                if len(parts)<2 or not info.isfile() or '..' in parts or PurePosixPath(info.name).is_absolute(): raise ValueError('Unsafe release member')
                if root is None: root=parts[0]
                if parts[0]!=root: raise ValueError('Multiple top-level directories')
                name='/'.join(parts[1:]);stream=archive.extractfile(info)
                if name in found or name in meta: raise ValueError('Duplicate release member')
                if name in ('SHA256SUMS','source/submodules.json','source/submodule-commits.json','build/build-manifest.json'):
                    data=stream.read();meta[name]=data
                    if name!='SHA256SUMS':found[name]=hashlib.sha256(data).hexdigest()
                elif name=='source/wesnoth.tar.gz':
                    with src.open('wb') as out:shutil.copyfileobj(stream,out)
                    with src.open('rb') as data:found[name]=file_hash(data)
                else: found[name]=file_hash(stream)
        sums={}
        for line in meta['SHA256SUMS'].decode().splitlines():
            sha,path=line.split('  ',1)
            if not re.fullmatch(r'[a-f0-9]{64}',sha) or path in sums:raise ValueError('Invalid checksum list')
            sums[path]=sha
        if sums != found: raise ValueError('Member set or checksum mismatch')
        runtime={name for name in found if name.startswith('site/')}
        allowed={'site/'+s for s in ['index.html','wesnoth.js','wesnoth.data.js','wesnoth.data','wesnoth.wasm','credits.html']}
        music = {name for name in runtime if re.fullmatch(r'site/music/[a-f0-9]{64}\.ogg', name)
                 and sums[name] == PurePosixPath(name).stem}
        languages = {name for name in runtime if re.fullmatch(r'site/languages/[A-Za-z0-9_@]+\.pack', name)}
        if runtime != allowed | music | languages: raise ValueError('Unexpected site file')
        manifest=json.loads(meta['build/build-manifest.json']); modules=json.loads(meta['source/submodules.json'])
        tree=verify_source(src,manifest['source_git_tree'],modules,json.loads(meta['source/submodule-commits.json']))
    print(json.dumps({'archive':args.archive.name,'sha256':outer,'verified_files':len(found),'verified_source_tree':tree,'source_commit':manifest['source_commit'],'embedded_submodules':modules,'site_files':sorted(runtime)},indent=2))


if __name__=='__main__':main()
