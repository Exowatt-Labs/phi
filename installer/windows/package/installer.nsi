Unicode true
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "x64.nsh"
!ifndef APP_SOURCE
!error "APP_SOURCE is required"
!endif
!ifndef OUTPUT_FILE
!error "OUTPUT_FILE is required"
!endif
!ifndef SETUP_VERSION
!define SETUP_VERSION "0.2.0"
!endif
!define PRODUCT "exowatt-phi-windows-v1"
Name "Phi for Windows"
OutFile "${OUTPUT_FILE}"
InstallDir "$PROGRAMFILES64\Exowatt\Phi"
RequestExecutionLevel admin
SetCompressor zlib
SetDatablockOptimize on
VIProductVersion "${SETUP_VERSION}.0"
VIAddVersionKey "ProductName" "Phi for Windows"
VIAddVersionKey "CompanyName" "Exowatt"
VIAddVersionKey "FileDescription" "Phi for Windows setup"
VIAddVersionKey "LegalCopyright" "Copyright 2026 Exowatt"
VIAddVersionKey "FileVersion" "${SETUP_VERSION}"
!define MUI_ABORTWARNING
!define MUI_ICON "..\phi.ico"
!define MUI_UNICON "..\phi.ico"
!define MUI_WELCOMEPAGE_TITLE "Phi for Windows"
!define MUI_WELCOMEPAGE_TEXT "Install Phi, then connect the LiteLLM key minted for you.$\r$\n$\r$\nYour key belongs to your Windows account. Silent MDM deployment does not ask for it or configure SYSTEM.$\r$\n$\r$\nPrerequisite installation may require a restart. Setup never restarts your computer automatically."
!define MUI_FINISHPAGE_NOREBOOTSUPPORT
!define MUI_FINISHPAGE_TITLE "Phi is installed"
!define MUI_FINISHPAGE_TEXT "Open Phi Setup from Start to prepare your workspace, connect your key and verify Phi.$\r$\n$\r$\nIf a restart is required, save your work and restart first. Existing Phi configuration and sessions are retained."
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
Var StageFolder
Var PreviousVersion
Var PreviousRoot
Var PrereqResult

Function .onInit
  SetRegView 64
  SetShellVarContext all
  StrCpy $INSTDIR "$PROGRAMFILES64\Exowatt\Phi"
  ${IfNot} ${RunningX64}
    SetErrorLevel 1633
    Abort
  ${EndIf}
  ReadEnvStr $0 PROCESSOR_ARCHITEW6432
  ${If} $0 != "AMD64"
    SetErrorLevel 1633
    Abort
  ${EndIf}
  ReadRegStr $0 HKLM "SOFTWARE\Microsoft\Windows NT\CurrentVersion" "CurrentBuildNumber"
  ${If} $0 < 22621
    SetErrorLevel 1633
    Abort
  ${EndIf}
FunctionEnd


Section "Phi"
  InitPluginsDir
  GetTempFileName $StageFolder "$PROGRAMFILES64"
  Delete "$StageFolder"
  ClearErrors
  CreateDirectory "$StageFolder"
  ${If} ${Errors}
    SetErrorLevel 1603
    Abort "Setup could not create its protected staging folder."
  ${EndIf}
  SetOutPath "$StageFolder\app"
  File /r "${APP_SOURCE}/*"
  ClearErrors
  StrCpy $0 -1
  ExecWait '"$StageFolder\app\PhiSetup.exe" --validate-payload "$StageFolder\app"' $0
  ${If} $0 != 0
    SetErrorLevel 1603
    Abort "The installer payload failed verification. No current version was replaced."
  ${EndIf}
  ClearErrors
  StrCpy $0 -1
  ExecWait '"$StageFolder\app\PhiSetup.exe" --check-target "$INSTDIR"' $0
  ${If} $0 != 0
    SetErrorLevel 1603
    Abort "The target folder is linked or belongs to another installation. It was retained."
  ${EndIf}
  ReadRegStr $PreviousVersion HKLM "SOFTWARE\Exowatt\Phi" "Version"
  ReadRegStr $PreviousRoot HKLM "SOFTWARE\Exowatt\Phi" "CurrentRoot"
  CreateDirectory "$INSTDIR"
  FileOpen $0 "$INSTDIR\owner.id" w
  FileWrite $0 "${PRODUCT}$\r$\n"
  FileClose $0
  CreateDirectory "$INSTDIR\versions"
  IfFileExists "$INSTDIR\versions\${SETUP_VERSION}\*.*" 0 stage_new
  ClearErrors
  StrCpy $0 -1
  ExecWait '"$StageFolder\app\PhiSetup.exe" --matches-package "$INSTDIR\versions\${SETUP_VERSION}"' $0
  ${If} $0 == 0
    Goto verify_installed
  ${EndIf}
