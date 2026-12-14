import json
import os
import re
import stat
import ctypes as ct
import msvcrt
from contextlib import ExitStack, contextmanager
from ctypes.wintypes import BOOL, DWORD, HANDLE, LPCWSTR, LPVOID
from pathlib import Path

VAR_DIR = os.environ.get("OCTOPUS_VAR_DIR")

_kernel = ct.WinDLL("kernel32", use_last_error=True)
_security = ct.WinDLL("advapi32", use_last_error=True)


def _api(library, name, result, *arguments):
    function = getattr(library, name)
    function.argtypes = arguments
    function.restype = result
    return function

_close = _api(_kernel, "CloseHandle", BOOL, HANDLE)
_free = _api(_kernel, "LocalFree", HANDLE, HANDLE)
_open_token = _api(_security, "OpenProcessToken", BOOL, HANDLE, DWORD, LPVOID)
_query_token = _api(_security, "GetTokenInformation", BOOL, HANDLE, DWORD, LPVOID, DWORD, LPVOID)
_security_info = _api(_security, "GetSecurityInfo", DWORD, HANDLE, DWORD, DWORD,
                      LPVOID, LPVOID, LPVOID, LPVOID, LPVOID)
_valid_acl = _api(_security, "IsValidAcl", BOOL, LPVOID)
_ace = _api(_security, "GetAce", BOOL, LPVOID, DWORD, LPVOID)
_same_sid = _api(_security, "EqualSid", BOOL, LPVOID, LPVOID)
_known_sid = _api(_security, "IsWellKnownSid", BOOL, LPVOID, DWORD)
_create_file = _api(_kernel, "CreateFileW", HANDLE, LPCWSTR, DWORD, DWORD, LPVOID, DWORD, DWORD, HANDLE)
_get_info = _api(_kernel, "GetFileInformationByHandleEx", BOOL, HANDLE, DWORD, LPVOID, DWORD)
_set_info = _api(_kernel, "SetFileInformationByHandle", BOOL, HANDLE, DWORD, LPVOID, DWORD)
_flush = _api(_kernel, "FlushFileBuffers", BOOL, HANDLE)
_TOKEN_QUERY = 8
_TOKEN_USER = 1
_TOKEN_APP_CONTAINER_SID = 31
_INSUFFICIENT_BUFFER = 122
_SE_FILE_OBJECT = 1
_OWNER_AND_DACL = 5
_LOCAL_SYSTEM = 22
_ADMINISTRATORS = 26
_OWNER_RIGHTS = 71
_CREATE_NEW = 1
_OPEN_EXISTING = 3
_FILE_BASIC_INFO = 0
_FILE_STANDARD_INFO = 1
_FILE_DISPOSITION_INFO = 4
_FILE_RENAME_INFORMATION_EX = 65
_FILE_RENAME_REPLACE_IF_EXISTS = 1
_FILE_RENAME_POSIX_SEMANTICS = 2
_READ = 0x80000000
_WRITE = 0x40000000
_DELETE = 0x10000
_READ_CONTROL = 0x20000
_READ_ATTRIBUTES = 0x80
_SHARE_READ = 1
_SHARE_READ_WRITE = 3
_SHARE_DELETE = 4
_OPEN_REPARSE_POINT = 0x00200000
_BACKUP_SEMANTICS = 0x02000000
_WRITE_THROUGH = 0x80000000
_SYNCHRONIZE = 0x100000
_OBJ_DONT_REPARSE = 0x1000
_OBJ_CASE_INSENSITIVE = 0x40
_FILE_SYNCHRONOUS_IO_NONALERT = 0x20
_FILE_WRITE_THROUGH = 2
_FILE_DIRECTORY_FILE = 1
_FILE_NON_DIRECTORY_FILE = 0x40
_FILE_OPEN = 1
_FILE_CREATE = 2
_nt = ct.WinDLL("ntdll")
_nt_open = _api(_nt, "NtCreateFile", ct.c_long, LPVOID, DWORD, LPVOID, LPVOID, LPVOID,
                DWORD, DWORD, DWORD, DWORD, LPVOID, DWORD)
