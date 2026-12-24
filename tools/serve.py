import functools
import http.server
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.request

ROOT = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
FEED_PATH = '/adsb.json'
# Tried in order. No API key needed; both return the same readsb-style JSON.
# adsb.fi allows 1 request/second. adsb.lol allows about 500 a day, so it is only the backup.
PROVIDERS = [
    {'name': 'adsb.fi', 'url': 'https://opendata.adsb.fi/api/v3/lat/35.55/lon/139.80/dist/90', 'cache': 10},
    {'name': 'adsb.lol', 'url': 'https://api.adsb.lol/v2/point/35.55/139.80/90', 'cache': 30},
]
BACKOFF_S = 60
STALE_S = 120
TIMEOUT_S = 8

_lock = threading.Lock()
_cache = {'at': 0.0, 'until': 0.0, 'source': '', 'aircraft': None}
_retry = {}


def fetch(provider):
    req = urllib.request.Request(provider['url'], headers={'User-Agent': 'tokyo-observer-relay', 'Accept': 'application/json'})
    with urllib.request.urlopen(req, timeout=TIMEOUT_S) as res:
        aircraft = json.load(res).get('ac')
    if not isinstance(aircraft, list):
        raise ValueError('unexpected response')
    return aircraft


def backoff(ex):
    if isinstance(ex, urllib.error.HTTPError):
        try:
            return max(BACKOFF_S, int(ex.headers.get('Retry-After', '')))
        except ValueError:
            pass
    return BACKOFF_S


def feed():
    with _lock:
        if time.time() >= _cache['until']:
            for provider in PROVIDERS:
                name = provider['name']
                if time.time() < _retry.get(name, 0):
                    continue
                try:
                    aircraft = fetch(provider)
                except Exception as ex:
                    _retry[name] = time.time() + backoff(ex)
                    print(f'{name} unavailable: {ex}', file=sys.stderr)
                    continue
                now = time.time()
                _cache.update(at=now, until=now + provider['cache'], source=name, aircraft=aircraft)
                break
        age = time.time() - _cache['at']
        if _cache['aircraft'] is None or age > STALE_S:
            raise RuntimeError('no aircraft source is responding')
        return json.dumps({'source': _cache['source'], 'age': round(age, 1), 'aircraft': _cache['aircraft']}).encode()


class Handler(http.server.SimpleHTTPRequestHandler):
    def do_GET(self):
        if self.path.split('?')[0] != FEED_PATH:
            return super().do_GET()
        try:
            body = feed()
        except Exception as ex:
            self.send_error(502, str(ex))
            return
        try:
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except ConnectionError:
            pass  # the browser closed the tab mid-response

    def log_message(self, fmt, *args):
        if self.path.split('?')[0] != FEED_PATH:
            super().log_message(fmt, *args)


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    handler = functools.partial(Handler, directory=ROOT)
    server = http.server.ThreadingHTTPServer(('127.0.0.1', port), handler)
    print(f'Tokyo Observer on http://localhost:{port}')
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
