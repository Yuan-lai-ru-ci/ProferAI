!include "LogicLib.nsh"

; assistedInstaller.nsh 仍负责安装范围、原生文件进度、卸载与静默安装。
!ifndef MUI_HEADERIMAGE
  !define MUI_HEADERIMAGE
  !define MUI_HEADERIMAGE_RIGHT
  !define MUI_HEADERIMAGE_BITMAP "${PROJECT_DIR}/resources/installer/windows-header.bmp"
!endif

!ifndef BUILD_UNINSTALLER
  ; 用单页替代目录页。只在初装时选父目录，始终追加独立的应用子目录。
  !ifdef allowToChangeInstallationDirectory
    !undef allowToChangeInstallationDirectory
  !endif
  Var dawnPath
  Var dawnDesktop
  Var dawnBitmap
  Var dawnSkipLink

  ; 保留 builder 的命令行开关，不创建再删除用户已有的同名快捷方式。
  !define /redef isNoDesktopShortcut `$dawnSkipLink == "true"`

  !macro customInstallMode
    ; 明确指定范围仍交给模板；并存两种安装时保留选择，避免更新错误副本。
    ${IfNot} ${isForAllUsers}
    ${AndIfNot} ${isForCurrentUser}
      ${If} $perMachineInstallationFolder == ""
        StrCpy $isForceCurrentInstall "1"
      ${ElseIf} $perUserInstallationFolder == ""
        StrCpy $isForceMachineInstall "1"
      ${EndIf}
    ${EndIf}
  !macroend

  !macro customPageAfterChangeDir
    Page custom DawnShow DawnLeave

    Function DawnBrowse
      Pop $0
      nsDialogs::SelectFolderDialog "选择安装位置" "$INSTDIR"
      Pop $0
      ${If} $0 != "error"
        ${GetFileName} "$0" $1
        ${If} $1 != "${APP_FILENAME}"
          GetFullPathName $0 "$0\${APP_FILENAME}"
        ${EndIf}
        StrCpy $INSTDIR $0
        ${NSD_SetText} $dawnPath "$INSTDIR"
      ${EndIf}
    FunctionEnd

    Function DawnShow
      ${If} ${isUpdated}
      ${OrIf} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
        Abort
      ${EndIf}
      !insertmacro MUI_HEADER_TEXT "安装 ${PRODUCT_NAME}" "版本 ${VERSION}"
      nsDialogs::Create 1018
      Pop $0
      ${If} $0 == error
        Quit
      ${EndIf}
      InitPluginsDir
      File /oname=$PLUGINSDIR\dawn.bmp "${PROJECT_DIR}/resources/installer/windows-dawn.bmp"
      ${NSD_CreateBitmap} 0 0 100% 67% ""
      Pop $0
      ${NSD_SetStretchedImage} $0 "$PLUGINSDIR\dawn.bmp" $dawnBitmap
      ${NSD_CreateLabel} 0 73% 16% 12u "安装位置"
      Pop $0
      ${NSD_CreateText} 17% 71% 65% 13u "$INSTDIR"
      Pop $dawnPath
      SendMessage $dawnPath ${EM_SETREADONLY} 1 0
      ${NSD_CreateButton} 84% 70% 16% 15u "更改…"
      Pop $0
      ${NSD_OnClick} $0 DawnBrowse
      ${NSD_CreateCheckbox} 0 87% 100% 12u "创建桌面快捷方式"
      Pop $dawnDesktop
      ${If} ${isNoDesktopShortcut}
        EnableWindow $dawnDesktop 0
      ${Else}
        ${NSD_Check} $dawnDesktop
      ${EndIf}
      GetDlgItem $0 $HWNDPARENT 1
      ${NSD_SetText} $0 "立即安装"
      nsDialogs::Show
      ${NSD_FreeImage} $dawnBitmap
    FunctionEnd

    Function DawnLeave
      ${NSD_GetState} $dawnDesktop $0
      ${If} $0 == ${BST_UNCHECKED}
        StrCpy $dawnSkipLink "true"
      ${EndIf}
    FunctionEnd

    !define MUI_PAGE_CUSTOMFUNCTION_SHOW DawnProgress
    Function DawnProgress
      ${If} ${isUpdated}
        !insertmacro MUI_HEADER_TEXT "正在更新 ${PRODUCT_NAME}" "更新至 ${VERSION} 后将自动启动。"
      ${Else}
        !insertmacro MUI_HEADER_TEXT "正在安装 ${PRODUCT_NAME}" "版本 ${VERSION}"
      ${EndIf}
    FunctionEnd
  !macroend

  !macro customFinishPage
    Function DawnStart
      StrCpy $1 ""
      ${If} ${isUpdated}
        StrCpy $1 "--updated"
      ${EndIf}
      ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
    FunctionEnd
    Function DawnFinish
      ${If} ${isUpdated}
        HideWindow
        Call DawnStart
        Abort
      ${EndIf}
    FunctionEnd
    !define MUI_PAGE_CUSTOMFUNCTION_PRE DawnFinish
    !define MUI_FINISHPAGE_RUN
    !define MUI_FINISHPAGE_RUN_FUNCTION DawnStart
    !insertmacro MUI_PAGE_FINISH
  !macroend
