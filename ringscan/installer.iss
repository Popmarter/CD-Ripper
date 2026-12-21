; Windows-installer voor CD-Matrix Scanner (Inno Setup 6). Wordt gebouwd in de workflow 'ringscan'.
; Installeert per gebruiker (geen beheerdersrechten nodig) met een snelkoppeling in het Startmenu.
#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif

[Setup]
AppId={{6C1B7E52-3B7A-4C5E-9E0B-CD81A9B2E7F1}
AppName=CD-Matrix Scanner
AppVersion={#AppVersion}
AppPublisher=CD-Matrix Scanner
DefaultDirName={autopf}\CD-Matrix Scanner
DefaultGroupName=CD-Matrix Scanner
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
OutputDir=dist
OutputBaseFilename=CD-Matrix-Scanner-setup-{#AppVersion}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
UninstallDisplayIcon={app}\CD-Matrix-Scanner.exe

[Languages]
Name: "dutch"; MessagesFile: "compiler:Languages\Dutch.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
Source: "dist\CD-Matrix-Scanner\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\CD-Matrix Scanner"; Filename: "{app}\CD-Matrix-Scanner.exe"
Name: "{group}\CD-Matrix Scanner verwijderen"; Filename: "{uninstallexe}"
Name: "{autodesktop}\CD-Matrix Scanner"; Filename: "{app}\CD-Matrix-Scanner.exe"; Tasks: desktopicon

[InstallDelete]
; Oude naam (tot en met 0.7.1): snelkoppelingen en exe weghalen.
Type: filesandordirs; Name: "{autoprograms}\CD-binnenring"
Type: files; Name: "{autodesktop}\CD-binnenring.lnk"
Type: files; Name: "{app}\CD-binnenring.exe"

[Run]
Filename: "{app}\CD-Matrix-Scanner.exe"; Description: "{cm:LaunchProgram,CD-Matrix Scanner}"; Flags: nowait postinstall skipifsilent
