#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <dwmapi.h>
#include <wtsapi32.h>
#include <ole2.h>
#include <uiautomation.h>
#include <algorithm>
#include <cstdint>
#include <cstdlib>
#include <cwchar>
#include <cwctype>
#include <iostream>
#include <iterator>
#include <string>
#include <vector>

using std::string;
using std::wstring;

namespace {
struct Handle {
    HANDLE value = nullptr;
    ~Handle() {
        if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value);
    }
};

template <typename T> struct ComObject {
    T *value = nullptr;
    ~ComObject() {
        if (value) value->Release();
    }
};

string quote(const wstring &source) {
    const auto length = static_cast<int>(source.size());
    const int size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, source.c_str(), length, nullptr, 0, nullptr, nullptr);
    if (size <= 0) return "\"\"";
    string utf8(static_cast<size_t>(size), '\0');
    if (!WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, source.c_str(), length, utf8.data(), size, nullptr, nullptr)) return "\"\"";
    string result = "\"";
    for (unsigned char c : utf8) {
        if (c == '\\' || c == '"') result += '\\';
        result += c < 32 ? ' ' : static_cast<char>(c);
    }
    return result + '"';
}

wstring lower(wstring s) {
    if (!s.empty()) CharLowerBuffW(s.data(), static_cast<DWORD>(s.size()));
    return s;
}

bool namedObject(HANDLE object, const wchar_t *name) {
    wchar_t buffer[128] = {};
    DWORD length = 0;
    return GetUserObjectInformationW(object, UOI_NAME, buffer, sizeof(buffer), &length) && _wcsicmp(name, buffer) == 0;
}

bool interactive(DWORD &session) {
    if (!ProcessIdToSessionId(GetCurrentProcessId(), &session) || !session ||
        !namedObject(GetProcessWindowStation(), L"WinSta0") ||
        !namedObject(GetThreadDesktop(GetCurrentThreadId()), L"Default")) return false;
    LPWSTR data = nullptr;
    DWORD size = 0;
    if (!WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, session, WTSConnectState, &data, &size)) return false;
    const bool active = size == sizeof(WTS_CONNECTSTATE_CLASS) && *reinterpret_cast<WTS_CONNECTSTATE_CLASS *>(data) == WTSActive;
    WTSFreeMemory(data);
    if (!active) return false;
    HDESK input = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
    if (!input) return false;
    const bool normal = namedObject(input, L"Default");
    CloseDesktop(input);
    return normal;
}

struct Principal {
    std::vector<unsigned char> sid;
    LUID logon{};
    bool identify(HANDLE process) {
        Handle token;
        if (!OpenProcessToken(process, TOKEN_QUERY, &token.value)) return false;
        TOKEN_STATISTICS stats{};
        DWORD size = 0;
        DWORD uiAccess = 0;
        TOKEN_ELEVATION elevated{};
        if (!GetTokenInformation(token.value, TokenStatistics, &stats, sizeof(stats), &size) ||
            !GetTokenInformation(token.value, TokenUIAccess, &uiAccess, sizeof(uiAccess), &size) || uiAccess ||
            !GetTokenInformation(token.value, TokenElevation, &elevated, sizeof(elevated), &size) || elevated.TokenIsElevated) return false;
        logon = stats.AuthenticationId;
        alignas(TOKEN_MANDATORY_LABEL) unsigned char label[sizeof(TOKEN_MANDATORY_LABEL) + SECURITY_MAX_SID_SIZE] = {};
        if (!GetTokenInformation(token.value, TokenIntegrityLevel, label, sizeof(label), &size)) return false;
        PSID integrity = reinterpret_cast<TOKEN_MANDATORY_LABEL *>(label)->Label.Sid;
        if (!IsValidSid(integrity) || *GetSidSubAuthorityCount(integrity) != 1 ||
            *GetSidSubAuthority(integrity, 0) != SECURITY_MANDATORY_MEDIUM_RID) return false;
        alignas(TOKEN_USER) unsigned char user[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE] = {};
        if (!GetTokenInformation(token.value, TokenUser, user, sizeof(user), &size)) return false;
        PSID source = reinterpret_cast<TOKEN_USER *>(user)->User.Sid;
        if (!IsValidSid(source)) return false;
        sid.resize(GetLengthSid(source));
        return CopySid(static_cast<DWORD>(sid.size()), sid.data(), source) != FALSE;
    }
    bool matches(const Principal &other) const {
        return other.sid == sid && other.logon.HighPart == logon.HighPart && other.logon.LowPart == logon.LowPart;
    }
};

