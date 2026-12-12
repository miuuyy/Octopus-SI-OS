{
  "targets": [
    {
      "target_name": "octopus-filesystem",
      "sources": ["windowsStorage.cc"],
      "defines": ["NAPI_VERSION=8", "WIN32_LEAN_AND_MEAN", "NOMINMAX", "UNICODE", "_UNICODE", "_WIN32_WINNT=0x0A00"],
      "libraries": ["advapi32.lib", "kernel32.lib", "user32.lib", "wtsapi32.lib"],
      "win_delay_load_hook": "true"
    }
  ]
}