_nt_set_info = _api(_nt, "NtSetInformationFile", ct.c_long, HANDLE, LPVOID, LPVOID, DWORD, ct.c_int)
_win_error = _api(_nt, "RtlNtStatusToDosError", DWORD, ct.c_long)
_sid_text = _api(_security, "ConvertSidToStringSidW", BOOL, LPVOID, LPVOID)
_security_descriptor = _api(_security, "ConvertStringSecurityDescriptorToSecurityDescriptorW",
                            BOOL, LPCWSTR, DWORD, LPVOID, LPVOID)


class _SecurityAttributes(ct.Structure):
    _fields_ = [("length", DWORD), ("descriptor", LPVOID), ("inherit", BOOL)]


class _UnicodeString(ct.Structure):
    _fields_ = [("length", ct.c_ushort), ("capacity", ct.c_ushort), ("buffer", LPVOID)]


class _ObjectAttributes(ct.Structure):
    _fields_ = [("length", DWORD), ("root", HANDLE), ("name", ct.POINTER(_UnicodeString)),
                ("flags", DWORD), ("security", LPVOID), ("quality", LPVOID)]


class _RenameInfo(ct.Structure):
    _fields_ = [("flags", DWORD), ("parent", HANDLE), ("length", DWORD), ("name", ct.c_wchar * 1)]


class _BasicInfo(ct.Structure):
    _fields_ = [("creation", ct.c_int64), ("access", ct.c_int64), ("write", ct.c_int64),
                ("change", ct.c_int64), ("attributes", DWORD)]


class _StandardInfo(ct.Structure):
    _fields_ = [("allocation", ct.c_int64), ("length", ct.c_int64), ("links", DWORD),
                ("deleting", ct.c_ubyte), ("directory", ct.c_ubyte)]


def _token_sids():
    token = HANDLE()
    if not _open_token(HANDLE(-1), _TOKEN_QUERY, ct.byref(token)):
        raise ct.WinError(ct.get_last_error())
    try:
        buffers = []
        for kind in (_TOKEN_USER, _TOKEN_APP_CONTAINER_SID):
            length = DWORD()
            if (_query_token(token, kind, None, 0, ct.byref(length))
                    or ct.get_last_error() != _INSUFFICIENT_BUFFER or length.value < ct.sizeof(LPVOID)):
                raise ct.WinError(ct.get_last_error())
            buffer = ct.create_string_buffer(length.value)
            if not _query_token(token, kind, buffer, length, ct.byref(length)):
                raise ct.WinError(ct.get_last_error())
            buffers.append(buffer)
        return buffers
    finally:
        _close(token)

_token_storage = _token_sids()
_user_sid, _container_sid = (LPVOID.from_buffer(buffer).value for buffer in _token_storage)


def _creation_owner():
    sid, descriptor = LPVOID(), LPVOID()
    if not _sid_text(_user_sid, ct.byref(sid)):
        raise ct.WinError(ct.get_last_error())
    try:
        user = ct.wstring_at(sid.value)
        policy = "O:" + user
        if not _container_sid:
            policy += f"D:P(A;OICI;FA;;;{user})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)"
        if not _security_descriptor(policy, 1, ct.byref(descriptor), None):
            raise ct.WinError(ct.get_last_error())
        return descriptor
    finally:
        _free(sid)


def _make_directory(path):
    create = _api(_kernel, "CreateDirectoryW", BOOL, LPCWSTR, LPVOID)
    descriptor = _creation_owner()
    try:
        attrs = _SecurityAttributes(ct.sizeof(_SecurityAttributes), descriptor, False)
        if not create(os.fspath(path), ct.byref(attrs)):
            raise ct.WinError(ct.get_last_error())
    finally:
        _free(descriptor)


