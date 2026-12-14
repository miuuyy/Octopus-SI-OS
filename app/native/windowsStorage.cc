#include <node_api.h>
#include <windows.h>
#include <aclapi.h>
#include <sddl.h>
#include <wtsapi32.h>
#include <string>
#include <vector>
#include <cstdio>
#include <cstring>
#include <cwchar>

namespace {
struct Handle {
    HANDLE value = INVALID_HANDLE_VALUE;
    ~Handle() { if (value != INVALID_HANDLE_VALUE && value != nullptr) CloseHandle(value); }
};

struct LocalMemory {
    void *value = nullptr;
    ~LocalMemory() { if (value) LocalFree(value); }
};

napi_value failure(napi_env env, const char *operation, DWORD error) {
    char text[320];
    std::snprintf(text, sizeof(text), "Windows %s failed (system error %lu)%s", operation, error,
        error == ERROR_INVALID_OWNER
        ? ". Your account must own this file or folder. Start Octopus without administrator privileges and use a Home owned by your account."
        : "");
    const char *code = error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND ? "ENOENT"
        : error == ERROR_ALREADY_EXISTS || error == ERROR_FILE_EXISTS ? "EEXIST"
        : error == ERROR_ACCESS_DENIED || error == ERROR_INVALID_OWNER ? "EACCES" : error == ERROR_DISK_FULL ? "ENOSPC"
        : error == ERROR_SHARING_VIOLATION ? "EBUSY" : "ERR_WINDOWS_STORAGE";
    napi_throw_error(env, code, text);
    return nullptr;
}

napi_value done(napi_env env) {
    napi_value result;
    if (napi_get_undefined(env, &result) != napi_ok) return nullptr;
    return result;
}

bool string_arg(napi_env env, napi_value value, std::wstring &result) {
    size_t length, copied;
    if (napi_get_value_string_utf16(env, value, nullptr, 0, &length) != napi_ok || length == 0 || length > 32760) return false;
    std::vector<char16_t> buffer(length + 1);
    if (napi_get_value_string_utf16(env, value, buffer.data(), length + 1, &copied) != napi_ok || copied != length) return false;
    result.assign(buffer.begin(), buffer.begin() + length);
    return result.find(L'\0') == std::wstring::npos;
}

bool path_arg(napi_env env, napi_value value, std::wstring &result) {
    if (!string_arg(env, value, result) || result.size() < 3 || result[1] != L':' || result[2] != L'\\'
        || !((result[0] >= L'A' && result[0] <= L'Z') || (result[0] >= L'a' && result[0] <= L'z'))
        || result.find_first_of(L":/", 2) != std::wstring::npos) return false;
    for (size_t offset = 3; offset < result.size();) {
        const size_t end = result.find(L'\\', offset);
        const std::wstring part = result.substr(offset, end - offset);
        if (part.empty() || part.back() == L'.' || part.back() == L' ') return false;
        if (end == std::wstring::npos) break;
        offset = end + 1;
    }
    result.insert(0, L"\\\\?\\");
    return true;
}

bool single_path(napi_env env, napi_callback_info info, std::wstring &result) {
    size_t count = 2;
    napi_value args[2];
    return napi_get_cb_info(env, info, &count, args, nullptr, nullptr) == napi_ok && count == 1
        && path_arg(env, args[0], result);
}

DWORD token_info(HANDLE token, TOKEN_INFORMATION_CLASS kind, std::vector<BYTE> &storage) {
    DWORD length = 0;
    if (GetTokenInformation(token, kind, nullptr, 0, &length) || GetLastError() != ERROR_INSUFFICIENT_BUFFER)
        return ERROR_INVALID_SID;
    storage.resize(length);
    if (!GetTokenInformation(token, kind, storage.data(), length, &length)) return GetLastError();
    return ERROR_SUCCESS;
}

DWORD caller_sid(std::vector<BYTE> &storage) {
    Handle token;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token.value)) return GetLastError();
    return token_info(token.value, TokenUser, storage);
}

