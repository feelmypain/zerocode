!include "StrFunc.nsh"
!ifdef BUILD_UNINSTALLER
  ${UnStrRep}
  !define ZeroCodeStrRep '${UnStrRep}'
!else
  ${StrRep}
  !define ZeroCodeStrRep '${StrRep}'
!endif

!define /ifndef POWERSHELL_TIMEOUT_MS 30000

!macro customAppRunningMessages
  Push $0
  Push $1
  ${If} $IsPowerShellAvailable == 0
    System::Call 'kernel32::SetEnvironmentVariable(t "ZEROCODE_INSTALL_DIR", t "$INSTDIR")'
    nsExec::ExecToStack /TIMEOUT=${POWERSHELL_TIMEOUT_MS} `"$PowerShellPath" -NoProfile -NonInteractive -C "Get-CimInstance -ClassName Win32_Process | Where-Object { $$_.ExecutablePath -and [IO.Path]::GetDirectoryName($$_.ExecutablePath) -eq $$env:ZEROCODE_INSTALL_DIR } | ForEach-Object { [IO.Path]::GetFileNameWithoutExtension($$_.ExecutablePath) } | Where-Object { $$_ -in 'ZeroCode (Alpha)', 'ZeroCode (Beta)', 'ZeroCode (Nightly)' } | Select-Object -First 1 | ForEach-Object { [Console]::Write($$_) }"`
    Pop $0
    Pop $1
    System::Call 'kernel32::SetEnvironmentVariable(t "ZEROCODE_INSTALL_DIR", p 0)'
    ${If} $0 == 0
      ${If} $1 == "ZeroCode (Alpha)"
      ${OrIf} $1 == "ZeroCode (Beta)"
      ${OrIf} $1 == "ZeroCode (Nightly)"
        ${ZeroCodeStrRep} $appRunningMessage $appRunningMessage "${PRODUCT_NAME}" $1
        ${ZeroCodeStrRep} $appClosingMessage $appClosingMessage "${PRODUCT_NAME}" $1
        ${ZeroCodeStrRep} $appCannotBeClosedMessage $appCannotBeClosedMessage "${PRODUCT_NAME}" $1
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Pop $1
  Pop $0
!macroend

!macro customInstall
  !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
    ${IfNot} ${FileExists} "$newStartMenuLink"
      !insertmacro createMenuDirectory
      CreateShortCut "$newStartMenuLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
      ClearErrors
      WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
    ${EndIf}
  !endif
!macroend