def _open_on_granted_volume(path, access, share, create, directory):
    item = Path(path)
    drive = item.drive.removeprefix("\\\\?\\")
    if (not item.is_absolute() or not re.fullmatch("[A-Za-z]:", drive)
            or any(part == ".." or os.path.isreserved(part) for part in item.parts[1:])):
        raise PermissionError("interface requires a local absolute path")
    volume = json.loads(os.environ["OCTOPUS_WINDOWS_LOCAL_VOLUMES"]).get(drive[0].upper())
    if not isinstance(volume, str) or not re.fullmatch(r"\\Device\\HarddiskVolume[0-9]+", volume):
        raise PermissionError("interface path is outside the granted local volumes")
    name = (volume + "\\" + "\\".join(item.parts[1:])).encode("utf-16-le")
    if len(name) > 65532:
        raise ValueError("interface storage path exceeds the Windows path limit")
    buffer = ct.create_string_buffer(name, len(name) + 2)
    text = _UnicodeString(len(name), len(buffer), ct.addressof(buffer))
    attrs = _ObjectAttributes(ct.sizeof(_ObjectAttributes), None, ct.pointer(text),
                              _OBJ_DONT_REPARSE | _OBJ_CASE_INSENSITIVE, None, None)
    result = HANDLE()
    status = (ct.c_size_t * 2)()
    options = _FILE_SYNCHRONOUS_IO_NONALERT | (_FILE_WRITE_THROUGH if create else _OPEN_REPARSE_POINT)
    options |= _FILE_DIRECTORY_FILE if directory else _FILE_NON_DIRECTORY_FILE
    security = _creation_owner() if create else None
    try:
        attrs.security = security
        code = _nt_open(ct.byref(result), access | _SYNCHRONIZE, ct.byref(attrs), ct.byref(status), None,
                        stat.FILE_ATTRIBUTE_NORMAL, share, _FILE_CREATE if create else _FILE_OPEN, options, None, 0)
    finally:
        if security:
            _free(security)
    if code < 0:
        raise ct.WinError(_win_error(code))
    return result.value


def _verify_owner(handle):
    owner, acl, descriptor = LPVOID(), LPVOID(), LPVOID()
    status = _security_info(handle, _SE_FILE_OBJECT, _OWNER_AND_DACL, ct.byref(owner), None,
                            ct.byref(acl), None, ct.byref(descriptor))
    if status:
        raise ct.WinError(status)
    try:
        if not owner or not _same_sid(owner, _user_sid) or not acl or not _valid_acl(acl):
            raise PermissionError("interface private storage has an invalid owner or DACL")
        owner_allowed = False
        count = ct.c_ushort.from_address(acl.value + 4).value
        for index in range(count):
            entry = LPVOID()
            if not _ace(acl, index, ct.byref(entry)):
                raise ct.WinError(ct.get_last_error())
            if ct.c_ubyte.from_address(entry.value).value or ct.c_ushort.from_address(entry.value + 2).value < 12:
                raise PermissionError("interface private storage has an unsupported access rule")
            sid = entry.value + 8
            if _same_sid(sid, _user_sid) or _known_sid(sid, _OWNER_RIGHTS):
                owner_allowed = True
            elif not ((_container_sid and _same_sid(sid, _container_sid))
                      or _known_sid(sid, _LOCAL_SYSTEM) or _known_sid(sid, _ADMINISTRATORS)):
                raise PermissionError("interface private storage grants access to another account")
        if not owner_allowed:
            raise PermissionError("interface private storage does not grant owner access")
    finally:
        _free(descriptor)


def _file_info(handle, kind, result):
    if not _get_info(handle, kind, ct.byref(result), ct.sizeof(result)):
        raise ct.WinError(ct.get_last_error())
    return result


