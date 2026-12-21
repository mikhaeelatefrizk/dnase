#!/usr/bin/env python3
"""Test-only static server for hosted/ that answers with the headers Vercel sends for DNAse.

    python3 tests/engines/serve.py [--port 8123] [--csp none|strict|strict-wasm]

/                      -> hosted/            (the website, with clean URLs: /guide serves guide.html)
/__tests__/engines/    -> tests/engines/     (harness.html, harness.js, fixtures; never deployed)

Headers on every response, as observed on https://dnase.vercel.app (Vercel static hosting with the
project's vercel.json):
  Cache-Control: public, max-age=0, must-revalidate
  Access-Control-Allow-Origin: *
  Strict-Transport-Security: max-age=63072000; includeSubDomains; preload   (ignored over http)
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  X-Frame-Options: DENY
  Permissions-Policy: camera=(), microphone=(), geolocation=()
  Content-Type by extension (.js application/javascript; charset=utf-8, .wasm application/wasm, ...)
  ETag and Last-Modified, with 304 answers to If-None-Match

--csp adds a Content-Security-Policy header to /engine-runner.js and /engines/* only, to try the
vercel.json entries proposed for release 13 (csp-check.py tries them all):
  none               no header (what Vercel sends today; pages carry their policy in a meta tag)
  strict             default-src 'none'; script-src 'self'; connect-src 'self'
  strict-wasm        default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'
  wasm-no-connect    default-src 'none'; script-src 'self' 'wasm-unsafe-eval'
  wasm-no-script     default-src 'none'; script-src 'wasm-unsafe-eval'; connect-src 'self'
"""
import argparse
import email.utils
import hashlib
import http.server
import os
import posixpath
import sys
import threading
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
HOSTED = os.path.normpath(os.path.join(HERE, '..', '..', 'hosted'))
TESTS_PREFIX = '/__tests__/engines/'

BASE_HEADERS = [
    ('Cache-Control', 'public, max-age=0, must-revalidate'),
    ('Access-Control-Allow-Origin', '*'),
    ('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload'),
    ('X-Content-Type-Options', 'nosniff'),
    ('Referrer-Policy', 'no-referrer'),
    ('X-Frame-Options', 'DENY'),
    ('Permissions-Policy', 'camera=(), microphone=(), geolocation=()'),
]
CSP = {
    'none': None,
    'strict': "default-src 'none'; script-src 'self'; connect-src 'self'",
    'strict-wasm': "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'",
    'wasm-no-connect': "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'",
    'wasm-no-script': "default-src 'none'; script-src 'wasm-unsafe-eval'; connect-src 'self'",
}
TYPES = {
    '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8', '.wasm': 'application/wasm',
    '.data': 'application/octet-stream', '.svg': 'image/svg+xml', '.webp': 'image/webp',
    '.png': 'image/png', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
    '.md': 'text/markdown; charset=utf-8', '.xml': 'application/xml',
}


def make_handler(hosted, tests, csp_mode):
    policy = CSP[csp_mode]

    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'

        def log_message(self, *args):
            pass

        def resolve(self, url_path):
            path = urllib.parse.unquote(urllib.parse.urlsplit(url_path).path)
            if path.startswith(TESTS_PREFIX):
                root, rel = tests, path[len(TESTS_PREFIX):]
            else:
                root, rel = hosted, path.lstrip('/')
            rel = posixpath.normpath('/' + rel).lstrip('/')
            if rel.startswith('..'):
                return None, path
            full = os.path.join(root, *rel.split('/')) if rel else root
            if os.path.isdir(full):
                full = os.path.join(full, 'index.html')
            elif not os.path.isfile(full) and os.path.isfile(full + '.html'):
                full = full + '.html'
            return (full if os.path.isfile(full) else None), path

        def do_GET(self):
            self.respond(head=False)

        def do_HEAD(self):
            self.respond(head=True)

        def respond(self, head):
            full, path = self.resolve(self.path)
            if not full:
                body = b'Not found\n'
                self.send_response(404)
                self.send_header('Content-Type', 'text/plain; charset=utf-8')
                self.send_header('Content-Length', str(len(body)))
                self.common(path)
                self.end_headers()
                if not head:
                    self.wfile.write(body)
                return
            with open(full, 'rb') as handle:
                body = handle.read()
            etag = '"' + hashlib.md5(body).hexdigest() + '"'
            if self.headers.get('If-None-Match') == etag:
                self.send_response(304)
                self.send_header('ETag', etag)
                self.common(path)
                self.end_headers()
                return
            self.send_response(200)
            self.send_header('Content-Type', TYPES.get(os.path.splitext(full)[1].lower(), 'application/octet-stream'))
            self.send_header('Content-Length', str(len(body)))
            self.send_header('ETag', etag)
            self.send_header('Last-Modified', email.utils.formatdate(os.path.getmtime(full), usegmt=True))
            self.send_header('Content-Disposition', f'inline; filename="{os.path.basename(full)}"')
            self.common(path)
            self.end_headers()
            if not head:
                self.wfile.write(body)

        def common(self, path):
            for key, value in BASE_HEADERS:
                self.send_header(key, value)
            if policy and (path == '/engine-runner.js' or path.startswith('/engines/')):
                self.send_header('Content-Security-Policy', policy)

    return Handler


class Server(http.server.ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request, client_address):
        # Browsers drop keep-alive connections when they close; that is not an error worth a trace.
        if not isinstance(sys.exc_info()[1], (ConnectionResetError, BrokenPipeError, ConnectionAbortedError)):
            super().handle_error(request, client_address)


def start(csp_mode='none', port=0, hosted=HOSTED, tests=HERE):
    """Start in a background thread; returns (server, base_url). Call server.shutdown() to stop."""
    server = Server(('127.0.0.1', port), make_handler(hosted, tests, csp_mode))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f'http://127.0.0.1:{server.server_address[1]}'


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--port', type=int, default=8123)
    parser.add_argument('--csp', choices=sorted(CSP), default='strict-wasm')
    args = parser.parse_args()
    server, url = start(args.csp, args.port)
    print(f'Serving {HOSTED} at {url}/ and tests at {url}{TESTS_PREFIX} (CSP mode {args.csp}); Ctrl+C stops.', flush=True)
    try:
        threading.Event().wait()
    except KeyboardInterrupt:
        server.shutdown()


if __name__ == '__main__':
    main()