bool allowed(const wstring &file) {
    static const wchar_t *const blocked[] = {
        L"octopus", L"cua-driver", L"octopus-windows-desktop", L"explorer", L"taskmgr", L"control", L"regedit",
        L"cmd", L"powershell", L"powershell_ise", L"pwsh", L"windowsterminal", L"wt", L"conhost", L"openconsole",
        L"wscript", L"cscript", L"mshta", L"rundll32", L"mmc", L"mstsc", L"msrdc", L"runas", L"utilman", L"osk",
        L"consent", L"logonui", L"lockapp", L"credentialuibroker", L"winlogon", L"securityhealthsystray",
        L"sechealthui", L"systemsettings", L"applicationframehost", L"microsoft.aad.brokerplugin", L"accountscontrolhost",
        L"startmenuexperiencehost", L"shellexperiencehost", L"searchhost", L"searchapp", L"textinputhost", L"runtimebroker",
        L"keepass", L"keepassxc", L"1password", L"bitwarden", L"lastpass", L"dashlane", L"protonpass"
    };
    if (file.size() < 5 || file.substr(file.size() - 4) != L".exe") return false;
    const auto stem = file.substr(0, file.size() - 4);
    return std::none_of(std::begin(blocked), std::end(blocked), [&](const wchar_t *blockedName) { return stem == blockedName; });
}

string filetime(FILETIME t) {
    return std::to_string((static_cast<uint64_t>(t.dwHighDateTime) << 32) | t.dwLowDateTime);
}