def _native_open(path, access, *, directory=False, private=False, create=False, exclusive=False):
    if not directory and os.path.isreserved(os.path.basename(path)):
        raise PermissionError("interface refuses reserved Windows file names")
    flags = _OPEN_REPARSE_POINT | (_BACKUP_SEMANTICS if directory else 0)
    share = _SHARE_READ_WRITE
    if create and not directory:
        flags |= _WRITE_THROUGH
        share = _SHARE_READ if access & _DELETE else 0
    elif not directory and access != _DELETE:
        share |= _SHARE_DELETE
    if exclusive:
        share = 0
    access |= _READ_ATTRIBUTES | (_READ_CONTROL if private else 0)
    if _container_sid:
        handle = _open_on_granted_volume(path, access, share, create, directory)
    elif create:
        descriptor = _creation_owner()
        try:
            attrs = _SecurityAttributes(ct.sizeof(_SecurityAttributes), descriptor, False)
            handle = _create_file(os.fspath(path), access, share, ct.byref(attrs), _CREATE_NEW, flags, None)
            if handle == HANDLE(-1).value:
                raise ct.WinError(ct.get_last_error())
        finally:
            _free(descriptor)
    else:
        handle = _create_file(os.fspath(path), access, share, None, _OPEN_EXISTING, flags, None)
    if handle == HANDLE(-1).value:
        raise ct.WinError(ct.get_last_error())
    try:
        info = _file_info(handle, _FILE_BASIC_INFO, _BasicInfo())
        if info.attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise PermissionError(f"interface refuses reparse points: {path}")
        standard = _file_info(handle, _FILE_STANDARD_INFO, _StandardInfo())
        if standard.deleting or bool(standard.directory) != directory:
            raise PermissionError(f"interface path has changed type or is being deleted: {path}")
        if private:
            if not directory and standard.links != 1:
                raise PermissionError("interface private files must have exactly one link")
            _verify_owner(handle)
        return handle
    except BaseException:
        _close(handle)
        raise


@contextmanager
def _directory_chain(path, *, private=False, create=False, writable=False, root=VAR_DIR):
    if private and (not root or not Path(root).is_absolute()):
        raise PermissionError("private storage requires an absolute owner directory")
    directory = Path(path)
    if (not directory.is_absolute() or not re.fullmatch(r"(?:\\\\\?\\)?[a-zA-Z]:", directory.drive)
            or any(part == ".." or os.path.isreserved(part) for part in directory.parts[1:])):
        raise PermissionError("interface storage requires a local drive")
    with ExitStack() as stack:
        for parent in [*reversed(directory.parents), directory]:
            if _container_sid and parent != directory and not (private and parent.is_relative_to(root)):
                continue
            owned = private and parent.is_relative_to(root)
            if parent == directory and private and not owned:
                raise PermissionError("interface private directory escapes its owner")
            access = _WRITE if writable and parent == directory else 0
            try:
                handle = _native_open(parent, access, directory=True, private=owned)
            except FileNotFoundError:
                if not (owned and create):
                    raise
                try:
                    if _container_sid:
                        _close(_native_open(parent, access, directory=True, private=True, create=True))
                    else:
                        _make_directory(parent)
                except FileExistsError:
                    pass
                handle = _native_open(parent, access, directory=True, private=True)
            stack.callback(_close, handle)
        yield handle


def _windows_descriptor(path, *, private=False, create=False, exclusive=False, publish=False):
    access = _WRITE if create else _READ
    if publish:
        access |= _DELETE
    handle = _native_open(path, access, private=private, create=create, exclusive=exclusive)
    try:
        flags = os.O_BINARY | os.O_NOINHERIT | (os.O_WRONLY if create else os.O_RDONLY)
        return msvcrt.open_osfhandle(handle, flags)
    except BaseException:
        _close(handle)
        raise


def _flush_directory(handle):
    if not _flush(handle):
        raise ct.WinError(ct.get_last_error())


def _publish(handle, parent, name):
    if not name or name in (".", "..") or os.path.isreserved(name):
        raise PermissionError("private publication requires a valid file name")
    encoded = name.encode("utf-16-le")
    size = max(ct.sizeof(_RenameInfo), _RenameInfo.name.offset + len(encoded))
    buffer = ct.create_string_buffer(size)
    info = _RenameInfo.from_buffer(buffer)
    info.flags = _FILE_RENAME_REPLACE_IF_EXISTS | _FILE_RENAME_POSIX_SEMANTICS
    info.parent = parent
    info.length = len(encoded)
    ct.memmove(ct.addressof(buffer) + _RenameInfo.name.offset, encoded, len(encoded))
    status = (ct.c_size_t * 2)()
    code = _nt_set_info(handle, ct.byref(status), buffer, size, _FILE_RENAME_INFORMATION_EX)
    if code < 0:
        raise ct.WinError(_win_error(code))


