"""Build the Tauri SMTP sidecar from pinned upstream sources, never at runtime."""
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'src-tauri' / 'binaries'
CURL = 'curl-8.24.0'
SSL = 'openssl-3.5.10'
SOURCES = {
    CURL: (f'https://curl.se/download/{CURL}.tar.xz',
           'fc2186817a3966cc99567da5d7284bcd5ed0538d654a634f666ebeeeebe4b174'),
    SSL: (f'https://github.com/openssl/openssl/releases/download/{SSL}/{SSL}.tar.gz',
          '809c73022dfbda5dc7c6c6908cb838d59cbbace61c02f4e6b5cbf0b3c456ca03'),
}


def source(name, directory):
    url, digest = SOURCES[name]
    archive = directory / url.split('/')[-1]
    with urllib.request.urlopen(url, timeout=120) as response, archive.open('wb') as output:
        shutil.copyfileobj(response, output)
    if hashlib.sha256(archive.read_bytes()).hexdigest() != digest:
        raise ValueError(f'Invalid SHA-256 for {name}')
    with tarfile.open(archive) as package:
        package.extractall(directory, filter='data')
    return directory / name


def run(*args, cwd=None):
    subprocess.run(args, cwd=cwd, check=True)


def build(src, work, arch, windows):
    opts = ['-DBUILD_SHARED_LIBS=OFF', '-DBUILD_STATIC_CURL=ON', '-DCMAKE_BUILD_TYPE=Release',
            '-DCURL_USE_PKGCONFIG=OFF', '-DCURL_CA_BUNDLE=none', '-DCURL_CA_PATH=none']
    opts += [f'-D{key}=OFF' for key in (
        'BUILD_EXAMPLES BUILD_TESTING BUILD_LIBCURL_DOCS ENABLE_CURL_MANUAL '
        'CURL_USE_LIBPSL CURL_USE_LIBSSH2 CURL_BROTLI CURL_ZSTD CURL_ZLIB USE_LIBIDN2 USE_NGHTTP2'
    ).split()]
    # Keep HTTP CONNECT for proxies and the system SASL backend for mail.
    opts += [f'-DCURL_DISABLE_{p}=ON' for p in
             'DICT FILE FTP GOPHER IPFS LDAP LDAPS MQTT POP3 RTSP TELNET TFTP'.split()]
    if windows:
        opts += ['-A', {'x86_64': 'x64', 'aarch64': 'ARM64', 'i686': 'Win32'}[arch],
                 '-DCURL_USE_SCHANNEL=ON', '-DCURL_USE_OPENSSL=OFF', '-DCURL_STATIC_CRT=ON',
                 '-DCURL_WINDOWS_SSPI=ON', '-DCURL_DISABLE_CA_SEARCH=ON']
    else:
        cpu = {'x86_64': 'x86_64', 'aarch64': 'arm64'}[arch]
        ssl = work / 'ssl'
        ssl.mkdir(parents=True)
        run('perl', src.parent / SSL / 'Configure', f'darwin64-{cpu}-cc',
            'no-shared', 'no-tests', 'no-module', 'no-dso', 'no-autoload-config',
            f'--prefix={ssl}/install', '--libdir=lib', cwd=ssl)
        run('make', '-j3', 'build_libs', cwd=ssl)
        run('make', 'install_dev', cwd=ssl)
        opts += [f'-DCMAKE_OSX_ARCHITECTURES={cpu}', '-DCURL_USE_OPENSSL=ON',
                 f'-DOPENSSL_INCLUDE_DIR={ssl}/install/include',
                 f'-DOPENSSL_SSL_LIBRARY={ssl}/install/lib/libssl.a',
                 f'-DOPENSSL_CRYPTO_LIBRARY={ssl}/install/lib/libcrypto.a', '-DOPENSSL_USE_STATIC_LIBS=TRUE',
                 '-DUSE_APPLE_SECTRUST=ON', '-DCURL_USE_GSSAPI=ON', '-DCURL_GSS_FLAVOR=Apple']
    build_dir = work / 'build'
    run('cmake', '-S', src, '-B', build_dir, *opts)
    run('cmake', '--build', build_dir, '--config', 'Release', '--target', 'curl', '--parallel', '3')
    exe = build_dir / 'src' / ('Release/curl.exe' if windows else 'curl')
    if not windows:
        run('strip', '-x', exe)
        for line in subprocess.check_output(['otool', '-L', exe], text=True).splitlines()[1:]:
            if not line.strip().startswith(('/usr/lib/', '/System/Library/')):
                raise ValueError(f'Unexpected runtime library: {line}')
    return exe


def main():
    target = os.environ['TAURI_ENV_TARGET_TRIPLE']
    windows = sys.platform == 'win32'
    if windows:
        if not target.endswith('-pc-windows-msvc'):
            raise ValueError(target)
    elif sys.platform == 'darwin' and target.endswith('-apple-darwin'):
        os.environ.setdefault('MACOSX_DEPLOYMENT_TARGET', '10.13')
    else:
        raise ValueError(target)
    OUT.mkdir(exist_ok=True)
    name = OUT / (f'tessera-curl-{target}' + ('.exe' if windows else ''))
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        src = source(CURL, root)
        notices = CURL + '\n' + (src / 'COPYING').read_text(encoding='utf8')
        if not windows:
            ssl = source(SSL, root)
            notices += '\n' + SSL + '\n' + (ssl / 'LICENSE.txt').read_text(encoding='utf8')
        arch = target.split('-')[0]
        if arch == 'universal' and not windows:
            parts = [build(src, root / cpu, cpu, False) for cpu in ('aarch64', 'x86_64')]
            run('lipo', '-create', *parts, '-output', name)
        else:
            shutil.copy2(build(src, root, arch, windows), name)
        if not windows:
            run('codesign', '--force', '--sign', '-', name)
        (OUT / 'curl-notices.txt').write_text(notices, encoding='utf8')
        print(name.name, name.stat().st_size, hashlib.sha256(name.read_bytes()).hexdigest())


if __name__ == '__main__':
    main()