// Node, SQLite and child processes create files without explicit owner descriptors.
// An elevated Windows process can default to the Administrators group even inside
// a user-owned directory. Set the default for this client before opening Home.
// Existing objects still have to pass the same exact owner and ACL checks.
DWORD use_user_file_owner() {
    std::vector<BYTE> user, owner;
    Handle token;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token.value)) return GetLastError();
    DWORD err = token_info(token.value, TokenUser, user);
    if (err) return err;
    err = token_info(token.value, TokenOwner, owner);
    if (err) return err;
    PSID sid = reinterpret_cast<TOKEN_USER *>(user.data())->User.Sid;
    PSID current = reinterpret_cast<TOKEN_OWNER *>(owner.data())->Owner;
    if (EqualSid(current, sid)) return ERROR_SUCCESS;
    if (!IsWellKnownSid(current, WinBuiltinAdministratorsSid)) return ERROR_INVALID_OWNER;

    Handle writable;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_DEFAULT | TOKEN_QUERY, &writable.value))
        return GetLastError();
    TOKEN_OWNER desired = {sid};
    if (!SetTokenInformation(writable.value, TokenOwner, &desired, sizeof(desired))) return GetLastError();
    err = token_info(writable.value, TokenOwner, owner);
    if (err) return err;
    return EqualSid(reinterpret_cast<TOKEN_OWNER *>(owner.data())->Owner, sid)
        ? ERROR_SUCCESS : ERROR_INVALID_OWNER;
}

napi_value configure_file_owner(napi_env env, napi_callback_info) {
    DWORD err = use_user_file_owner();
    return err ? failure(env, "default file owner", err) : done(env);
}

napi_value session_changes(napi_env env, napi_callback_info info, bool observe) {
    size_t count = 2, size;
    napi_value args[2];
    bool buffer;
    void *bytes;
    HWND window;
    if (napi_get_cb_info(env, info, &count, args, nullptr, nullptr) != napi_ok || count != 1
        || napi_is_buffer(env, args[0], &buffer) != napi_ok || !buffer
        || napi_get_buffer_info(env, args[0], &bytes, &size) != napi_ok || !bytes || size != sizeof(window))
        return failure(env, "session window argument", ERROR_INVALID_PARAMETER);
    std::memcpy(&window, bytes, sizeof(window));
    DWORD owner = 0;
    if (!GetWindowThreadProcessId(window, &owner) || owner != GetCurrentProcessId())
        return failure(env, "session window ownership", ERROR_INVALID_WINDOW_HANDLE);
    const BOOL ok = observe ? WTSRegisterSessionNotification(window, NOTIFY_FOR_THIS_SESSION)
                            : WTSUnRegisterSessionNotification(window);
    if (!ok) return failure(env, observe ? "observe session changes" : "release session changes", GetLastError());
    return done(env);
}

napi_value observe_session_changes(napi_env env, napi_callback_info info) {
    return session_changes(env, info, true);
}

napi_value release_session_changes(napi_env env, napi_callback_info info) {
    return session_changes(env, info, false);
}

