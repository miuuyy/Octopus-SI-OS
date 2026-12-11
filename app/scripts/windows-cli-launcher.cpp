#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>

#include <cstdio>
#include <filesystem>
#include <string>

namespace {

int fail(const char* operation, DWORD code) {
    std::fprintf(stderr, "Octopus: %s failed (Windows error %lu).\n", operation, code);
    return 1;
}

void append_argument(std::wstring& line, const wchar_t* value) {
    if (!line.empty()) line.push_back(L' ');
    line.push_back(L'"');
    size_t slashes = 0;
    for (const wchar_t* current = value; *current; ++current) {
        if (*current == L'\\') {
            ++slashes;
            continue;
        }
        line.append(*current == L'"' ? slashes * 2 + 1 : slashes, L'\\');
        line.push_back(*current);
        slashes = 0;
    }
    line.append(slashes * 2, L'\\');
    line.push_back(L'"');
}

BOOL WINAPI wait_for_terminal(DWORD event) {
    return event == CTRL_C_EVENT || event == CTRL_BREAK_EVENT;
}

}

int wmain(int argc, wchar_t** argv) {
    std::wstring executable(32768, L'\0');
    const DWORD length = GetModuleFileNameW(nullptr, executable.data(), static_cast<DWORD>(executable.size()));
    if (!length || length >= executable.size()) return fail("locating the launcher", GetLastError());
    executable.resize(length);
    const auto installation = std::filesystem::path(executable).parent_path().parent_path() / L"resources" / L"app";
    const auto node = installation / L"bin" / L"node.exe";
    const auto cli = installation / L"cli" / L"index.cjs";
    if (!SetEnvironmentVariableW(L"OCTOPUS_INSTALLATION_ROOT", installation.c_str()) ||
        !SetEnvironmentVariableW(L"OCTOPUS_NODE", node.c_str())) {
        return fail("selecting the installed runtime", GetLastError());
    }
    std::wstring command;
    append_argument(command, node.c_str());
    append_argument(command, cli.c_str());
    for (int i = 1; i < argc; ++i) append_argument(command, argv[i]);
    if (command.size() >= 32767) {
        std::fputs("Octopus: the command line is too long. Use 'octopus exec -' to read the prompt from stdin.\n", stderr);
        return 1;
    }

    STARTUPINFOW startup{};
    startup.cb = static_cast<DWORD>(sizeof(startup));
    startup.dwFlags = STARTF_USESTDHANDLES;
    startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    startup.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
    startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    PROCESS_INFORMATION process{};
    DWORD console_pid;
    if (GetConsoleProcessList(&console_pid, 1) && !SetConsoleCtrlHandler(wait_for_terminal, TRUE)) {
        return fail("registering console controls", GetLastError());
    }
    if (!CreateProcessW(node.c_str(), command.data(), nullptr, nullptr, TRUE, 0, nullptr, nullptr, &startup, &process)) {
        return fail("starting the bundled terminal client", GetLastError());
    }
    CloseHandle(process.hThread);
    DWORD code = 1;
    const bool ok = WaitForSingleObject(process.hProcess, INFINITE) == WAIT_OBJECT_0 &&
                    GetExitCodeProcess(process.hProcess, &code);
    const DWORD error = ok ? ERROR_SUCCESS : GetLastError();
    CloseHandle(process.hProcess);
    return ok ? static_cast<int>(code) : fail("waiting for the terminal client", error);
}
