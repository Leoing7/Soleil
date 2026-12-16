// @ts-check
'use strict';

// A fixed program with path and version in argv. The password, when needed, and the file data are
// sent through stdin. Directory descriptors and O_NOFOLLOW keep link resolution out of the edit.
const EDIT_SCRIPT = String.raw`
import base64
import errno
import hashlib
import os
import secrets
import stat
import sys

LIMIT = 524288
CONFLICT = 21
UNSAFE = 22
TOO_LARGE = 23
BAD_TEXT = 24
FAILED = 25
UNVERIFIED = 27
METADATA = 29

def require(ok, code):
    if not ok:
        raise SystemExit(code)

def version(st):
    return (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns,
            st.st_mode, st.st_uid, st.st_gid)

def require_regular(st):
    require(stat.S_ISREG(st.st_mode), UNSAFE)
    return st

def stat_target(directory, name):
    try:
        return require_regular(os.stat(name, dir_fd=directory, follow_symlinks=False))
    except FileNotFoundError:
        raise SystemExit(CONFLICT)

def open_parent(parts):
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open(b'/', flags)
    try:
        for part in parts:
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except OSError:
        os.close(fd)
        raise SystemExit(UNSAFE)

def snapshot(directory, name, before):
    require(before.st_size <= LIMIT, TOO_LARGE)
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(name, flags, dir_fd=directory), 'rb') as source:
        require(version(os.fstat(source.fileno())) == version(before), CONFLICT)
        data = source.read(LIMIT + 1)
        require(len(data) == before.st_size and version(os.fstat(source.fileno())) == version(before), CONFLICT)
    require(version(stat_target(directory, name)) == version(before), CONFLICT)
    return data

def digest(data):
    return hashlib.sha256(data).hexdigest()

def mtime(st):
    return st.st_mtime_ns // 1000000000

def report(st, data):
    print('SSHDECK_TEXT', mtime(st), len(data), digest(data))

def read_payload(marker, size):
    # With NOPASSWD sudo can leave a previously cached password line unread.
    source = sys.stdin.buffer
    marker = marker.encode('ascii') + b'\n'
    head = source.readline(8192)
    if head != marker:
        head = source.readline(8192)
    require(head == marker and size <= LIMIT, FAILED)
    data = source.read(size + 1)
    require(len(data) == size, FAILED)
    return data

def attributes(fd):
    if hasattr(os, 'listxattr'):
        try:
            names = os.listxattr(fd)
        except OSError as err:
            require(err.errno == errno.ENOTSUP, METADATA)
            return {}
        try:
            return {name: os.getxattr(fd, name) for name in names}
        except OSError:
            raise SystemExit(METADATA)
    require(sys.platform == 'darwin', METADATA)
    # Darwin Python does not expose the descriptor ACL and xattr calls.
    from ctypes import CDLL, c_int, c_size_t, c_ssize_t, c_void_p, get_errno, set_errno
    lib = CDLL(None, use_errno=True)
    lib.flistxattr.argtypes = [c_int, c_void_p, c_size_t, c_int]
    lib.flistxattr.restype = c_ssize_t
    set_errno(0)
    count = lib.flistxattr(fd, None, 0, 0)
    require(count == 0 or (count == -1 and get_errno() == errno.ENOTSUP), METADATA)
    lib.acl_get_fd_np.argtypes = [c_int, c_int]
    lib.acl_get_fd_np.restype = c_void_p
    lib.acl_free.argtypes = [c_void_p]
    set_errno(0)
    acl = lib.acl_get_fd_np(fd, 0x100)  # ACL_TYPE_EXTENDED
    if acl:
        lib.acl_free(acl)
        raise SystemExit(METADATA)
    require(get_errno() in (errno.ENOENT, errno.ENOATTR, errno.ENOTSUP), METADATA)
    return {}

def verify_attributes(directory, name, original, replacement):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(name, flags, dir_fd=directory), 'rb') as source:
        fd = source.fileno()
        require(version(os.fstat(fd)) == version(original), CONFLICT)
        source_attrs = attributes(fd)
        require('system.posix_acl_access' not in source_attrs, METADATA)
        require(source_attrs == attributes(replacement), METADATA)
        require(version(os.fstat(fd)) == version(original), CONFLICT)

def save(directory, name, before, data, expected):
    want_time, want_size, want_digest = expected
    if want_time != '-':
        require(mtime(before) == int(want_time) and before.st_size == int(want_size), CONFLICT)
    require(before.st_size <= LIMIT, TOO_LARGE)
    temp = b'.sshdeck-edit-' + secrets.token_hex(16).encode('ascii')
    flags = os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
    with os.fdopen(os.open(temp, flags, 0o600, dir_fd=directory), 'w+b') as target:
        try:
            fd = target.fileno()
            opened = os.fstat(fd)
            require(not (opened.st_mode & 0o077), METADATA)
            # Reject ACLs and unsafe inherited attributes before storing data or widening access.
            verify_attributes(directory, name, before, fd)
            target.write(data)
            target.flush()
            target.seek(0)
            require(target.read(LIMIT + 1) == data, FAILED)
            verify_attributes(directory, name, before, fd)
            if (opened.st_uid, opened.st_gid) != (before.st_uid, before.st_gid):
                os.fchown(fd, before.st_uid, before.st_gid)
            os.fchmod(fd, stat.S_IMODE(before.st_mode))
            os.fsync(fd)
            ready = os.fstat(fd)
            require(ready.st_mode == before.st_mode and ready.st_uid == before.st_uid and ready.st_gid == before.st_gid, FAILED)
            if want_digest != '-':
                require(digest(snapshot(directory, name, before)) == want_digest, CONFLICT)
            verify_attributes(directory, name, before, fd)
            require(version(os.stat(temp, dir_fd=directory, follow_symlinks=False)) == version(ready), FAILED)
            require(version(stat_target(directory, name)) == version(before), CONFLICT)
            # rename(2) replaces an entry in the pinned directory and never follows its target.
            os.replace(temp, name, src_dir_fd=directory, dst_dir_fd=directory)
            temp = None
            try:
                after = os.stat(name, dir_fd=directory, follow_symlinks=False)
                require(version(after) == version(os.fstat(fd)), UNVERIFIED)
            except OSError:
                raise SystemExit(UNVERIFIED)
            report(after, data)
        finally:
            if temp is not None:
                try:
                    os.unlink(temp, dir_fd=directory)
                except OSError:
                    pass

def utf8(data):
    require(b'\0' not in data, BAD_TEXT)
    try:
        data.decode('utf-8')
    except UnicodeError:
        raise SystemExit(BAD_TEXT)

def main():
    file, marker, action, length, *expected = sys.argv[1:]
    parts = [part for part in base64.b64decode(file).split(b'/') if part]
    require(parts and all(part not in (b'..', b'.') for part in parts), UNSAFE)
    data = read_payload(marker, int(length)) if action == 'write' else None
    directory = open_parent(parts[:-1])
    try:
        name = parts[-1]
        before = stat_target(directory, name)
        if data is not None:
            utf8(data)
            save(directory, name, before, data, expected)
        else:
            data = snapshot(directory, name, before)
            utf8(data)
            report(before, data)
            print('DATA', base64.b64encode(data).decode('ascii'))
    finally:
        os.close(directory)

try:
    main()
except (OSError, ValueError, OverflowError):
    raise SystemExit(FAILED)
`;

module.exports = { EDIT_SCRIPT };