stage_new:
  GetTempFileName $9 "$INSTDIR\versions"
  Delete "$9"
  ClearErrors
  CreateDirectory "$9"
  CopyFiles /SILENT "$StageFolder\app\*.*" "$9"
  ${If} ${Errors}
    RMDir /r "$9"
    SetErrorLevel 1603
    Abort "The new version could not be copied. The active version was retained."
  ${EndIf}
  StrCpy $0 -1
  ExecWait '"$StageFolder\app\PhiSetup.exe" --validate-payload "$9"' $0
  ${If} $0 != 0
    RMDir /r "$9"
    SetErrorLevel 1603
    Abort "The staged version failed verification. The active version was retained."
  ${EndIf}
  StrCpy $8 ""
  IfFileExists "$INSTDIR\versions\${SETUP_VERSION}\*.*" 0 replace_ready
  GetTempFileName $8 "$INSTDIR\versions"
  Delete "$8"
  StrCpy $8 "$8.repair-backup"
  ClearErrors
  Rename "$INSTDIR\versions\${SETUP_VERSION}" "$8"
  ${If} ${Errors}
    RMDir /r "$9"
    SetErrorLevel 1603
    Abort "Close Phi before repairing this version. Existing files were retained."
  ${EndIf}
replace_ready:
  ClearErrors
  Rename "$9" "$INSTDIR\versions\${SETUP_VERSION}"
  ${If} ${Errors}
    ${If} $8 != ""
      Rename "$8" "$INSTDIR\versions\${SETUP_VERSION}"
    ${EndIf}
    RMDir /r "$9"
    SetErrorLevel 1603
    Abort "The new version could not be activated. Retry after closing Phi."
  ${EndIf}
verify_installed:
  ClearErrors
  StrCpy $0 -1
  ExecWait '"$StageFolder\app\PhiSetup.exe" --validate-payload "$INSTDIR\versions\${SETUP_VERSION}"' $0
  ${If} $0 != 0
    SetErrorLevel 1603
    Abort "Installed-file verification failed. The previous active version was retained."
  ${EndIf}
  DetailPrint "Preparing required Windows components. No automatic restart."
  ClearErrors
  StrCpy $PrereqResult -1
  ExecWait '"$INSTDIR\versions\${SETUP_VERSION}\PhiSetup.exe" --ensure-prerequisites' $PrereqResult
  ${If} $PrereqResult == 3010
    SetRebootFlag true
  ${ElseIf} $PrereqResult != 0
    SetErrorLevel 1603
    Abort "Windows components could not be prepared. The previous active version was retained."
  ${EndIf}
  ClearErrors
  StrCpy $0 -1
  ExecWait '"$INSTDIR\versions\${SETUP_VERSION}\PhiSetup.exe" --install-dispatchers' $0
  ${If} $0 != 0
    SetErrorLevel 1603
    Abort "Close Phi before updating the command launchers, then retry setup."
  ${EndIf}
  ClearErrors
  WriteRegStr HKLM "SOFTWARE\Exowatt\Phi" "Product" "${PRODUCT}"
  WriteRegStr HKLM "SOFTWARE\Exowatt\Phi" "Version" "${SETUP_VERSION}"
  WriteRegStr HKLM "SOFTWARE\Exowatt\Phi" "CurrentRoot" "$INSTDIR\versions\${SETUP_VERSION}"
  ${If} ${Errors}
    WriteRegStr HKLM "SOFTWARE\Exowatt\Phi" "Version" "$PreviousVersion"
    WriteRegStr HKLM "SOFTWARE\Exowatt\Phi" "CurrentRoot" "$PreviousRoot"
    SetErrorLevel 1603
    Abort "Setup could not commit the active version. The previous version was restored."
  ${EndIf}
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateDirectory "$SMPROGRAMS\Phi"
  CreateShortcut "$SMPROGRAMS\Phi\Phi Setup.lnk" "$INSTDIR\PhiSetup.exe"
  CreateShortcut "$SMPROGRAMS\Phi\Phi.lnk" "$INSTDIR\PhiSetup.exe" "--launch"
  CreateShortcut "$SMPROGRAMS\Phi\Uninstall Phi.lnk" "$INSTDIR\Uninstall.exe"
  WriteRegStr HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\ExowattPhi" "DisplayName" "Phi for Windows"
  WriteRegStr HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\ExowattPhi" "DisplayVersion" "${SETUP_VERSION}"
  WriteRegStr HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\ExowattPhi" "Publisher" "Exowatt"
  WriteRegStr HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\ExowattPhi" "InstallLocation" "$INSTDIR"
  WriteRegStr HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\ExowattPhi" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\ExowattPhi" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\ExowattPhi" "NoModify" 1
  WriteRegDWORD HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\ExowattPhi" "NoRepair" 1
  ClearErrors
  StrCpy $0 -1
  ExecWait '"$INSTDIR\versions\${SETUP_VERSION}\PhiSetup.exe" --register-path' $0
  ${If} $0 != 0
    SetErrorLevel 1603
    Abort "Phi files are installed, but command registration failed. Retry setup to repair it."
  ${EndIf}
  ${If} $PrereqResult == 3010
    SetErrorLevel 3010
  ${Else}
    SetErrorLevel 0
  ${EndIf}
