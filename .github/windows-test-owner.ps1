if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$IsWindows) {
    throw 'Windows storage checks require an isolated GitHub-hosted Windows runner.'
}

function Get-OctopusTestFileOwner {
    $file = [IO.Path]::GetTempFileName()
    try {
        return (Get-Acl -LiteralPath $file).GetOwner([Security.Principal.SecurityIdentifier])
    } finally {
        Remove-Item -LiteralPath $file
    }
}

$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$owner = Get-OctopusTestFileOwner
if (!$owner.Equals($user)) {
    if (!$owner.IsWellKnown([Security.Principal.WellKnownSidType]::BuiltinAdministratorsSid)) {
        throw 'Runner created a file with an unexpected owner.'
    }
    Write-Host 'Runner defaults to Administrators ownership. Use the current user for new files in this test process.'
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;

public static class OctopusTestOwner {
    [DllImport("advapi32.dll", SetLastError=true)]
    private static extern bool SetTokenInformation(SafeAccessTokenHandle token, int informationClass, ref IntPtr owner, int size);

    public static void UseCurrentUser() {
        const int TokenOwner = 4;
        using (var identity = WindowsIdentity.GetCurrent(TokenAccessLevels.Query | TokenAccessLevels.AdjustDefault)) {
            var user = identity.User;
            var bytes = new byte[user.BinaryLength];
            user.GetBinaryForm(bytes, 0);
            var pinned = GCHandle.Alloc(bytes, GCHandleType.Pinned);
            try {
                var owner = pinned.AddrOfPinnedObject();
                if (!SetTokenInformation(identity.AccessToken, TokenOwner, ref owner, IntPtr.Size))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
            } finally {
                pinned.Free();
            }
        }
    }
}
'@
    [OctopusTestOwner]::UseCurrentUser()
}
if (!(Get-OctopusTestFileOwner).Equals($user)) { throw 'The test user must own its files.' }
Write-Host 'Verified current-user file ownership.'