struct Application {
    wstring path;
    wstring name;
    string fileId;
    bool identify(const wstring &input) {
        if (input.size() < 7 || input.size() > 2048 || !iswalpha(input[0]) || input.substr(1, 2) != L":\\" ||
            input.find_first_of(L"\"/\r\n", 0) != wstring::npos || input.find(L':', 2) != wstring::npos ||
            GetDriveTypeW(input.substr(0, 3).c_str()) != DRIVE_FIXED) return false;
        Handle file{ CreateFileW(input.c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                                 nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr) };
        BY_HANDLE_FILE_INFORMATION info{};
        if (file.value == INVALID_HANDLE_VALUE || !GetFileInformationByHandle(file.value, &info) ||
            (info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) != 0 ||
            (!info.nFileIndexHigh && !info.nFileIndexLow)) return false;
        wchar_t canonical[2053] = {};
        const auto n = GetFinalPathNameByHandleW(file.value, canonical, ARRAYSIZE(canonical), FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
        if (n < 8 || n >= ARRAYSIZE(canonical) || wstring(canonical, 4) != L"\\\\?\\") return false;
        path = canonical + 4;
        if (_wcsicmp(path.c_str(), input.c_str()) != 0) return false;
        const auto base = path.substr(path.rfind(L'\\') + 1);
        if (!allowed(lower(base))) return false;
        name = base.substr(0, base.size() - 4);
        fileId = std::to_string(info.dwVolumeSerialNumber) + "-" + std::to_string(info.nFileIndexHigh) + "-" +
                 std::to_string(info.nFileIndexLow) + "-" + std::to_string(info.nFileSizeHigh) + "-" +
                 std::to_string(info.nFileSizeLow) + "-" + filetime(info.ftLastWriteTime);
        return true;
    }
    string fields() const {
        return "\"path\":" + quote(path) + ",\"name\":" + quote(name) + ",\"file_id\":\"" + fileId + "\"";
    }
};

bool inspectable(HWND window) {
    if (FAILED(CoInitializeEx(nullptr, COINIT_MULTITHREADED))) return false;
    const bool ok = [&] {
        ComObject<IUIAutomation2> automation;
        if (FAILED(CoCreateInstance(__uuidof(CUIAutomation8), nullptr, CLSCTX_INPROC_SERVER,
                                   __uuidof(IUIAutomation2), reinterpret_cast<void **>(&automation.value))) ||
            FAILED(automation.value->put_ConnectionTimeout(1500)) || FAILED(automation.value->put_TransactionTimeout(1500))) return false;
        ComObject<IUIAutomationElement> root;
        if (FAILED(automation.value->ElementFromHandle(window, &root.value)) || !root.value) return false;
        VARIANT secret{};
        secret.vt = VT_BOOL;
        secret.boolVal = VARIANT_TRUE;
        ComObject<IUIAutomationCondition> condition;
        ComObject<IUIAutomationElement> match;
        return SUCCEEDED(automation.value->CreatePropertyCondition(UIA_IsPasswordPropertyId, secret, &condition.value)) &&
               condition.value && SUCCEEDED(root.value->FindFirst(TreeScope_Subtree, condition.value, &match.value)) && !match.value;
    }();
    CoUninitialize();
    return ok;
}

bool protectedTitle(const wstring &title) {
    const auto text = lower(title);
    static const wchar_t *const privateTerms[] = {
        L"sign in", L"sign-in", L"log in", L"login", L"password", L"passkey", L"credential",
        L"verification code", L"authenticator", L"security key", L"windows security", L"account control",
        L"парол", L"вход в учетную запись", L"войти в аккаунт", L"безопасность windows"
    };
    return std::any_of(std::begin(privateTerms), std::end(privateTerms),
                       [&](const wchar_t *word) { return text.find(word) != wstring::npos; });
}

bool visible(HWND window, RECT &frame) {
    DWORD cloaked = 0;
    return IsWindowVisible(window) && !IsIconic(window) &&
           SUCCEEDED(DwmGetWindowAttribute(window, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) && !cloaked &&
           SUCCEEDED(DwmGetWindowAttribute(window, DWMWA_EXTENDED_FRAME_BOUNDS, &frame, sizeof(frame))) &&
           frame.right > frame.left + 2 && frame.bottom > frame.top + 2;
}

struct Session {
    Principal self;
    DWORD id = 0;
    bool ready() {
        return interactive(id) && self.identify(GetCurrentProcess());
    }
};

struct Window {
    Application app;
    DWORD pid = 0;
    DWORD thread = 0;
    wstring title;
    string generation;
    RECT frame{};
    UINT dpi = 0;
    DWORD lastInput = 0;
    HWND focus = nullptr;
    HWND window = nullptr;
    bool identify(HWND candidate, const Session &session) {
        window = candidate;
        if (!window || window == GetShellWindow() || window == GetDesktopWindow() ||
            GetAncestor(window, GA_ROOT) != window || !IsWindowEnabled(window) ||
            (GetWindowLongPtrW(window, GWL_EXSTYLE) & (WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE)) ||
            !visible(window, frame) || !MonitorFromRect(&frame, MONITOR_DEFAULTTONULL)) return false;
        DWORD affinity = WDA_NONE;
        if (GetWindowDisplayAffinity(window, &affinity)) {
            if (affinity != WDA_NONE) return false;
        } else if (GetWindowLongPtrW(window, GWL_EXSTYLE) & WS_EX_LAYERED) return false;
        thread = GetWindowThreadProcessId(window, &pid);
        DWORD sessionId = 0;
        if (!thread || !pid || !ProcessIdToSessionId(pid, &sessionId) || session.id != sessionId) return false;
        Handle process{ OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid) };
        Principal owner;
        FILETIME birth{}, exit{}, kernel{}, user{};
        if (!process.value || !owner.identify(process.value) || !session.self.matches(owner) ||
            !GetProcessTimes(process.value, &birth, &exit, &kernel, &user)) return false;
        wchar_t image[2049] = {};
        DWORD capacity = ARRAYSIZE(image);
        if (!QueryFullProcessImageNameW(process.value, 0, image, &capacity) || !app.identify(image)) return false;
        wchar_t text[1025] = {};
        const int length = GetWindowTextW(window, text, ARRAYSIZE(text));
        if (length <= 0 || length >= static_cast<int>(ARRAYSIZE(text) - 1) || protectedTitle(text)) return false;
        title = text;
        const auto atom = GetClassLongPtrW(window, GCW_ATOM);
        dpi = GetDpiForWindow(window);
        LASTINPUTINFO input{};
        input.cbSize = sizeof(input);
        GUITHREADINFO gui{};
        gui.cbSize = sizeof(gui);
        if (!atom || !dpi || !GetLastInputInfo(&input) || !GetGUIThreadInfo(thread, &gui) ||
            WaitForSingleObject(process.value, 0) != WAIT_TIMEOUT) return false;
        lastInput = input.dwTime;
        focus = gui.hwndFocus;
        generation = std::to_string(sessionId) + "-" + std::to_string(pid) + "-" + filetime(birth) + "-" +
                     std::to_string(thread) + "-" + std::to_string(atom) + "-" + app.fileId;
        return true;
    }
    string json() const {
        return "{" + app.fields() + ",\"window_id\":" + std::to_string(reinterpret_cast<uintptr_t>(window)) +
               ",\"pid\":" + std::to_string(pid) + ",\"generation\":\"" + generation + "\",\"title\":" + quote(title) +
               ",\"left\":" + std::to_string(frame.left) + ",\"top\":" + std::to_string(frame.top) +
               ",\"width\":" + std::to_string(frame.right - frame.left) +
               ",\"height\":" + std::to_string(frame.bottom - frame.top) + ",\"dpi\":" + std::to_string(dpi) +
               ",\"last_input\":" + std::to_string(lastInput) +
               ",\"focus\":" + std::to_string(reinterpret_cast<uintptr_t>(focus)) + "}";
    }
    bool focused() const {
        GUITHREADINFO info{};
        info.cbSize = sizeof(info);
        return GetForegroundWindow() == window && GetGUIThreadInfo(thread, &info) && info.hwndActive == window &&
               (!info.hwndFocus || GetAncestor(info.hwndFocus, GA_ROOT) == window) && !info.hwndCapture &&
               (info.flags & (GUI_INMOVESIZE | GUI_INMENUMODE | GUI_POPUPMENUMODE | GUI_SYSTEMMENUMODE)) == 0;
    }
    bool unobscured() const {
        RECT intersection{};
        unsigned checked = 0;
        for (auto other = GetWindow(window, GW_HWNDPREV); other; other = GetWindow(other, GW_HWNDPREV)) {
            if (++checked > 512) return false;
            RECT otherFrame{};
            if (visible(other, otherFrame) && IntersectRect(&intersection, &frame, &otherFrame)) return false;
        }
        return true;
    }
    bool belongs(int x, int y) const {
        if (x < 0 || y < 0 || x >= frame.right - frame.left - 2 || y >= frame.bottom - frame.top - 2) return false;
        POINT p{frame.left + 1 + x, frame.top + 1 + y};
        return MonitorFromPoint(p, MONITOR_DEFAULTTONULL) && GetAncestor(WindowFromPoint(p), GA_ROOT) == window;
    }
};

struct Inventory {
    Session session;
    DWORD count = 0;
    static BOOL CALLBACK collect(HWND window, LPARAM context) {
        auto &inventory = *reinterpret_cast<Inventory *>(context);
        Window record;
        if (record.identify(window, inventory.session)) {
            std::cout << record.json() << '\n';
            ++inventory.count;
        }
        return inventory.count < 128;
    }
    static void applications(REGSAM view) {
        HKEY root = nullptr;
        if (RegOpenKeyExW(HKEY_LOCAL_MACHINE, L"SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths", 0,
                          KEY_ENUMERATE_SUB_KEYS | KEY_QUERY_VALUE | view, &root) != ERROR_SUCCESS) return;
        for (DWORD index = 0; index < 512; ++index) {
            wchar_t key[256] = {};
            DWORD length = ARRAYSIZE(key);
            const auto status = RegEnumKeyExW(root, index, key, &length, nullptr, nullptr, nullptr, nullptr);
            if (status == ERROR_NO_MORE_ITEMS) break;
            if (status != ERROR_SUCCESS || !allowed(lower(key))) continue;
            wchar_t path[2050] = {};
            DWORD bytes = sizeof(path);
            if (RegGetValueW(root, key, nullptr, RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ, nullptr, path, &bytes) != ERROR_SUCCESS) continue;
            wstring value(path);
            if (value.size() > 2 && value.front() == '"' && value.back() == '"') value = value.substr(1, value.size() - 2);
            Application app;
            if (!app.identify(value) || _wcsicmp((app.name + L".exe").c_str(), key) != 0) continue;
            std::cout << "{" << app.fields() << ",\"can_launch\":true}\n";
        }
        RegCloseKey(root);
    }
};

bool number(const wchar_t *s, unsigned long long &value) {
    if (!*s || wcsspn(s, L"0123456789") != wcslen(s)) return false;
    wchar_t *end = nullptr;
    value = wcstoull(s, &end, 10);
    return end && !*end && value <= UINT32_MAX;
}

bool points(const Window &target, int argc, wchar_t **argv) {
    if (argc == 4) return true;
    unsigned long long p[4] = {};
    for (int i = 4; i < argc; ++i) {
        if (!number(argv[i], p[i - 4]) || p[i - 4] > 65535) return false;
    }
    const int x = static_cast<int>(p[0]), y = static_cast<int>(p[1]);
    if (argc == 6) return target.belongs(x, y);
    const int dx = static_cast<int>(p[2]) - x, dy = static_cast<int>(p[3]) - y;
    const int distance = std::max(std::abs(dx), std::abs(dy));
    if (!distance) return false;
    for (int i = 0; i <= distance; i += 4) {
        if (!target.belongs(x + static_cast<int>(static_cast<int64_t>(dx) * i / distance),
                            y + static_cast<int>(static_cast<int64_t>(dy) * i / distance))) return false;
    }
    return target.belongs(x + dx, y + dy);
}
}

