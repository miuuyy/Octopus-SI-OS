[Setup]
AppId={#ProductAppId}
AppName=Octopus
AppVersion={#ProductVersion}
AppPublisher=Octopus
AppPublisherURL=https://github.com/miuuyy/Octopus-SI-OS
AppSupportURL=https://github.com/miuuyy/Octopus-SI-OS/issues
VersionInfoVersion={#ProductVersion}.0
VersionInfoDescription=Octopus Setup
VersionInfoCompany=Octopus
DefaultDirName={localappdata}\Programs\Octopus
DisableDirPage=yes
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64os
ArchitecturesInstallIn64BitMode=x64os
MinVersion=10.0.19041
WizardStyle=modern
Compression=lzma2/fast
SolidCompression=yes
SetupIconFile={#ProductRoot}\resources\octopus.ico
UninstallDisplayIcon={app}\Octopus.exe
ChangesEnvironment=yes
CloseApplications=yes
RestartApplications=no
SetupLogging=yes

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; Flags: unchecked
Name: "clipath"; Description: "Add the octopus command to my PATH for new terminals"

[Files]
Source: "{#ProductRoot}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{userprograms}\Octopus"; Filename: "{app}\Octopus.exe"; WorkingDir: "{app}"; AppUserModelID: "{#ProductAppId}"
Name: "{userdesktop}\Octopus"; Filename: "{app}\Octopus.exe"; WorkingDir: "{app}"; AppUserModelID: "{#ProductAppId}"; Tasks: desktopicon

[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\App Paths\Octopus.exe"; ValueType: string; ValueName: ""; ValueData: "{app}\Octopus.exe"; Flags: uninsdeletekey

[Run]
Filename: "{app}\Octopus.exe"; WorkingDir: "{app}"; Description: "Open Octopus"; Flags: postinstall nowait skipifsilent

[Code]
const
  PathOwner = 'Software\Octopus\Installer';
  TokenQuery = $0008;
  TokenAdjustDefault = $0080;
  TokenUser = 1;
  TokenOwner = 4;
  AdministratorsSid = 26;

type
  TTokenInfo = array[0..31] of LongWord;

function CurrentProcess: THandle;
  external 'GetCurrentProcess@kernel32.dll stdcall setuponly';
function OpenProcessToken(Process: THandle; Access: LongWord; var Token: THandle): Boolean;
  external 'OpenProcessToken@advapi32.dll stdcall setuponly';
function CloseToken(Token: THandle): Boolean;
  external 'CloseHandle@kernel32.dll stdcall setuponly';
function ReadTokenInfo(Token: THandle; Kind: Integer; var Info: TTokenInfo; Size: LongWord; var Written: LongWord): Boolean;
  external 'GetTokenInformation@advapi32.dll stdcall setuponly';
function SetTokenOwner(Token: THandle; Kind: Integer; var Sid: LongWord; Size: LongWord): Boolean;
  external 'SetTokenInformation@advapi32.dll stdcall setuponly';
function EqualSid(A, B: LongWord): Boolean;
  external 'EqualSid@advapi32.dll stdcall setuponly';
function IsWellKnownSid(Sid: LongWord; Kind: Integer): Boolean;
  external 'IsWellKnownSid@advapi32.dll stdcall setuponly';

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Token: THandle;
  User, Owner: TTokenInfo;
  Written: LongWord;
begin
  Result := 'Windows could not set your account as the owner of new Octopus files.';
  if not OpenProcessToken(CurrentProcess, TokenQuery or TokenAdjustDefault, Token) then exit;
  try
    if not ReadTokenInfo(Token, TokenUser, User, SizeOf(User), Written) then exit;
    if not ReadTokenInfo(Token, TokenOwner, Owner, SizeOf(Owner), Written) then exit;
    if not EqualSid(User[0], Owner[0]) then begin
      if not IsWellKnownSid(Owner[0], AdministratorsSid) then exit;
      if not SetTokenOwner(Token, TokenOwner, User[0], SizeOf(User[0])) then exit;
      if not ReadTokenInfo(Token, TokenOwner, Owner, SizeOf(Owner), Written) then exit;
      if not EqualSid(User[0], Owner[0]) then exit;
    end;
    Result := '';
  finally
    CloseToken(Token);
  end;
end;

function CliDirectory: String;
begin
  Result := ExpandConstant('{app}\cli-bin');
end;

function ReadPath(var Value: String): Boolean;
begin
  Value := '';
  Result := not RegValueExists(HKCU, 'Environment', 'Path') or
    RegQueryStringValue(HKCU, 'Environment', 'Path', Value);
end;

function EntryPosition(Value, Directory: String): Integer;
var
  First, Last: Integer;
begin
  Result := 0;
  First := 1;
  Value := Value + ';';
  for Last := 1 to Length(Value) do begin
    if Value[Last] = ';' then begin
      if CompareText(Copy(Value, First, Last - First), Directory) = 0 then begin
        Result := First;
        exit;
      end;
      First := Last + 1;
    end;
  end;
end;

function WritePath(Value: String): Boolean;
var
  Written: String;
begin
  if Value = '' then
    Result := RegDeleteValue(HKCU, 'Environment', 'Path')
  else
    Result := RegWriteExpandStringValue(HKCU, 'Environment', 'Path', Value);
  if Result then
    Result := ReadPath(Written) and (Written = Value);
end;

procedure RemoveCliDirectory;
var
  Directory, Value: String;
  Index: Integer;
begin
  if not RegValueExists(HKCU, PathOwner, 'AddedPath') then begin
    Log('Octopus CLI has no installer-owned PATH entry.');
    exit;
  end;
  if not RegQueryStringValue(HKCU, PathOwner, 'AddedPath', Directory) then
    RaiseException('Cannot read the installed Octopus CLI directory.');
  if CompareText(Directory, CliDirectory) <> 0 then begin
    Log('Octopus CLI PATH entry belongs to another installation.');
    exit;
  end;
  if not ReadPath(Value) then
    RaiseException('Cannot read your PATH to remove the Octopus CLI directory.');
  Index := EntryPosition(Value, Directory);
  if Index > 0 then begin
    if Index = 1 then
      Value := Copy(Value, Length(Directory) + 2, Length(Value))
    else
      Value := Copy(Value, 1, Index - 2) + Copy(Value, Index + Length(Directory), Length(Value));
    if not WritePath(Value) then
      RaiseException('Cannot remove the Octopus CLI directory from your PATH.');
    Log('Octopus CLI verified removal of the installer-owned PATH entry.');
  end else
    Log('Octopus CLI PATH entry was already absent.');
  RegDeleteValue(HKCU, PathOwner, 'AddedPath');
  RegDeleteKeyIfEmpty(HKCU, PathOwner);
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Value, Directory: String;
begin
  if CurStep <> ssPostInstall then exit;
  if not WizardIsTaskSelected('clipath') then begin
    RemoveCliDirectory;
    exit;
  end;
  Directory := CliDirectory;
  if not ReadPath(Value) then RaiseException('Cannot read your PATH.');
  if EntryPosition(Value, Directory) <> 0 then exit;
  if (Pos(';', Directory) <> 0) or (Pos('%', Directory) <> 0) then
    RaiseException('This installation folder cannot be added to PATH. Uncheck the CLI option or choose another folder.');
  if Value <> '' then Value := Value + ';';
  if not RegWriteStringValue(HKCU, PathOwner, 'AddedPath', Directory) then
    RaiseException('Cannot record the Octopus CLI directory.');
  if not WritePath(Value + Directory) then begin
    RegDeleteValue(HKCU, PathOwner, 'AddedPath');
    RaiseException('Cannot add the Octopus CLI directory to your PATH.');
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usUninstall then RemoveCliDirectory;
end;
