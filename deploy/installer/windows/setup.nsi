Unicode true
!include "LogicLib.nsh"
!include "x64.nsh"
!include "nsDialogs.nsh"

Name "Dama"
VIProductVersion "${DAMA_VERSION}.0"
VIAddVersionKey "ProductName" "Dama"
VIAddVersionKey "ProductVersion" "${DAMA_VERSION}"
VIAddVersionKey "FileVersion" "${DAMA_VERSION}"
VIAddVersionKey "FileDescription" "Dama Setup"
VIAddVersionKey "LegalCopyright" "Copyright (c) 2026 ephilogue"
Icon "Dama.ico"
UninstallIcon "Dama.ico"
OutFile "Dama-Setup.exe"
InstallDir "$PROGRAMFILES64\Dama"
RequestExecutionLevel admin
ShowInstDetails show
Var SetupAction
Var FreshChoice
Page custom ExistingDamaPage ExistingDamaLeave
Page components
Page instfiles
UninstPage uninstConfirm
UninstPage instfiles

Function .onInit
    StrCpy $SetupAction "Install"
    IfFileExists "$LOCALAPPDATA\Dama\setup\installed" 0 +2
    StrCpy $SetupAction "Reuse"
FunctionEnd

Function ExistingDamaPage
    StrCpy $SetupAction "Install"
    IfFileExists "$LOCALAPPDATA\Dama\setup\installed" 0 skip
    nsDialogs::Create 1018
    Pop $0
    ${If} $0 == error
        Abort
    ${EndIf}
    ${NSD_CreateLabel} 0 0 100% 26u "Upgrade Dama to ${DAMA_VERSION}. Choose how to handle existing data."
    Pop $0
    ${NSD_CreateRadioButton} 0 28u 100% 25u "Back up and upgrade, keeping projects, settings, and storage"
    Pop $0
    ${NSD_Check} $0
    ${NSD_CreateRadioButton} 0 60u 100% 25u "Install fresh after backing up existing data"
    Pop $FreshChoice
    nsDialogs::Show
    Return
skip:
    Abort
FunctionEnd

Function ExistingDamaLeave
    ${NSD_GetState} $FreshChoice $0
    StrCpy $SetupAction "Reuse"
    ${If} $0 == ${BST_CHECKED}
        StrCpy $SetupAction "Fresh"
    ${EndIf}
FunctionEnd

Section "Dama and automatic startup"
    SectionIn RO
    SetRegView 64
    SetOutPath "$INSTDIR"
    File "manage.ps1"
    File "manage.cmd"
    File "Dama.ico"
    SetOutPath "$INSTDIR\payload"
    File /r "payload\*"
    SetOutPath "$INSTDIR"
    WriteUninstaller "$INSTDIR\Uninstall.exe"
    WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\Dama" "DisplayName" "Dama"
    WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\Dama" "DisplayIcon" "$INSTDIR\Dama.ico"
    WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\Dama" "UninstallString" '"$INSTDIR\Uninstall.exe"'
    WriteRegDWORD HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\Dama" "NoModify" 1
    SetShellVarContext all
    CreateDirectory "$SMPROGRAMS\Dama"
    CreateShortCut "$SMPROGRAMS\Dama\Dama.lnk" "$INSTDIR\manage.cmd" "" "$INSTDIR\Dama.ico"
    CreateShortCut "$SMPROGRAMS\Dama\Uninstall Dama.lnk" "$INSTDIR\Uninstall.exe"
    ${DisableX64FSRedirection}
    ClearErrors
    ExecWait '"$WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\manage.ps1" -Action $SetupAction' $0
    IfErrors 0 +2
        StrCpy $0 1
    ${EnableX64FSRedirection}
    ${If} $0 != 0
        SetErrorLevel $0
        ${If} $SetupAction == "Fresh"
        ${AndIf} ${FileExists} "$LOCALAPPDATA\Dama\fresh-install.log"
            MessageBox MB_YESNO|MB_ICONEXCLAMATION "Fresh setup did not finish. Open the log to see which step failed?" IDNO +2
            Exec '"$WINDIR\notepad.exe" "$LOCALAPPDATA\Dama\fresh-install.log"'
        ${Else}
            MessageBox MB_OK|MB_ICONEXCLAMATION "Dama setup did not finish. Open Dama from the Start menu to repair or resume setup."
        ${EndIf}
    ${Else}
        WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\Dama" "DisplayVersion" "${DAMA_VERSION}"
    ${EndIf}
SectionEnd

Section "Uninstall"
    SetRegView 64
    SetShellVarContext all
    ${DisableX64FSRedirection}
    ClearErrors
    ExecWait '"$WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\manage.ps1" -Action Remove' $0
    IfErrors 0 +2
        StrCpy $0 1
    ${EnableX64FSRedirection}
    ${If} $0 != 0
        MessageBox MB_OK|MB_ICONSTOP "Dama could not stop its startup service. Use Dama to stop it and retry removal."
        SetErrorLevel $0
        Abort
    ${EndIf}
    Delete "$SMPROGRAMS\Dama\Dama.lnk"
    Delete "$SMPROGRAMS\Dama\Uninstall Dama.lnk"
    RMDir "$SMPROGRAMS\Dama"
    DeleteRegKey HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\Dama"
    RMDir /r "$INSTDIR\payload"
    Delete "$INSTDIR\manage.ps1"
    Delete "$INSTDIR\manage.cmd"
    Delete "$INSTDIR\Dama.ico"
    Delete "$INSTDIR\Uninstall.exe"
    RMDir "$INSTDIR"
SectionEnd