def replace(parent, temporary, path, body, *, root=VAR_DIR):
    if Path(temporary).parent != Path(parent) or Path(path).parent != Path(parent):
        raise PermissionError("private publication must stay inside its declared directory")
    with _directory_chain(parent, private=True, writable=True, root=root) as directory:
        try:
            previous = _native_open(path, _READ, private=True)
        except FileNotFoundError:
            pass
        else:
            _close(previous)
        descriptor = _windows_descriptor(temporary, private=True, create=True, publish=True)
        installed = False
        try:
            with os.fdopen(descriptor, "wb") as handle:
                descriptor = -1
                handle.write(body)
                handle.flush()
                os.fsync(handle.fileno())
                _publish(msvcrt.get_osfhandle(handle.fileno()), directory, Path(path).name)
                installed = True
            _flush_directory(directory)
        finally:
            if descriptor >= 0:
                os.close(descriptor)
            if not installed:
                os.unlink(temporary)


def sync_directory(path):
    with _directory_chain(path, writable=True) as handle:
        _flush_directory(handle)


def reclaim(pair):
    if not VAR_DIR:
        raise PermissionError("staging requires a private interface directory")
    staging = Path(VAR_DIR) / "payloads"
    if not pair:
        return
    if any(Path(path).parent != staging for path in pair):
        raise PermissionError("interface cleanup path is outside private staging")
    with _directory_chain(staging, private=True, writable=True) as directory:
        with ExitStack() as stack:
            handles = []
            for path in pair:
                handle = _native_open(path, _DELETE, private=True)
                stack.callback(_close, handle)
                handles.append(handle)
            remove = ct.c_ubyte(1)
            for handle in handles:
                if not _set_info(handle, _FILE_DISPOSITION_INFO, ct.byref(remove), ct.sizeof(remove)):
                    raise ct.WinError(ct.get_last_error())
        _flush_directory(directory)


def private_directory(path, *, root=VAR_DIR):
    with _directory_chain(path, private=True, create=True, root=root):
        return path


def open_read(path, private=False):
    if _container_sid and not private:
        return _windows_descriptor(path)
    with _directory_chain(os.path.dirname(path), private=private):
        return _windows_descriptor(path, private=private)


def change_time(descriptor):
    return _file_info(msvcrt.get_osfhandle(descriptor), _FILE_BASIC_INFO, _BasicInfo()).change


def open_lock(path):
    with _directory_chain(os.path.dirname(path), private=True):
        try:
            return _windows_descriptor(path, private=True, exclusive=True)
        except FileNotFoundError:
            return _windows_descriptor(path, private=True, create=True, exclusive=True)


def open_database(path, *, check_same_thread):
    import sqlite3

    with _directory_chain(os.path.dirname(path), private=True):
        try:
            handle = _native_open(path, _READ, private=True)
        except FileNotFoundError:
            _close(_native_open(path, _WRITE, private=True, create=True))
            handle = _native_open(path, _READ, private=True)
        try:
            for suffix in ("-journal", "-wal", "-shm"):
                try:
                    _close(_native_open(os.fspath(path) + suffix, _READ, private=True))
                except FileNotFoundError:
                    pass
            return sqlite3.connect(path, check_same_thread=check_same_thread)
        finally:
            _close(handle)


def read_bounded(path, maximum, name, private):
    descriptor = open_read(path, private)
    with os.fdopen(descriptor, "rb") as stream:
        before = os.fstat(descriptor)
        changed = change_time(descriptor)
        if not stat.S_ISREG(before.st_mode) or before.st_size > maximum:
            raise ValueError(f"{name} is not a regular file within {maximum} bytes")
        value = stream.read(maximum + 1)
        linked = os.lstat(path)
        if (len(value) != before.st_size or changed != change_time(descriptor)
                or linked.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT
                or (before.st_dev, before.st_ino) != (linked.st_dev, linked.st_ino)):
            raise PermissionError(f"{name} changed while reading")
        return value