bool registered_host_reader(HANDLE entry, BY_HANDLE_FILE_INFORMATION stat, PSID caller, PSID reader) {
    if (!(stat.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) {
        std::vector<wchar_t> buffer(32768);
        const DWORD size = GetFinalPathNameByHandleW(entry, buffer.data(), static_cast<DWORD>(buffer.size()), FILE_NAME_NORMALIZED);
        if (!size || size >= buffer.size()) return false;
        const std::wstring name(buffer.data(), size);
        const auto boundary = name.rfind(L'\\');
        if (boundary == std::wstring::npos) return false;
        Handle parent;
        parent.value = CreateFileW(name.substr(0, boundary).c_str(), FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, nullptr);
        if (parent.value == INVALID_HANDLE_VALUE || !GetFileInformationByHandle(parent.value, &stat)
            || !(stat.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) || (stat.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) return false;
    }
    const auto index = (static_cast<ULONGLONG>(stat.nFileIndexHigh) << 32) | stat.nFileIndexLow;
    LPWSTR sid = nullptr;
    if (!index || !ConvertSidToStringSidW(reader, &sid)) return false;
    LocalMemory reader_id{sid};
    const auto name = L"Local\\Octopus.ProcessAuthority.Reader." + std::to_wstring(stat.dwVolumeSerialNumber)
        + L"." + std::to_wstring(index) + L"." + sid;
    Handle scope;
    scope.value = OpenMutexW(READ_CONTROL, FALSE, name.c_str());
    if (!scope.value) return false;
    PSID owner = nullptr;
    LocalMemory descriptor;
    return GetSecurityInfo(scope.value, SE_KERNEL_OBJECT, OWNER_SECURITY_INFORMATION, &owner, nullptr,
        nullptr, nullptr, &descriptor.value) == ERROR_SUCCESS && owner && EqualSid(owner, caller);
}

DWORD check_private(const std::wstring &path, PSID caller, bool directory_only, bool file_owner_only = false, DWORD allowed_package_mask = 0, bool host_entry = false) {
    Handle handle;
    handle.value = CreateFileW(path.c_str(), READ_CONTROL | FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (handle.value == INVALID_HANDLE_VALUE) return GetLastError();
    BY_HANDLE_FILE_INFORMATION stat;
    if (!GetFileInformationByHandle(handle.value, &stat)) return GetLastError();
    if ((stat.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)
        || (!(stat.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) && (directory_only || stat.nNumberOfLinks != 1)))
        return ERROR_ACCESS_DENIED;
    if (file_owner_only && (stat.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) return ERROR_DIRECTORY;
    LocalMemory security;
    PSID owner = nullptr;
    PACL acl = nullptr;
    DWORD err = GetSecurityInfo(handle.value, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
        &owner, nullptr, &acl, nullptr, &security.value);
    if (err != ERROR_SUCCESS) return err;
    if (!owner || !EqualSid(owner, caller)) return ERROR_INVALID_OWNER;
    if (!acl || !IsValidAcl(acl)) return ERROR_ACCESS_DENIED;
    if (file_owner_only) return ERROR_SUCCESS;
    if (host_entry) allowed_package_mask = FILE_GENERIC_READ | ((stat.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) ? FILE_TRAVERSE : 0);
    const SID_IDENTIFIER_AUTHORITY packages = SECURITY_APP_PACKAGE_AUTHORITY;
    bool own_access = false;
    for (DWORD index = 0; index < acl->AceCount; ++index) {
        void *raw;
        if (!GetAce(acl, index, &raw)) return GetLastError();
        auto ace = static_cast<ACCESS_ALLOWED_ACE *>(raw);
        if (ace->Header.AceType != ACCESS_ALLOWED_ACE_TYPE || ace->Header.AceSize < sizeof(ACCESS_ALLOWED_ACE)) return ERROR_ACCESS_DENIED;
        PSID trustee = &ace->SidStart;
        if (EqualSid(trustee, caller)) {
            if (!(ace->Header.AceFlags & INHERIT_ONLY_ACE)) own_access = true;
        } else if (allowed_package_mask && (ace->Mask & ~allowed_package_mask) == 0 && IsValidSid(trustee)
            && *GetSidSubAuthorityCount(trustee) == 8 && *GetSidSubAuthority(trustee, 0) == 2
            && std::memcmp(GetSidIdentifierAuthority(trustee), &packages, sizeof(packages)) == 0) {
            if (host_entry && !registered_host_reader(handle.value, stat, caller, trustee)) return ERROR_ACCESS_DENIED;
            continue;
        } else if (!IsWellKnownSid(trustee, WinLocalSystemSid) && !IsWellKnownSid(trustee, WinBuiltinAdministratorsSid)) {
            return ERROR_ACCESS_DENIED;
        }
    }
    return own_access ? ERROR_SUCCESS : ERROR_ACCESS_DENIED;
}

napi_value assert_private(napi_env env, napi_callback_info info) {
    std::wstring path;
    if (!single_path(env, info, path)) return failure(env, "private path", ERROR_INVALID_PARAMETER);
    std::vector<BYTE> user;
    DWORD err = caller_sid(user);
    if (!err) err = check_private(path, reinterpret_cast<TOKEN_USER *>(user.data())->User.Sid, false);
    return err ? failure(env, "private access check", err) : done(env);
}

napi_value assert_private_host_entry(napi_env env, napi_callback_info info) {
    std::wstring path;
    if (!single_path(env, info, path)) return failure(env, "private host path", ERROR_INVALID_PARAMETER);
    std::vector<BYTE> user;
    DWORD err = caller_sid(user);
    if (!err) err = check_private(path, reinterpret_cast<TOKEN_USER *>(user.data())->User.Sid, false, false, 0, true);
    return err ? failure(env, "private host access check", err) : done(env);
}

napi_value assert_owned(napi_env env, napi_callback_info info) {
    std::wstring path;
    if (!single_path(env, info, path)) return failure(env, "file path", ERROR_INVALID_PARAMETER);
    std::vector<BYTE> user;
    DWORD err = caller_sid(user);
    if (!err) err = check_private(path, reinterpret_cast<TOKEN_USER *>(user.data())->User.Sid, false, true);
    return err ? failure(env, "file ownership", err) : done(env);
}

DWORD user_security(PSID sid, LocalMemory &descriptor, bool directory) {
    LPWSTR name = nullptr;
    if (!ConvertSidToStringSidW(sid, &name)) return GetLastError();
    const std::wstring sddl = std::wstring(L"O:") + name + (directory ? L"D:P(A;OICI;FA;;;" : L"D:P(A;;FA;;;") + name + L")";
    LocalFree(name);
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1, &descriptor.value, nullptr)) return GetLastError();
    return ERROR_SUCCESS;
}

napi_value empty_lock(napi_env env, napi_callback_info info, DWORD allowed_package_mask) {
    std::wstring path;
    if (!single_path(env, info, path)) return failure(env, "private lock path", ERROR_INVALID_PARAMETER);
    std::vector<BYTE> user;
    DWORD err = caller_sid(user);
    if (err) return failure(env, "current user", err);
    PSID sid = reinterpret_cast<TOKEN_USER *>(user.data())->User.Sid;
    LocalMemory descriptor;
    err = user_security(sid, descriptor, false);
    if (err) return failure(env, "private lock access", err);
    SECURITY_ATTRIBUTES attributes = {sizeof(SECURITY_ATTRIBUTES), descriptor.value, FALSE};
    Handle file;
    file.value = CreateFileW(path.c_str(), GENERIC_READ | GENERIC_WRITE,
        FILE_SHARE_READ | FILE_SHARE_WRITE, &attributes, CREATE_NEW,
        FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_WRITE_THROUGH, nullptr);
    if (file.value == INVALID_HANDLE_VALUE) {
        err = GetLastError();
        if (err != ERROR_FILE_EXISTS && err != ERROR_ALREADY_EXISTS) return failure(env, "private lock creation", err);
        file.value = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
            OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
        if (file.value == INVALID_HANDLE_VALUE) return failure(env, "private lock access", GetLastError());
    } else if (!FlushFileBuffers(file.value)) return failure(env, "private lock flush", GetLastError());
    BY_HANDLE_FILE_INFORMATION stat;
    if (!GetFileInformationByHandle(file.value, &stat)) return failure(env, "private lock inspection", GetLastError());
    if (stat.nFileSizeHigh || stat.nFileSizeLow || stat.nNumberOfLinks != 1
        || stat.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY))
        return failure(env, "private lock integrity", ERROR_INVALID_DATA);
    err = check_private(path, sid, false, false, allowed_package_mask);
    return err ? failure(env, "private lock access", err) : done(env);
}

napi_value publication_lock(napi_env env, napi_callback_info info) {
    return empty_lock(env, info, FILE_GENERIC_READ);
}

napi_value account_lock(napi_env env, napi_callback_info info) {
    return empty_lock(env, info, FILE_GENERIC_READ | FILE_GENERIC_WRITE | DELETE);
}

napi_value private_directory(napi_env env, napi_callback_info info) {
    size_t count = 3;
    napi_value args[3];
    std::wstring path;
    bool exclusive;
    if (napi_get_cb_info(env, info, &count, args, nullptr, nullptr) != napi_ok || count != 2
        || !path_arg(env, args[0], path) || napi_get_value_bool(env, args[1], &exclusive) != napi_ok)
        return failure(env, "private directory arguments", ERROR_INVALID_PARAMETER);
    std::vector<BYTE> user;
    DWORD err = caller_sid(user);
    if (err) return failure(env, "current user", err);
    PSID sid = reinterpret_cast<TOKEN_USER *>(user.data())->User.Sid;
    LocalMemory descriptor;
    err = user_security(sid, descriptor, true);
    if (err) return failure(env, "private directory access", err);
    SECURITY_ATTRIBUTES attributes = {sizeof(SECURITY_ATTRIBUTES), descriptor.value, FALSE};
    if (!CreateDirectoryW(path.c_str(), &attributes)) {
        err = GetLastError();
        if (exclusive || err != ERROR_ALREADY_EXISTS) return failure(env, "private directory creation", err);
    }
    err = check_private(path, sid, true);
    return err ? failure(env, "private directory access", err) : done(env);
}

napi_value sync_directory(napi_env env, napi_callback_info info) {
    std::wstring path;
    if (!single_path(env, info, path)) return failure(env, "directory path", ERROR_INVALID_PARAMETER);
    Handle handle;
    handle.value = CreateFileW(path.c_str(), GENERIC_WRITE | FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (handle.value == INVALID_HANDLE_VALUE) return failure(env, "open directory", GetLastError());
    FILE_ATTRIBUTE_TAG_INFO attributes;
    if (!GetFileInformationByHandleEx(handle.value, FileAttributeTagInfo, &attributes, sizeof(attributes)))
        return failure(env, "inspect directory", GetLastError());
    if (!(attributes.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) || attributes.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)
        return failure(env, "ordinary directory", ERROR_DIRECTORY);
    if (!FlushFileBuffers(handle.value)) return failure(env, "flush directory", GetLastError());
    return done(env);
}

napi_value move(napi_env env, napi_callback_info info) {
    size_t count = 4;
    napi_value args[4];
    std::wstring source, target;
    bool replace;
    if (napi_get_cb_info(env, info, &count, args, nullptr, nullptr) != napi_ok || count != 3
        || !path_arg(env, args[0], source) || !path_arg(env, args[1], target)
        || napi_get_value_bool(env, args[2], &replace) != napi_ok)
        return failure(env, "move arguments", ERROR_INVALID_PARAMETER);
    DWORD attributes = GetFileAttributesW(source.c_str());
    if (attributes == INVALID_FILE_ATTRIBUTES) return failure(env, "move source", GetLastError());
    if (attributes & FILE_ATTRIBUTE_REPARSE_POINT) return failure(env, "move source", ERROR_ACCESS_DENIED);
    if (!MoveFileExW(source.c_str(), target.c_str(), MOVEFILE_WRITE_THROUGH | (replace ? MOVEFILE_REPLACE_EXISTING : 0)))
        return failure(env, "write-through move", GetLastError());
    return done(env);
}

bool pipe_name(napi_env env, napi_callback_info info, std::wstring &name) {
    size_t count = 2;
    napi_value args[2];
    const std::wstring prefix = L"\\\\.\\pipe\\octopus-";
    return napi_get_cb_info(env, info, &count, args, nullptr, nullptr) == napi_ok && count == 1
        && string_arg(env, args[0], name) && !name.compare(0, prefix.size(), prefix)
        && name.size() == prefix.size() + 64 && name.find_first_not_of(L"0123456789abcdef", prefix.size()) == std::wstring::npos;
}

napi_value secure_owner_pipe(napi_env env, napi_callback_info info) {
    std::wstring name;
    if (!pipe_name(env, info, name)) return failure(env, "pipe path", ERROR_INVALID_PARAMETER);
    Handle pipe;
    pipe.value = CreateFileW(name.c_str(), READ_CONTROL | WRITE_DAC | GENERIC_READ | GENERIC_WRITE, 0,
        nullptr, OPEN_EXISTING, SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, nullptr);
    if (pipe.value == INVALID_HANDLE_VALUE) return failure(env, "open listener for access control", GetLastError());
    ULONG pid = 0;
    if (!GetNamedPipeServerProcessId(pipe.value, &pid)) return failure(env, "listener process", GetLastError());
    if (pid != GetCurrentProcessId()) return failure(env, "listener ownership", ERROR_ACCESS_DENIED);
    std::vector<BYTE> user;
    DWORD err = caller_sid(user);
    if (err != ERROR_SUCCESS) return failure(env, "listener user", err);
    PSID sid = reinterpret_cast<TOKEN_USER *>(user.data())->User.Sid;
    std::vector<BYTE> buffer(sizeof(ACL) + sizeof(ACCESS_ALLOWED_ACE) + GetLengthSid(sid) - sizeof(DWORD));
    PACL acl = reinterpret_cast<PACL>(buffer.data());
    if (!InitializeAcl(acl, static_cast<DWORD>(buffer.size()), ACL_REVISION)
        || !AddAccessAllowedAce(acl, ACL_REVISION, FILE_ALL_ACCESS, sid)) return failure(env, "listener ACL", GetLastError());
    err = SetSecurityInfo(pipe.value, SE_KERNEL_OBJECT, DACL_SECURITY_INFORMATION, nullptr, nullptr, acl, nullptr);
    if (err != ERROR_SUCCESS) return failure(env, "set listener access", err);
    LocalMemory descriptor;
    PACL verified = nullptr;
    err = GetSecurityInfo(pipe.value, SE_KERNEL_OBJECT, DACL_SECURITY_INFORMATION,
        nullptr, nullptr, &verified, nullptr, &descriptor.value);
    if (err != ERROR_SUCCESS) return failure(env, "read listener access", err);
    void *raw = nullptr;
    if (!verified || !IsValidAcl(verified) || verified->AceCount != 1 || !GetAce(verified, 0, &raw))
        return failure(env, "verify listener ACL", ERROR_ACCESS_DENIED);
    auto ace = static_cast<ACCESS_ALLOWED_ACE *>(raw);
    if (ace->Header.AceType != ACCESS_ALLOWED_ACE_TYPE || !EqualSid(&ace->SidStart, sid)
        || ace->Mask != FILE_ALL_ACCESS) return failure(env, "verify listener principal", ERROR_ACCESS_DENIED);
    return done(env);
}

napi_value pipe_identity(napi_env env, napi_callback_info info) {
    std::wstring name;
    napi_value result;
    if (!pipe_name(env, info, name)) return failure(env, "pipe path", ERROR_INVALID_PARAMETER);
    Handle pipe;
    pipe.value = CreateFileW(name.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING,
        SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, nullptr);
    if (pipe.value == INVALID_HANDLE_VALUE) {
        DWORD error = GetLastError();
        if (error != ERROR_FILE_NOT_FOUND && error != ERROR_PIPE_BUSY) return failure(env, "listener", error);
        if (napi_get_null(env, &result) != napi_ok) return nullptr;
        return result;
    }
    ULONG pid;
    if (!GetNamedPipeServerProcessId(pipe.value, &pid)) return failure(env, "listener process", GetLastError());
    Handle process;
    process.value = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!process.value) return failure(env, "listener identity", GetLastError());
    FILETIME created, exited, kernel, user;
    if (!GetProcessTimes(process.value, &created, &exited, &kernel, &user))
        return failure(env, "listener creation time", GetLastError());
    std::string key = std::to_string(pid) + ":" + std::to_string(created.dwHighDateTime) + ":" + std::to_string(created.dwLowDateTime);
    if (napi_create_string_utf8(env, key.c_str(), key.size(), &result) != napi_ok) return nullptr;
    return result;
}
}

NAPI_MODULE_INIT() {
    napi_property_descriptor methods[] = {
        {"configureFileOwner", nullptr, configure_file_owner, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"observeSessionChanges", nullptr, observe_session_changes, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"releaseSessionChanges", nullptr, release_session_changes, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"assertOwned", nullptr, assert_owned, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"accountLock", nullptr, account_lock, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"publicationLock", nullptr, publication_lock, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"assertPrivate", nullptr, assert_private, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"assertPrivateHostEntry", nullptr, assert_private_host_entry, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"privateDirectory", nullptr, private_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"syncDirectory", nullptr, sync_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"moveWriteThrough", nullptr, move, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"secureOwnerPipe", nullptr, secure_owner_pipe, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"pipeIdentity", nullptr, pipe_identity, nullptr, nullptr, nullptr, napi_default, nullptr},
    };
    if (napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods) != napi_ok) return nullptr;
    return exports;
}