SectionEnd

Function un.onInit
  SetRegView 64
  SetShellVarContext all
  StrCpy $INSTDIR "$PROGRAMFILES64\Exowatt\Phi"
FunctionEnd

Section "Uninstall"
  ReadRegStr $0 HKLM "SOFTWARE\Exowatt\Phi" "Product"
  ${If} $0 != "${PRODUCT}"
    SetErrorLevel 1603
    Abort "No matching Phi ownership record. Files were retained."
  ${EndIf}
  ReadRegStr $1 HKLM "SOFTWARE\Exowatt\Phi" "CurrentRoot"
  ClearErrors
  StrCpy $0 -1
  ExecWait '"$1\PhiSetup.exe" --check-uninstall-target "$INSTDIR"' $0
  ${If} $0 != 0
    SetErrorLevel 1603
    Abort "The installed tree could not be verified. Files were retained."
  ${EndIf}
  InitPluginsDir
  GetTempFileName $StageFolder "$PROGRAMFILES64"
  Delete "$StageFolder"
  ClearErrors
  CreateDirectory "$StageFolder"
  ${If} ${Errors}
    SetErrorLevel 1603
    Abort "Setup could not create its protected staging folder."
  ${EndIf}
  SetOutPath "$StageFolder\helper"
  CopyFiles /SILENT "$1\*.exe" "$StageFolder\helper"
  CopyFiles /SILENT "$1\*.dll" "$StageFolder\helper"
  CopyFiles /SILENT "$1\*.config" "$StageFolder\helper"
  ClearErrors
  StrCpy $0 -1
  ExecWait '"$StageFolder\helper\PhiSetup.exe" --remove-path' $0
  ${If} $0 != 0
    SetErrorLevel 1603
    Abort "Phi's command registration could not be removed. Application files were retained."
  ${EndIf}
  SetOutPath "$TEMP"
  ClearErrors
  RMDir /r "$INSTDIR\versions"
  IfFileExists "$INSTDIR\phi.exe" 0 +2
  Delete "$INSTDIR\phi.exe"
  IfFileExists "$INSTDIR\PhiSetup.exe" 0 +2
  Delete "$INSTDIR\PhiSetup.exe"
  IfFileExists "$INSTDIR\phi.exe.previous-*" 0 +2
  Delete "$INSTDIR\phi.exe.previous-*"
  IfFileExists "$INSTDIR\PhiSetup.exe.previous-*" 0 +2
  Delete "$INSTDIR\PhiSetup.exe.previous-*"
  IfFileExists "$INSTDIR\Uninstall.exe" 0 +2
  Delete "$INSTDIR\Uninstall.exe"
  ${If} ${Errors}
    SetErrorLevel 1603
    ExecWait '"$StageFolder\helper\PhiSetup.exe" --register-path' $0
    Abort "Some application files are still open. Close Phi and retry. Personal workspaces and keys were retained."
  ${EndIf}
  Delete "$INSTDIR\owner.id"
  ClearErrors
  RMDir "$INSTDIR"
  ${If} ${Errors}
    FileOpen $0 "$INSTDIR\owner.id" w
    FileWrite $0 "${PRODUCT}$\r$\n"
    FileClose $0
    SetErrorLevel 1603
    Abort "Unexpected application files were retained. Inspect the program folder before retrying."
  ${EndIf}
  RMDir /r "$SMPROGRAMS\Phi"
  DeleteRegKey HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\ExowattPhi"
  DeleteRegKey HKLM "SOFTWARE\Exowatt\Phi"
  SetErrorLevel 0
SectionEnd


Function .onInstSuccess
  SetOutPath "$TEMP"
  ${If} $StageFolder != ""
    RMDir /r "$StageFolder"
  ${EndIf}
FunctionEnd
Function .onInstFailed
  SetOutPath "$TEMP"
  ${If} $StageFolder != ""
    RMDir /r "$StageFolder"
  ${EndIf}
FunctionEnd
Function un.onUninstSuccess
  SetOutPath "$TEMP"
  ${If} $StageFolder != ""
    RMDir /r "$StageFolder"
  ${EndIf}
FunctionEnd
Function un.onUninstFailed
  SetOutPath "$TEMP"
  ${If} $StageFolder != ""
    RMDir /r "$StageFolder"
  ${EndIf}
FunctionEnd
