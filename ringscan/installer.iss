; Windows-installer voor CD-binnenring (Inno Setup 6). Wordt gebouwd in de workflow 'ringscan'.
; Installeert per gebruiker (geen beheerdersrechten nodig) met een snelkoppeling in het Startmenu.
#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif

[Setup]
AppId={{6C1B7E52-3B7A-4C5E-9E0B-CD81A9B2E7F1}
AppName=CD-binnenring
AppVersion={#AppVersion}
AppPublisher=CD-binnenring
DefaultDirName={autopf}\CD-binnenring
DefaultGroupName=CD-binnenring
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
OutputDir=dist
OutputBaseFilename=CD-binnenring-setup-{#AppVersion}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
UninstallDisplayIcon={app}\CD-binnenring.exe

[Languages]
Name: "dutch"; MessagesFile: "compiler:Languages\Dutch.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
Source: "dist\CD-binnenring\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\CD-binnenring"; Filename: "{app}\CD-binnenring.exe"
Name: "{group}\CD-binnenring verwijderen"; Filename: "{uninstallexe}"
Name: "{autodesktop}\CD-binnenring"; Filename: "{app}\CD-binnenring.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\CD-binnenring.exe"; Description: "{cm:LaunchProgram,CD-binnenring}"; Flags: nowait postinstall skipifsilent