!endif

; 探测 ${APP_EXECUTABLE_FILENAME} 是否有进程在跑，结果写入 $R8（"1"/"0"）。
; nsExec 返回命令退出码与输出；tasklist 查询失败时以非零退出码失败关闭。
; 注意：本宏不含标签，可在同一作用域内多次展开。
!macro PROFER_DETECT_APP_RUNNING
  nsExec::ExecToStack '"$SYSDIR\tasklist.exe" /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /NH'
  Pop $0
  Pop $1
  ${If} $0 != 0
    DetailPrint `进程探测失败（tasklist exit code $0），为避免覆盖运行中的程序，安装已中止。`
    Abort
  ${EndIf}
  StrLen $2 "${APP_EXECUTABLE_FILENAME}"
  StrCpy $3 $1 $2
  StrCpy $R8 "0"
  ${If} $3 == "${APP_EXECUTABLE_FILENAME}"
    StrCpy $R8 "1"
  ${EndIf}
!macroend

; 仅安装进度页已有显示区域；卸载与 UAC 初始化阶段不向不存在的控件写入。
!macro PROFER_PROGRESS _tag _message
  !if "${_tag}" == "check"
    !ifndef BUILD_UNINSTALLER
      ${IfNot} ${Silent}
        SetDetailsPrint textonly
        DetailPrint "${_message}"
        SetDetailsPrint none
      ${EndIf}
    !endif
  !endif
!macroend

; 正常退出只能请求一次。应用内更新已由主进程主动退出，避免二次拉起。
!macro PROFER_STOP_APP _tag
  !insertmacro PROFER_DETECT_APP_RUNNING
  ${If} $R8 == "1"
    ${IfNot} ${isUpdated}
    ${AndIf} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      Exec '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --quit'
    ${EndIf}
    !insertmacro PROFER_PROGRESS ${_tag} "正在等待旧版 ${PRODUCT_NAME} 退出…"
    profer_wait_${_tag}:
      System::Call 'kernel32::GetTickCount() i.r4'
      ${Do}
        Sleep 250
        !insertmacro PROFER_DETECT_APP_RUNNING
        ${If} $R8 == "0"
          ${ExitDo}
        ${EndIf}
        System::Call 'kernel32::GetTickCount() i.r5'
        IntOp $5 $5 - $4
        ${If} $5 >= 12000
          MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION \
            "${PRODUCT_NAME} 仍在运行。请保存工作并从系统托盘退出，然后重试。" \
            /SD IDCANCEL IDRETRY profer_wait_${_tag}
          SetErrorLevel 1
          Abort
        ${EndIf}
      ${Loop}
    !insertmacro PROFER_PROGRESS ${_tag} "正在安装 ${PRODUCT_NAME} ${VERSION}…"
  ${EndIf}
!macroend

!macro customCheckAppRunning
  !insertmacro PROFER_STOP_APP check
!macroend

; 模板跳过 UAC 内层实例的 CHECK_APP_RUNNING；在写入前补上检查。
!macro customInit
  ${StdUtils.TestParameter} $dawnSkipLink "no-desktop-shortcut"
  ${If} ${UAC_IsInnerInstance}
    !insertmacro PROFER_STOP_APP elevated
  ${EndIf}
!macroend

!macro customUnInit
  ${IfNot} ${Silent}
    !insertmacro PROFER_STOP_APP uninit
  ${EndIf}
!macroend

!macro customInstall
  ; 旧版本会把图标写成 $INSTDIR\resources\icon.ico 并注册为文件关联图标；
  ; 新版改用 exe 内嵌图标 + app-icon.ico。清掉遗留副本（被占用时删不掉也不影响安装）。
  Delete "$INSTDIR\resources\icon.ico"

  ; 刷新 Explorer/桌面图标缓存（Win8+ 为 ie4uinit -show）。
  ; 64 位与 32 位系统目录都试一次；缺失就静默跳过。
  IfFileExists "$WINDIR\System32\ie4uinit.exe" 0 +2
    ExecWait '"$WINDIR\System32\ie4uinit.exe" -show'
  IfFileExists "$WINDIR\SysWOW64\ie4uinit.exe" 0 +2
    ExecWait '"$WINDIR\SysWOW64\ie4uinit.exe" -show'

  ; 通知 Shell 系统资源已变化（兜底，失败不影响安装）。
  System::Call 'shell32.dll::SHChangeNotify(0x08000000, 0x0000, 0, 0)'
!macroend
