#!/usr/bin/env python3
"""Publish trusted stable builds, preserving live sessions for compatible clients."""
import argparse
import contextlib
import fcntl
import hashlib
import ipaddress
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import socket
import subprocess
import sys
import tarfile
import tempfile
import time

BASE = Path('/opt/wesnoth')
DEPLOY = BASE / 'deploy'
STATE = Path('/var/lib/wesnoth-update')
INBOX = STATE / 'inbox'
JOURNAL = STATE / 'transaction.json'
APPLIED = STATE / 'applied.json'
QUARANTINED = STATE / 'failed.json'
SCHEMA = STATE / 'browser-storage-schema.json'
HISTORY = STATE / 'releases.json'
ERROR = STATE / 'last-error.json'
RETRY = STATE / 'retry.json'
PROGRESS = Path('/run/wesnoth-update-progress/status.json')
ROUTES = Path('/etc/wesnoth/relay.json')
RELAY_NETWORK = Path('/etc/systemd/system/wesnoth-relay.service.d/70-wesnoth-official-series.conf')
OFFICIAL_MP = 'server.wesnoth.org'
OFFICIAL_ADDONS = 'add-ons.wesnoth.org'
CONTROL = '/run/wesnoth-admission/control.sock'
NAME = re.compile(r'wesnoth-web-(\d+)\.(\d+)\.(\d+)-([a-f0-9]{12})\.tar\.gz')
activation_fd = None
RESERVE = 4 * 1024**3


