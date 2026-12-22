#ifndef AppVersion
  #define AppVersion "0.3.5"
#endif

#define AppName "Paprika Lyrics"
#define AppPublisher "GZomeMain"
#define AppURL "https://github.com/GZomeMain/paprika-lyrics"
#define AppExeName "PaprikaLyrics.exe"
#define SourceDir "..\dist\PaprikaLyrics"

[Setup]
AppId={{8F6C2C4E-5B91-4A7D-9F3D-2C1B7A9E4D12}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher={#AppPublisher}
AppPublisherURL={#AppURL}
AppSupportURL={#AppURL}/issues
AppUpdatesURL={#AppURL}/releases
DefaultDirName={localappdata}\Programs\PaprikaLyrics
DefaultGroupName={#AppName}
AllowNoIcons=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
OutputDir=..\dist
OutputBaseFilename=PaprikaLyrics-Setup-windows-x64
SetupIconFile=..\assets\icon.ico
UninstallDisplayIcon={app}\{#AppExeName}
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
CloseApplications=yes
RestartApplications=no

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked
Name: "startup"; Description: "Start {#AppName} automatically with Windows"; GroupDescription: "Startup:"; Flags: unchecked

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\{#AppExeName}"; WorkingDir: "{app}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExeName}"; WorkingDir: "{app}"; Tasks: desktopicon

[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "PaprikaLyrics"; ValueData: """{app}\{#AppExeName}"""; Flags: uninsdeletevalue; Tasks: startup

[Run]
Filename: "{app}\{#AppExeName}"; Description: "{cm:LaunchProgram,{#StringChange(AppName, '&', '&&')}}"; Flags: nowait postinstall skipifsilent

[Code]
procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  UserStatePath: string;
  FallbackDir: string;
begin
  if (CurUninstallStep = usPostUninstall) and (not UninstallSilent) then
  begin
    UserStatePath := ExpandConstant('{app}\user_state.json');
    FallbackDir := ExpandConstant('{localappdata}\PaprikaLyrics');
    if FileExists(UserStatePath) or DirExists(FallbackDir) then
    begin
      if MsgBox('Do you also want to remove saved Paprika Lyrics settings and user data (user_state.json)?' + #13#10 +
                'Choose No to keep your settings for future installs.',
                mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES then
      begin
        if FileExists(UserStatePath) then DeleteFile(UserStatePath);
        if FileExists(ExpandConstant('{app}\lyrics_cache.json')) then DeleteFile(ExpandConstant('{app}\lyrics_cache.json'));
        if DirExists(ExpandConstant('{app}\.webview')) then DelTree(ExpandConstant('{app}\.webview'), True, True, True);
        if DirExists(ExpandConstant('{app}\logs')) then DelTree(ExpandConstant('{app}\logs'), True, True, True);
        if DirExists(FallbackDir) then DelTree(FallbackDir, True, True, True);
      end;
    end;
  end;
end;