int wmain(int argc, wchar_t **argv) {
    const wstring mode = argc > 1 ? argv[1] : L"";
    if (mode == L"--session" && argc == 2) {
        Session session;
        if (!session.self.identify(GetCurrentProcess())) return 7;
        if (!interactive(session.id)) return 3;
        std::cout << "{\"interactive\":true}\n";
        return 0;
    }
    const bool list = mode == L"--inventory" && argc == 2;
    const bool apps = mode == L"--applications" && argc == 2;
    const bool select = mode == L"--window" && argc == 3;
    const bool prepare = mode == L"--prepare" && argc == 4;
    const bool observe = mode == L"--observe" && argc == 4;
    const bool input = mode == L"--input" && (argc == 4 || argc == 6 || argc == 8);
    unsigned long long id = 0;
    if (!list && !apps && ((!select && !prepare && !observe && !input) || !number(argv[2], id) || !id)) return 2;
    Inventory inventory;
    if (!SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) || !inventory.session.ready()) return 3;
    if (list || apps) {
        if (list && !EnumWindows(Inventory::collect, reinterpret_cast<LPARAM>(&inventory)) && inventory.count < 128) return 3;
        Inventory::applications(KEY_WOW64_64KEY);
        Inventory::applications(KEY_WOW64_32KEY);
        return 0;
    }
    Window target;
    const auto window = reinterpret_cast<HWND>(static_cast<uintptr_t>(id));
    if (!target.identify(window, inventory.session)) return 4;
    if (!select) {
        if (wstring(target.generation.begin(), target.generation.end()) != argv[3]) return 4;
        if (!prepare && !target.focused()) return 5;
        if (!inspectable(window)) return 6;
        Window current;
        if (!inventory.session.ready()) return 3;
        if (!current.identify(window, inventory.session) || current.json() != target.json()) return 4;
        if (!prepare && (!current.focused() || !current.unobscured() || !points(current, argc, argv))) return 5;
    }
    std::cout << target.json() << '\n';
    return 0;
}