def run(*args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def read(path):
    return json.loads(path.read_text()) if path.exists() else None


def sync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write(path, value, mode=0o600):
    with tempfile.NamedTemporaryFile(mode='w', dir=path.parent, delete=False) as stream:
        os.fchmod(stream.fileno(), mode)
        json.dump(value, stream)
        stream.write('\n')
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(stream.name, path)
    sync_dir(path.parent)


def remove(path):
    path.unlink(missing_ok=True)
    sync_dir(path.parent)


def storage_schema(directory):
    manifest = read(directory/'build/build-manifest.json')
    if 'browser_storage_schema' in manifest:
        schema = manifest['browser_storage_schema']
        if type(schema) is not int or schema <= 0:
            raise ValueError('Invalid browser storage schema in manifest')
        return schema
    # Legacy packages did not record the format in their build manifest. Upstream
    # IDBFS defaults to 21; the browser port specifies its migration floor explicitly.
    text = (directory/'site/index.html').read_text()
    match = re.search(r'\bIDBFS\.DB_VERSION\s*=\s*Math\.max\(\s*(\d+)\s*,\s*IDBFS\.DB_VERSION\s*\)', text)
    return int(match[1]) if match else 21


def verify_storage(directory):
    minimum = read(SCHEMA) or 0
    if storage_schema(directory) < minimum:
        raise ValueError(f'Browser storage needs schema {minimum} or newer; use a compatible client')


def require_space(path, additional):
    free = shutil.disk_usage(path).free
    if free < additional + RESERVE:
        raise OSError(f'Need {additional + RESERVE:,} bytes free on {path}; have {free:,}. '
                      'Inspect archived releases and Docker build cache before retrying.')


def prune():
    history = read(HISTORY) or []
    if len(history) < 2:
        return
    current = (BASE/'current').resolve(strict=True).name
    keep = {current, history[0]['name'], history[1]['name']}
    floor = read(SCHEMA) or 0
    fallback = next((e for e in history if e['name'] != current and e['schema'] >= floor and (BASE/'releases'/e['name']).is_dir()), None)
    if fallback:
        keep.add(fallback['name'])
    for ref in (read(INBOX/'latest.json'), read(QUARANTINED)):
        if ref:
            keep.add(candidate(ref)['archive'].removesuffix('.tar.gz'))
    with lock('publish.lock'):
        latest = read(INBOX/'latest.json')
        if latest:
            keep.add(candidate(latest)['archive'].removesuffix('.tar.gz'))
        for directory in (BASE/'releases').glob('wesnoth-web-*'):
            if directory.name in keep or directory.is_symlink() or not NAME.fullmatch(directory.name+'.tar.gz'):
                continue
            # Only remove release trees originally created by this tool. Claimed pre-existing
            # manual deployments and other operator directories remain operator-managed.
            if (directory/'.created-by-stable-updater').is_file() and (directory/'.update-source.json').is_file():
                tag='wesnoth-stock:'+directory.name
                if subprocess.run(['docker','image','inspect',tag],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode == 0:
                    run('docker','image','rm',tag)
                shutil.rmtree(directory)
        for archive in INBOX.glob('wesnoth-web-*.tar.gz'):
            receipt = INBOX/(archive.name+'.managed')
            if NAME.fullmatch(archive.name) and archive.name.removesuffix('.tar.gz') not in keep and receipt.is_file():
                archive.unlink()
                remove(receipt)


@contextlib.contextmanager
def lock(name):
    with (STATE / name).open('a') as stream:
        fcntl.flock(stream, fcntl.LOCK_EX)
        yield


def candidate(value):
    if not isinstance(value, dict) or set(value) != {'archive', 'sha256', 'generation'}:
        raise ValueError('Expected archive, sha256 and generation')
    if not isinstance(value['archive'], str) or not NAME.fullmatch(value['archive']):
        raise ValueError('Invalid versioned archive basename')
    if not isinstance(value['sha256'], str) or not re.fullmatch(r'[a-f0-9]{64}', value['sha256']):
        raise ValueError('Invalid SHA-256')
    if type(value['generation']) is not int or not 0 < value['generation'] <= 2**63-1:
        raise ValueError('Invalid generation')
    return value


def game_version(archive):
    return tuple(map(int, NAME.fullmatch(archive).groups()[:3]))


def publish(args):
    archive = args.archive
    item = candidate({'archive': archive.name, 'sha256': args.sha256, 'generation': args.generation})
    target = INBOX / item['archive']
    with lock('publish.lock'):
        previous = read(INBOX / 'latest.json')
        current = (BASE/'current').resolve(strict=True).name+'.tar.gz'
        if game_version(item['archive']) < max(game_version(current), game_version(previous['archive']) if previous else (0, 0, 0)):
            raise ValueError('Cannot publish below the active or pending stable game version')
        if previous and previous['archive'] == item['archive'] and previous['sha256'] == item['sha256']:
            if not target.is_file() or digest(target) != item['sha256']:
                raise ValueError('Previously published archive is missing or changed')
            print('Already published', item['archive'], 'generation', previous['generation'], flush=True)
            return
        if previous and previous != item and item['generation'] <= previous['generation']:
            raise ValueError('Publishing requires a newer generation')
        if target.exists():
            if not target.is_file() or digest(target) != item['sha256']:
                raise ValueError('Existing archive has a different digest')
        else:
            require_space(INBOX, archive.stat().st_size)
            with tempfile.TemporaryDirectory(dir=INBOX) as tmp:
                copy = Path(tmp) / 'archive'
                with archive.open('rb') as src, copy.open('xb') as dst:
                    shutil.copyfileobj(src, dst, length=1 << 20)
                    dst.flush()
                    os.fsync(dst.fileno())
                if digest(copy) != item['sha256']:
                    raise ValueError('Archive does not match trusted publisher SHA-256')
                os.replace(copy, target)
                sync_dir(INBOX)
            write(INBOX/(target.name+'.managed'), {'sha256': item['sha256']})
        write(INBOX / 'latest.json', item)
        print('Published', item['archive'], 'generation', item['generation'], flush=True)


def inspect_member(info, release):
    name = info.name.split('/')
    if len(name) < 2 or name[0] != release or any(p in ('', '.', '..') for p in name):
        raise ValueError('Unexpected release path')
    if not info.isfile() or '\\' in info.name or len(info.name) > 1024 or info.size < 0:
        raise ValueError('Invalid release member')
    return PurePosixPath(*name[1:])


def stage(item, *, releases=None, archive=None, variant='stable'):
    releases = releases if releases is not None else BASE / 'releases'
    directory = releases / item['archive'].removesuffix('.tar.gz')
    receipt = directory / '.update-source.json'
    if directory.exists() and read(receipt) == {'sha256': item['sha256']}:
        return directory
    archive = archive if archive is not None else INBOX / item['archive']
    require_space(directory.parent, 2 * archive.stat().st_size)
    if digest(archive) != item['sha256']:
        raise ValueError('Published archive failed outer checksum')
    # Existing local releases are independently validated against the candidate.
    # Never replace an existing versioned tree or accept a partial extraction.
    with tempfile.TemporaryDirectory(prefix='.verify-', dir=directory.parent) as tmp:
        temp = Path(tmp)
        with tarfile.open(archive, 'r|gz') as tar:
            paths = set()
            total = 0
            sums = {}
            for member in tar:
                relative = inspect_member(member, directory.name)
                require_space(temp, member.size)
                total += member.size
                if relative in paths or len(paths) >= 5000 or total > 8 * 1024**3:
                    raise ValueError('Duplicate or oversized release')
                paths.add(relative)
                dest = temp / relative
                dest.parent.mkdir(parents=True, exist_ok=True)
                h = hashlib.sha256()
                with dest.open('xb') as out, tar.extractfile(member) as inp:
                    while chunk := inp.read(1 << 20):
                        h.update(chunk)
                        out.write(chunk)
                dest.chmod(0o755 if member.mode & 0o111 else 0o644)
                sums[str(relative)] = h.hexdigest()
        recorded = {}
        for line in (temp / 'SHA256SUMS').read_text().splitlines():
            checksum, filename = line.split('  ', 1)
            if filename in recorded or not re.fullmatch('[a-f0-9]{64}', checksum):
                raise ValueError('Malformed integrity manifest')
            recorded[filename] = checksum
        sums.pop('SHA256SUMS')
        if sums != recorded:
            raise ValueError('Integrity manifest or member set mismatch')
        required = {'site/index.html', 'site/wesnoth.wasm', 'site/wesnoth.js', 'site/wesnoth.data', 'site/wesnoth.data.js', 'site/credits.html'}
        if b'href="/wesnoth-icon.png"' in (temp / 'site/index.html').read_bytes():
            required.add('site/wesnoth-icon.png')
        manifest = read(temp / 'build/build-manifest.json')
        site_files = {name for name in sums if name.startswith('site/')}
        music = {name for name in site_files if re.fullmatch(r'site/music/[a-f0-9]{64}\.ogg', name)
                 and sums[name] == Path(name).stem}
        languages = {name for name in site_files if re.fullmatch(r'site/languages/[A-Za-z0-9_@]+\.pack', name)}
        if (site_files != required | music | languages or manifest['variant'] != variant
            or not re.fullmatch('[a-f0-9]{40}', manifest['source_commit']) or not directory.name.endswith('-'+manifest['source_commit'][:12])):
            raise ValueError('Wrong site inventory, build variant or source commit')
        if directory.exists():
            if (directory / 'SHA256SUMS').read_bytes() != (temp / 'SHA256SUMS').read_bytes():
                raise ValueError('Cannot replace an existing release with different content')
            run('sha256sum', '--quiet', '-c', 'SHA256SUMS', cwd=directory)
        else:
            for folder in temp.rglob('*'):
                if folder.is_dir():
                    folder.chmod(0o755)
            temp.chmod(0o755)
            if variant == 'stable':
                (temp/'.created-by-stable-updater').touch(mode=0o600)
            os.rename(temp, directory)
            sync_dir(directory.parent)
    write(receipt, {'sha256': item['sha256']})
    return directory


def control(path, method):
    res = run('curl', '--noproxy', '*', '-sS', '--max-time', '10', '--unix-socket', CONTROL,
              '-X', method, '-w', '\n%{http_code}', 'http://localhost/'+path, capture_output=True, text=True)
    body, code = res.stdout.rsplit('\n', 1)
    if code == '409' and path == 'close-if-idle':
        return False
    if code != '200' or not isinstance(json.loads(body), dict):
        raise RuntimeError(f'Admission {method} {path} returned {code}')
    if path in ('status', 'close-if-idle'):
        return json.loads(body)
    return True


def backend_connections():
    # Accepted direct/legacy sockets that predate the gateway, including official and add-on tunnels.
    # Loopback ports are the server endpoints, not ephemeral client ports; ignore Caddy health probes.
    output = run('ss', '-Hnt', 'state', 'established', '( sport = :8041 or sport = :15000 )', capture_output=True, text=True)
    return bool(output.stdout.strip())


def same_server_and_relay(directory):
    previous = (BASE / 'current').resolve(strict=True)
    return compatible_backends(previous, directory)


def compatible_backends(previous, directory, verify_start=False):
    if previous.name.split('-')[2] != directory.name.split('-')[2]:
        return False
    for name in ('relay', 'server'):
        args = ['diff', '-qr']
        if name == 'relay':
            args += ['--exclude=node_modules', '--exclude=relay.mjs']
        args += [str(previous/name), str(directory/name)]
        result = subprocess.run(args, stdout=subprocess.DEVNULL)
        if result.returncode == 1:
            return False
        result.check_returncode()
    entries = [digest(release/'relay/relay.mjs') for release in (previous, directory)]
    if entries[0] == entries[1]:
        return True
    # The capacity-enabled relay was installed separately for the legacy release.
    fallback = DEPLOY/'legacy-relay/relay.mjs'
    if not fallback.is_file() or (not verify_start and digest(fallback) != entries[1]):
        return False
    pid = run('systemctl', 'show', 'wesnoth-relay', '-p', 'MainPID', '--value',
              capture_output=True, text=True).stdout.strip()
    try:
        if os.fsencode(fallback) not in (Path('/proc')/pid/'cmdline').read_bytes().split(b'\0'):
            return False
    except FileNotFoundError:
        return False
    if verify_start:
        for release in (previous, directory):
            entry = run(DEPLOY/'run-relay', '--print-entry', cwd=release/'relay', capture_output=True, text=True).stdout
            if digest(Path(entry)) != digest(fallback):
                return False
    return True


PIN = re.compile(r'assets-[a-f0-9]{12}|legacy-assets')
COMPRESSIBLE = ('wesnoth.js', 'wesnoth.wasm', 'wesnoth.data', 'wesnoth.data.js')
BROTLI_FILES = tuple(name+'.br' for name in COMPRESSIBLE)
CLIENT_FILES = (*COMPRESSIBLE, 'credits.html', 'music', 'languages', *BROTLI_FILES, 'brotli-sizes.json')


def precompress_assets(directory):
    site = directory/'site'
    pin = site/('assets-'+directory.name[-12:])
    with tempfile.TemporaryDirectory(prefix='.brotli-', dir=directory) as temp:
        for filename in COMPRESSIBLE:
            original = site/filename
            sidecar = site/(filename+'.br')
            if not sidecar.is_file():
                encoded = Path(temp)/sidecar.name
                run('brotli', '--quality=5', '--no-copy-stat', '--output='+str(encoded), original)
                if encoded.stat().st_size >= original.stat().st_size:
                    continue
                with encoded.open('rb') as inp, subprocess.Popen(
                        ['brotli', '--decompress', '--stdout'], stdin=inp, stdout=subprocess.PIPE) as decoder:
                    round_trip = hashlib.file_digest(decoder.stdout, 'sha256').hexdigest()
                    if decoder.wait() or round_trip != digest(original):
                        raise ValueError(f'Brotli round trip failed for {filename}')
                encoded.chmod(0o644)
                os.replace(encoded, sidecar)
                sync_dir(site)
            if pin.is_dir() and (pin/filename).samefile(original):
                pinned_sidecar = pin/sidecar.name
                if not pinned_sidecar.exists():
                    os.link(sidecar, pinned_sidecar)
                    sync_dir(pin)
    # A pinned URL can outlive this activation. Publish measurements of the
    # representations actually present at each path, including partial sets.
    for folder in (site, pin):
        if folder.is_dir():
            sizes = {name: file.stat().st_size for name in COMPRESSIBLE
                     if (file := folder/(name+'.br')).is_file()}
            write(folder/'brotli-sizes.json', sizes, mode=0o644)


def prepare_compressed_assets(directory):
    try:
        precompress_assets(directory)
    except (OSError, subprocess.SubprocessError, ValueError) as error:
        print(f'Brotli preparation failed for {directory.name}: {error}. Serving original assets where needed.',
              file=sys.stderr, flush=True)


def pin_assets(directory, previous=None):
    site = directory/'site'
    own = 'assets-'+directory.name[-12:]
    sources = {own: site}
    if previous:
        sources.update((entry.name, entry) for entry in (previous/'site').iterdir()
                       if PIN.fullmatch(entry.name) and entry.is_dir() and entry.name != own)
    for name, source in sources.items():
        target = site/name
        if target.is_dir():
            continue
        with tempfile.TemporaryDirectory(prefix='.asset-pin-', dir=directory) as temp:
            temp = Path(temp)
            for filename in CLIENT_FILES:
                path = source/filename
                if filename in ('music', 'languages') and path.is_dir():
                    shutil.copytree(path, temp/filename, copy_function=os.link)
                elif path.is_file():
                    os.link(path.resolve(strict=True), temp/filename)
            if not (temp/'wesnoth.wasm').is_file():
                raise ValueError(f'Incomplete browser asset pin {name}')
            temp.chmod(0o755)
            for folder in ('music', 'languages'):
                if (temp/folder).is_dir():
                    (temp/folder).chmod(0o755)
            os.rename(temp, target)
            sync_dir(site)


def prepare(item, directory):
    mode = '--client-only' if same_server_and_relay(directory) else 'full'
    ready = {'archive': item['sha256'], 'mode': mode, 'base': (BASE/'current').resolve(strict=True).name}
    if read(directory/'.prepared-stable.json') != ready:
        run(DEPLOY/'prepare-release', directory.name, mode)
        write(directory/'.prepared-stable.json', ready)
    return mode


def addon_port(directory):
    with tarfile.open(directory/'source/wesnoth.tar.gz', 'r|gz') as sources:
        for member in sources:
            if member.name == 'wesnoth/src/addon/validation.cpp' and member.isfile() and member.size <= 4*1024**2:
                source = sources.extractfile(member).read()
                match = re.search(rb'\bdefault_campaignd_port\s*=\s*(\d+)\s*;', source)
                if match and 1024 <= int(match[1]) <= 65535:
                    return int(match[1])
                break
    raise ValueError('Could not establish the official add-on port from candidate source')


def official_ip(host):
    if host not in (OFFICIAL_MP, OFFICIAL_ADDONS):
        raise ValueError('Unknown official service')
    answers = socket.getaddrinfo(host, None, family=socket.AF_INET, type=socket.SOCK_STREAM)
    for address in dict.fromkeys(ipaddress.IPv4Address(row[4][0]) for row in answers):
        if address.is_global and not address.is_multicast:
            return str(address)
    raise ValueError(f'No public IPv4 for {host}')


def series_config(config, mp_port, add_port, ips):
    ports = ((OFFICIAL_MP, 15000), (OFFICIAL_MP, mp_port), (OFFICIAL_ADDONS, add_port))
    if not all(type(port) is int and 1024 <= port <= 65535 for _, port in ports):
        raise ValueError('Invalid official route port')
    if config.get('port') != 8041 or not isinstance(config.get('routes'), list):
        raise ValueError('Unexpected relay listener or route configuration')
    wanted = dict.fromkeys(ports)
    routes = []
    for route in config['routes']:
        key = (route['name'], route['port'])
        if key in wanted:
            # An operator's bespoke override cannot be replaced by a discovered route.
            # Former official pins are recorded by this controller in the owned drop-in.
            host, port = key
            connect_host = route.get('connectHost', host)
            if route.get('connectPort', port) != port or (connect_host not in (host,ips[host]) and not managed_ip(connect_host)):
                raise ValueError(f'Official endpoint {host}:{port} has a conflicting operator override')
            route = {**route, 'connectHost':ips[host]}
            del wanted[key]
        routes.append(route)
    for host, port in wanted:
        routes.append({'name':host, 'port':port, 'connectHost':ips[host]})
    return {**config, 'routes':routes}


def managed_ip(address):
    lines = RELAY_NETWORK.read_text().splitlines() if RELAY_NETWORK.exists() else []
    return 'IPAddressAllow='+str(address)+'/32' in lines


def series_plan(directory):
    version = directory.name.split('-')[2]
    port = addon_port(directory)
    ips = {name: official_ip(name) for name in (OFFICIAL_MP, OFFICIAL_ADDONS)}
    command = ('node', DEPLOY/'series-routes.mjs', version, str(port))
    checked = run(*command, '--discover', ips[OFFICIAL_MP], ips[OFFICIAL_ADDONS], capture_output=True, text=True,timeout=75)
    result = json.loads(checked.stdout)
    if set(result) != {'multiplayerPort','addonPort'} or result['addonPort'] != port:
        raise ValueError('Official add-on probe disagrees with candidate source')
    original = ROUTES.read_text()
    config = series_config(json.loads(original),result['multiplayerPort'],port,ips)
    old_network = RELAY_NETWORK.read_text() if RELAY_NETWORK.exists() else None
    # Retained routes from an earlier series can still rely on earlier verified /32s.
    rules = set((old_network or '').splitlines())
    if rules - {'','[Service]'} and any(not re.fullmatch(r'IPAddressAllow=(\d+\.){3}\d+/32',line) for line in rules-{'','[Service]'}):
        raise ValueError('Unexpected contents in updater-owned relay unit drop-in')
    rules -= {'','[Service]'}
    rules.update('IPAddressAllow='+ip+'/32' for ip in ips.values())
    return {'original': original, 'config': config, 'oldNetwork': old_network,
            'network':'[Service]\n'+'\n'.join(sorted(rules))+'\n', 'version':version,'addonPort':port}


def staged_series(directory, plan):
    with tempfile.TemporaryDirectory(dir=STATE) as tmp:
        proposed = Path(tmp)/'relay.json'
        proposed.write_text(json.dumps(plan['config']))
        run('node', DEPLOY/'series-routes.mjs',plan['version'],str(plan['addonPort']),'--staged',proposed,directory/'relay',timeout=75)


def config_text(path, text):
    if text is None:
        if path.exists():
            remove(path)
        return
    path.parent.mkdir(mode=0o755,parents=True,exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent,mode='w',delete=False) as tmp:
        tmp.write(text)
        os.fchmod(tmp.fileno(),0o644)
        tmp.flush()
        os.fsync(tmp.fileno())
    os.replace(tmp.name,path)
    sync_dir(path.parent)


def set_series(plan, restore):
    config_text(ROUTES, plan['original'] if restore else json.dumps(plan['config'],indent=2)+'\n')
    config_text(RELAY_NETWORK, plan['oldNetwork'] if restore else plan['network'])
    run('systemctl','daemon-reload')


def retry_later(item):
    previous = read(RETRY) or {}
    attempts = 1 + (previous['attempts'] if previous.get('candidate') == item else 0)
    delay = min(6*3600, 300 * 2**min(attempts-1,7))
    write(RETRY,{'candidate':item,'attempts':attempts,'retryAfterUnix':int(time.time())+delay})


@contextlib.contextmanager
def activation_lock():
    # Share the very same flock with manual switches, route selections and child activation.
    global activation_fd
    with (BASE/'.activate.lock').open('a') as stream:
        fcntl.flock(stream, fcntl.LOCK_EX)
        activation_fd = stream.fileno()
        try:
            yield
        finally:
            activation_fd = None


def activate(name, mode):
    if activation_fd is None:
        raise RuntimeError('Activation lock is required')
    run(DEPLOY/'activate-release', name, mode, pass_fds=(activation_fd,),
        env={**os.environ, 'WESNOTH_ACTIVATION_FD': str(activation_fd)})


def show_progress(txn, stage, samples=()):
    if not txn.get('closure'):
        return
    try:
        if stage is None:
            remove(PROGRESS)
        else:
            write(PROGRESS, {'closure': txn['closure'], 'mode': 'browser' if txn['mode'] == '--client-only' else 'server',
                             'stage': stage, 'started': txn['closedAt'], 'stageStarted': time.time(),
                             'samples': samples}, mode=0o640)
    except OSError as error:
        print(f'Maintenance progress unavailable: {error}', file=sys.stderr)


def timings():
    try:
        values = read(STATE / 'browser-update-timings.json')
        return values[-30:] if isinstance(values, list) else []
    except (OSError, ValueError) as error:
        print(f'Maintenance timing history unavailable: {error}', file=sys.stderr)
        return []


def record_timing(previous, milestones):
    end = time.monotonic()
    ordered = list(milestones.items())
    sample = {stage: [following - start, end - start]
              for (stage, start), (_, following) in zip(ordered, ordered[1:] + [('open', end)])}
    try:
        write(STATE / 'browser-update-timings.json', (previous + [sample])[-30:])
    except OSError as error:
        print(f'Maintenance timing history unavailable: {error}', file=sys.stderr)


def recover():
    txn = read(JOURNAL)
    if not txn:
        return
    if txn['phase'] == 'preparing':
        # The build may have lost power or exceeded systemd's one-core time budget.
        # No release or route has switched. Restore admissions and delay a fresh attempt.
        retry_later(txn['candidate'])
    if txn['phase'] == 'switching':
        show_progress(txn, 'rollback')
        # A crash may have occurred on either side of the symlink switch or while restarting services.
        if 'series' in txn:
            set_series(txn['series'],restore=True)
        activate(txn['previous'], txn['mode'])
        if 'series' in txn:
            retry_later(txn['candidate'])
        else:
            write(QUARANTINED, txn['candidate'])
    elif txn['phase'] == 'committed':
        schema = storage_schema((BASE/'current').resolve(strict=True))
        write(SCHEMA, max(read(SCHEMA) or 0, schema))
        write(APPLIED, txn['candidate'])
        name = txn['candidate']['archive'].removesuffix('.tar.gz')
        history = [entry for entry in (read(HISTORY) or []) if entry['name'] != name]
        if not any(entry['name'] == txn['previous'] for entry in history):
            history.insert(0, {'name': txn['previous'], 'schema': storage_schema(BASE/'releases'/txn['previous'])})
        write(HISTORY, [{'name': name, 'schema': schema}, *history][:64])
    if not txn.get('live'):
        control('open', 'POST')
    show_progress(txn, None)
    remove(JOURNAL)


def tick():
    with lock('update.lock'):
        with activation_lock():
            recover()
            prune()
        item = read(INBOX/'latest.json')
        if item is None:
            return
        candidate(item)
        applied = read(APPLIED)
        if (applied and item['generation'] <= applied['generation']) or item == read(QUARANTINED):
            return
        retry = read(RETRY) or {}
        if retry.get('candidate') == item and retry['retryAfterUnix'] > time.time():
            return
        census = control('status', 'GET')
        if census['phase'] != 'open':
            return
        current = (BASE/'current').resolve(strict=True)
        busy = census['active'] or census['graceRemainingMs'] or backend_connections()
        pinned = census.get('releasePinning') and (current/'site'/('assets-'+current.name[-12:])/'wesnoth.wasm').is_file()
        if busy and (not pinned or game_version(item['archive']) != game_version(current.name+'.tar.gz')):
            return
        directory = stage(item)
        verify_storage(directory)
        if directory == current:
            write(APPLIED, item)
            return
        version = game_version(item['archive'])
        if version < tuple(map(int, current.name.split('-')[2].split('.'))):
            raise ValueError('Stable candidate would downgrade the game version')
        changed_series = version[:2] != tuple(map(int, current.name.split('-')[2].split('.')[:2]))
        try:
            plan = series_plan(directory) if changed_series else None
        except (OSError, subprocess.SubprocessError, ValueError):
            retry_later(item)
            raise
        mode = '--client-only' if same_server_and_relay(directory) else 'full'
        live = (pinned and 'noticeRemainingMs' not in census and mode == '--client-only'
                and storage_schema(directory) == storage_schema(current))
        if busy and not live:
            return
        prepare_compressed_assets(directory)
        if mode == '--client-only':
            prepare(item, directory)
        # Recheck after a long preparation. A new candidate gets its turn on the next tick.
        with activation_lock():
            if (BASE/'current').resolve(strict=True) != current or read(INBOX/'latest.json') != item:
                return
            if live:
                switch_live(item, directory, current)
                return
            if backend_connections():
                return
            switch_if_idle(item, directory, current, mode, plan)


def switch_live(item, directory, current):
    with lock('publish.lock'):
        census = control('status', 'GET')
        if (read(INBOX/'latest.json') != item or census['phase'] != 'open' or
                'noticeRemainingMs' in census or not census.get('releasePinning')):
            return
        pin_assets(directory, current)
        pin_assets(current, directory)  # A rollback must preserve just-opened clients too.
        txn = {'phase': 'switching', 'candidate': item, 'previous': current.name, 'mode': '--client-only', 'live': True}
        write(JOURNAL, txn)
        try:
            activate(directory.name, '--client-only')
            if (BASE/'current').resolve(strict=True) != directory:
                raise RuntimeError('Live release link did not switch')
            txn['phase'] = 'committed'
            write(JOURNAL, txn)
            recover()
        except BaseException:
            recover()
            raise
        print('Activated without disconnecting sessions', directory.name, flush=True)


def switch_if_idle(item, directory, current, mode, plan=None):
    txn = {'phase': 'closing', 'candidate': item, 'previous': current.name, 'mode': mode}
    write(JOURNAL, txn)
    try:
        closed = control('close-if-idle', 'POST')
        if not closed:
            remove(JOURNAL)
            return
        closure = closed.get('closure') if isinstance(closed, dict) else None
        if closure:
            txn.update(closure=closure, closedAt=time.time())
            write(JOURNAL, txn)
        previous = timings() if closure and mode == '--client-only' else []
        milestones = {}

        def milestone(stage):
            milestones[stage] = time.monotonic()
            show_progress(txn, stage, [entry[stage] for entry in previous if isinstance(entry, dict) and stage in entry])

        if backend_connections() or (BASE/'current').resolve(strict=True) != current or read(INBOX/'latest.json') != item:
            recover()
            return
        if mode == 'full':
            # Cold stock compilation can saturate this one-OCPU VM. Keep player traffic
            # on the previous version until idle and perform the build under maintenance.
            milestone('preparing')
            txn['phase'] = 'preparing'
            write(JOURNAL, txn)
            require_space(directory, 4*1024**3)
            prepare(item, directory)
            if plan:
                staged_series(directory,plan)
            txn['phase'] = 'closing'
            write(JOURNAL, txn)
        with lock('publish.lock'):
            if read(INBOX/'latest.json') != item:
                recover()
                return
            if plan:
                if ROUTES.read_text() != plan['original'] or (RELAY_NETWORK.read_text() if RELAY_NETWORK.exists() else None) != plan['oldNetwork']:
                    recover()
                    return
                txn['series'] = plan
            pin_assets(directory)
            milestone('switching')
            txn['phase'] = 'switching'
            write(JOURNAL, txn)
            if plan:
                set_series(plan,restore=False)
            activate(directory.name, mode)
            if (BASE/'current').resolve(strict=True) != directory:
                raise RuntimeError('Live release link did not switch')
            milestone('checking')
            for unit in ('caddy','wesnoth-stock','wesnoth-relay','wesnoth-admission'):
                run('systemctl', 'is-active', '--quiet', unit)
            if plan:
                run('node',DEPLOY/'series-routes.mjs',plan['version'],str(plan['addonPort']),timeout=75)
            txn['phase'] = 'committed'
            write(JOURNAL, txn)
            recover()
            if closure and mode == '--client-only':
                record_timing(previous, milestones)
        print('Activated', directory.name, flush=True)
    except BaseException:
        recover()
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    pub = commands.add_parser('publish')
    pub.add_argument('archive', type=Path)
    pub.add_argument('sha256')
    pub.add_argument('generation', type=int)
    commands.add_parser('tick')
    commands.add_parser('precompress-current')
    check = commands.add_parser('check-storage')
    check.add_argument('directory', type=Path)
    backend = commands.add_parser('check-client-backends')
    backend.add_argument('previous', type=Path)
    backend.add_argument('directory', type=Path)
    args = parser.parse_args()
    if os.geteuid():
        parser.error('Run as root on the VPS')
    os.umask(0o077)
    STATE.mkdir(mode=0o700, exist_ok=True)
    INBOX.mkdir(mode=0o700, exist_ok=True)
    if args.command == 'check-storage':
        verify_storage(args.directory)
    elif args.command == 'check-client-backends':
        if not compatible_backends(args.previous.resolve(strict=True), args.directory.resolve(strict=True), verify_start=True):
            raise ValueError('The running multiplayer backend differs from this release')
    elif args.command == 'publish':
        publish(args)
    elif args.command == 'precompress-current':
        with activation_lock():
            precompress_assets((BASE/'current').resolve(strict=True))
    else:
        try:
            tick()
        except Exception as error:
            write(ERROR, {'candidate': read(INBOX/'latest.json'), 'error': str(error),
                          'next': 'Check journalctl -u wesnoth-stable-update.service and failed.json. '
                                  'Fix the cause or publish a corrected candidate at a higher generation.'})
            raise
        if ERROR.exists() and read(APPLIED) == read(INBOX/'latest.json'):
            remove(ERROR)


if __name__ == '__main__':
    main()
