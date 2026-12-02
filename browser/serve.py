#!/usr/bin/env python3
"""Serve a private local Wesnoth site with cross-origin isolation headers."""
import argparse
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--site', type=Path, default=Path(__file__).resolve().parent / 'site')
    cli.add_argument('--port', type=int, default=8040)
    args = cli.parse_args()
    class Site(SimpleHTTPRequestHandler):
        extensions_map = {**SimpleHTTPRequestHandler.extensions_map, '.wasm': 'application/wasm'}
        def __init__(self, *extra, **kwargs):
            super().__init__(*extra, directory=str(args.site), **kwargs)
        def list_directory(self, path):
            self.send_error(404)
        def end_headers(self):
            self.send_header('Cross-Origin-Opener-Policy', 'same-origin')
            self.send_header('Cross-Origin-Embedder-Policy', 'require-corp')
            super().end_headers()
    server = ThreadingHTTPServer(('127.0.0.1', args.port), Site)
    print(f'Wesnoth site at http://127.0.0.1:{server.server_port}/', flush=True)
    server.serve_forever()


if __name__ == '__main__': main()
