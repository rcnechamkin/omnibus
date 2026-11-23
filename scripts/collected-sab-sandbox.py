"""Run the opt-in Omnibus contract test against real SAB 4.2.2 and local synthetic NNTP.

Supply the explicitly downloaded official source and an isolated Python environment.
All listeners bind loopback; only generated test articles can be served. No production
configuration, credentials, indexers, news providers or library paths are consumed.
"""
import argparse
import collections
import hashlib
import io
import json
import os
import pathlib
import secrets
import socket
import socketserver
import struct
import subprocess
import threading
import time
import urllib.parse
import urllib.request
import uuid
import zipfile
import zlib


def png():
    def chunk(kind, data):
        return struct.pack('!I', len(data)) + kind + data + struct.pack('!I', zlib.crc32(kind + data))
    pixels = (b'\x00' + b'\x44\x88\xcc' * 12) * 18
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('!2I5B', 12, 18, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(pixels)) + chunk(b'IEND', b'')


def article(payload):
    lines, line = [], bytearray()
    for byte in payload:
        value = (byte + 42) & 255
        encoded = bytes([61, (value + 64) & 255]) if value in (0, 9, 10, 13, 32, 46, 61) else bytes([value])
        if len(line) + len(encoded) > 128:
            lines.append(bytes(line)); line.clear()
        line.extend(encoded)
    if line: lines.append(bytes(line))
    return b'\r\n'.join([f'=ybegin line=128 size={len(payload)} name=synthetic-trade.cbz'.encode(), *lines,
        f'=yend size={len(payload)} crc32={zlib.crc32(payload):08x}'.encode()]) + b'\r\n'


