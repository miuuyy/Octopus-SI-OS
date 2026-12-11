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
begin
  Result := Pos(';' + Uppercase(Directory) + ';', ';' + Uppercase(Value) + ';');
end;

function WritePath(Value: String): Boolean;
begin
  if Value = '' then
    Result := RegDeleteValue(HKCU, 'Environment', 'Path')
  else
    Result := RegWriteExpandStringValue(HKCU, 'Environment', 'Path', Value);
end;

procedure RemoveCliDirectory;
var
  Directory, Value: String;
  Index: Integer;
begin
  if not RegQueryStringValue(HKCU, PathOwner, 'AddedPath', Directory) then exit;
  if CompareText(Directory, CliDirectory) <> 0 then exit;
  if not ReadPath(Value) then
    RaiseException('Cannot read your PATH to remove the Octopus CLI directory.');
  Index := EntryPosition(Value, Directory);
  if Index > 0 then begin
    if Index = 1 then
      Delete(Value, 1, Length(Directory) + 1)
    else
      Delete(Value, Index - 1, Length(Directory) + 1);
    if not WritePath(Value) then
      RaiseException('Cannot remove the Octopus CLI directory from your PATH.');
  end;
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
  if CurUninstallStep = usPostUninstall then RemoveCliDirectory;
end;
