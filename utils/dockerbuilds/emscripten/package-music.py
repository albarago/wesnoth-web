#!/usr/bin/env python3
"""Keep Vorbis metadata in the startup filesystem and publish Opus renditions."""
import argparse
import hashlib
from pathlib import Path
import subprocess
import tempfile

MARKER = b'WESNOTH-OPUS-OGG-V1:'


def metadata_ogg(data):
    # libvorbisfile reads the opening headers and end granule when identifying
    # tracks. Keep the first audio page, the end page and all original comments.
    position = 0
    first_audio_end = None
    last_page = None
    serial = data[14:18]
    while position < len(data):
        if (position + 27 > len(data) or data[position:position + 4] != b'OggS'
                or data[position + 14:position + 18] != serial):
            return None  # Retain unfamiliar/chained files in full.
        count = data[position + 26]
        segments = data[position + 27:position + 27 + count]
        if len(segments) != count:
            return None
        end = position + 27 + count + sum(segments)
        if end > len(data):
            return None
        granule = int.from_bytes(data[position + 6:position + 14], 'little', signed=True)
        if first_audio_end is None and granule > 0:
            first_audio_end = end
        last_page, position = position, end
    if not first_audio_end or first_audio_end >= last_page or not data[last_page + 5] & 4:
        return None
    return data[:first_audio_end] + data[last_page:]


def publish(path, data):
    if path.is_file() and path.read_bytes() == data:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        tmp.write(data)
    staged = Path(tmp.name)
    try:
        staged.chmod(0o644)
        staged.replace(path)
    finally:
        staged.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    parser.add_argument('metadata', type=Path)
    parser.add_argument('public', type=Path)
    args = parser.parse_args()
    tracks = 0
    original_size = 0
    encoded_size = 0
    startup_size = 0
    with tempfile.TemporaryDirectory() as temp:
        rendition = Path(temp) / 'track.ogg'
        for song in sorted(args.source.rglob('*.ogg')):
            relative = song.relative_to(args.source)
            if 'music' not in relative.parts[:-1]:
                continue
            data = song.read_bytes()
            metadata = metadata_ogg(data)
            if metadata is None:
                raise ValueError(f'Cannot preserve Vorbis metadata for {relative}')
            subprocess.run([
                'ffmpeg', '-nostdin', '-y', '-v', 'error', '-i', str(song),
                '-map', '0:a:0', '-c:a', 'libopus', '-b:a', '64k', '-vbr', 'on',
                '-fflags', '+bitexact', '-f', 'opus', str(rendition),
            ], check=True)
            opus = rendition.read_bytes()
            digest = hashlib.sha256(opus).hexdigest()
            stub = metadata + MARKER + digest.encode('ascii')
            publish(args.metadata / relative, stub)
            publish(args.public / (digest + '.ogg'), opus)
            tracks += 1
            original_size += len(data)
            encoded_size += len(opus)
            startup_size += len(stub)
    print(f'{tracks} on-demand Opus tracks: {original_size} original bytes, '
          f'{encoded_size} Opus bytes, {startup_size} startup metadata bytes')


if __name__ == '__main__':
    main()