def free_port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0)); return sock.getsockname()[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--sab-source', required=True, type=pathlib.Path)
    parser.add_argument('--python', required=True, type=pathlib.Path)
    args = parser.parse_args()
    source, python = args.sab_source.resolve(), args.python.resolve()
    if not (source/'SABnzbd.py').is_file() or not python.is_file(): raise SystemExit('Explicit SAB source/Python paths required')
    root = pathlib.Path.cwd()/'.test-tmp'/('real-sab-'+uuid.uuid4().hex)
    root.mkdir(parents=True)
    for folder in ['stage', 'complete', 'incomplete', 'admin', 'logs', 'scripts', 'nzb-backup', 'other-watched']:
        (root/folder).mkdir()
    output = io.BytesIO()
    with zipfile.ZipFile(output, 'w', zipfile.ZIP_DEFLATED) as archive:
        archive.writestr('001.png', png()); archive.writestr('002.png', png())
        archive.writestr('ComicInfo.xml', '<ComicInfo><Title>Synthetic sandbox fixture, not the publisher book</Title><Number>1</Number><Format>TPB</Format><LanguageISO>en</LanguageISO><Web>https://comicvine.gamespot.com/the-zoo/4000-1136229/</Web></ComicInfo>')
    payload = output.getvalue()
    encoded = article(payload)
    message_id = 'avrana-synthetic-'+uuid.uuid4().hex+'@example.test'
    commands = collections.Counter()

    class News(socketserver.StreamRequestHandler):
        def handle(self):
            self.wfile.write(b'200 Avrana synthetic loopback fixture\r\n')
            while raw := self.rfile.readline(8192):
                command = raw.decode('ascii', errors='replace').strip().split(' ', 1)[0].upper()
                commands[command] += 1
                if command == 'QUIT': self.wfile.write(b'205 Bye\r\n'); break
                if command == 'CAPABILITIES': self.wfile.write(b'101 Capability list\r\nVERSION 2\r\nREADER\r\n.\r\n')
                elif command == 'MODE': self.wfile.write(b'200 Reader mode\r\n')
                elif command == 'AUTHINFO': self.wfile.write(b'281 Authentication accepted\r\n')
                elif command == 'GROUP': self.wfile.write(b'211 1 1 1 alt.binaries.avrana.test\r\n')
                elif command == 'DATE': self.wfile.write(b'111 20261121000000\r\n')
                elif command in ('STAT', 'HEAD', 'BODY', 'ARTICLE'):
                    if message_id.encode() not in raw:
                        self.wfile.write(b'430 No such article\r\n'); continue
                    status = {'STAT':223,'HEAD':221,'BODY':222,'ARTICLE':220}[command]
                    self.wfile.write(f'{status} 1 <{message_id}>\r\n'.encode())
                    if command in ('HEAD', 'ARTICLE'):
                        self.wfile.write(f'From: fixture@example.test\r\nSubject: synthetic-trade.cbz\r\nMessage-ID: <{message_id}>\r\nNewsgroups: alt.binaries.avrana.test\r\n'.encode())
                    if command == 'ARTICLE': self.wfile.write(b'\r\n')
                    if command in ('BODY', 'ARTICLE'): self.wfile.write(encoded)
                    if command != 'STAT': self.wfile.write(b'.\r\n')
                else: self.wfile.write(b'500 Unsupported fixture command\r\n')

    class Server(socketserver.ThreadingTCPServer):
        allow_reuse_address = True
        daemon_threads = True
        def handle_error(self, request, client_address):
            # SAB may close its idle NNTP connection during shutdown. Do not expose
            # connection arguments or turn the expected close into noisy tracebacks.
            import sys
            if not isinstance(sys.exception(), (ConnectionResetError, ConnectionAbortedError, BrokenPipeError)):
                super().handle_error(request, client_address)

    news = Server(('127.0.0.1', 0), News)
    thread = threading.Thread(target=news.serve_forever, daemon=True); thread.start()
    port = free_port()
    key = secrets.token_hex(32)
    nzb = f'''<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file poster="fixture@example.test" date="{int(time.time())}" subject='"synthetic-trade.cbz" yEnc (1/1)'><groups><group>alt.binaries.avrana.test</group></groups><segments><segment bytes="{len(payload)}" number="1">{message_id}</segment></segments></file></nzb>'''
    (root/'synthetic.nzb').write_text(nzb)
    def setting(value): return str(value).replace('\\', '/')
    config = f'''[misc]
host = 127.0.0.1
port = {port}
enable_https = 0
api_key = {key}
api_warnings = 0
nzb_key = {secrets.token_hex(32)}
download_dir = {setting(root/'incomplete')}
complete_dir = {setting(root/'complete')}
admin_dir = {setting(root/'admin')}
log_dir = {setting(root/'logs')}
script_dir = {setting(root/'scripts')}
nzb_backup_dir = {setting(root/'nzb-backup')}
dirscan_dir = {setting(root/'other-watched')}
check_new_rel = 0
auto_browser = 0
tray_icon = 0
inet_exposure = 0
host_whitelist = localhost, 127.0.0.1
pre_script = None
bandwidth_max = 0
[acenter]
acenter_enable = 0
[ncenter]
ncenter_enable = 0
[ntfosd]
ntfosd_enable = 0
[servers]
[[synthetic]]
host = 127.0.0.1
port = {news.server_address[1]}
connections = 1
ssl = 0
enable = 1
required = 1
optional = 0
send_group = 0
[categories]
[[*]]
name = *
dir = {setting(root/'complete')}
script = None
pp = 2
[[trade-stage]]
name = trade-stage
dir = {setting(root/'stage')}
script = None
pp = 2
'''
    ini = root/'sabnzbd.ini'; ini.write_text(config); os.chmod(ini, 0o600)
    descriptor = root/'private-fixture.json'
    descriptor.write_text(json.dumps({'kind':'avrana-synthetic-loopback-sab','version':'4.2.2','root':str(root),'stage':str(root/'stage'),
        'url':f'http://127.0.0.1:{port}','apiKey':key,'nzb':str(root/'synthetic.nzb'),'expectedSha256':hashlib.sha256(payload).hexdigest()}))
    os.chmod(descriptor, 0o600)
    log = (root/'sab-console.log').open('w', encoding='utf-8')
    process = subprocess.Popen([str(python),str(source/'SABnzbd.py'),'-f',str(ini),'-s',f'127.0.0.1:{port}','-b','0','--console'],
        cwd=source,stdin=subprocess.DEVNULL,stdout=log,stderr=subprocess.STDOUT,creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
    def api(mode, **params):
        with urllib.request.urlopen(f'http://127.0.0.1:{port}/api?'+urllib.parse.urlencode({'mode':mode,'apikey':key,'output':'json',**params}),timeout=3) as response:
            return json.load(response)
    code = 1
    try:
        for _ in range(90):
            if process.poll() is not None: raise RuntimeError('SAB exited during startup; inspect private sandbox console log')
            try:
                version=api('version').get('version')
                if version != '4.2.2': raise RuntimeError('Unexpected SAB version')
                break
            except (OSError, ValueError): time.sleep(1)
        else: raise RuntimeError('SAB sandbox startup timed out')
        # Configuration shape itself is part of the real-daemon contract proof.
        safe_config = {'sorters_response':api('get_config',section='sorters')}
        (root/'public-config-shape.json').write_text(json.dumps(safe_config,indent=2))
        env=dict(os.environ,OMNIBUS_REAL_SAB_SANDBOX=str(descriptor))
        with (root/'contract-test.log').open('w',encoding='utf-8') as testlog:
            result=subprocess.run(['node','node_modules/vitest/vitest.mjs','run','__tests__/integration/collected-real-sab.test.ts','--pool=forks','--maxWorkers=1'],env=env,stdout=testlog,stderr=subprocess.STDOUT,timeout=180)
        code=result.returncode
        if not commands['BODY'] and not commands['ARTICLE']: code=1
        report={'kind':'real-sab-synthetic-contract','version':version,'test_exit_code':result.returncode,'passed':code==0,
            'nntp_command_counts':dict(commands),'expected_sha256':hashlib.sha256(payload).hexdigest(),'synthetic_archive_bytes':len(payload),
            'production_accessed':False,'external_news_provider_used':False,'sandbox':str(root)}
        (root/'public-result.json').write_text(json.dumps(report,indent=2)+'\n')
        print(json.dumps(report,indent=2))
    finally:
        try: api('shutdown')
        except (OSError,ValueError): pass
        try: process.wait(timeout=15)
        except subprocess.TimeoutExpired: process.terminate();process.wait(timeout=10)
        log.close();news.shutdown();news.server_close()
    raise SystemExit(code)


if __name__=='__main__':main()
