; ===== Opera Music — custom NSIS pages =========================================
; Hook contract (electron-builder app-builder-lib templates/nsis):
;   customPageAfterChangeDir — runs after the install-directory page, BEFORE
;                              file extraction (so nothing under $INSTDIR exists yet).
;   customInstall            — runs inside the install section, AFTER extraction
;                              (the right place to write resources/opera-music.conf).
;   customUnInit             — uninstaller init (data-folder removal prompt).
;
; Data-dir file format (MUST stay compatible with desktop/main.cjs reader):
;   $INSTDIR\resources\opera-music.conf = the raw directory path, one line, no key=value.

!include "LogicLib.nsh"
!include "nsDialogs.nsh"
!include "FileFunc.nsh"
!include "WinVer.nsh"

Var DataDir
Var DataDirBox

; Strip trailing CR/LF from a line read with FileRead into $2 (bounds: $3,$4,$5).
; Defined unconditionally: both the installer and the uninstaller build use it.
!macro StripTrailingNewlines
  StrLen $3 $2
  ${Do}
    ${If} $3 <= 0
      ${Break}
    ${EndIf}
    IntOp $4 $3 - 1
    StrCpy $5 $2 1 $4
    ${If} $5 == "$\r"
      StrCpy $2 $2 $4
      StrLen $3 $2
    ${ElseIf} $5 == "$\n"
      StrCpy $2 $2 $4
      StrLen $3 $2
    ${Else}
      ${Break}
    ${EndIf}
  ${Loop}
!macroend

!macro ReadDataDir handle
  StrCpy $2 ""
  FileReadByte ${handle} $3
  FileReadByte ${handle} $4
  ${If} $3 == 255
  ${AndIf} $4 == 254
    FileReadUTF16LE ${handle} $2
  ${Else}
    FileSeek ${handle} 0 SET
    FileRead ${handle} $2
  ${EndIf}
  !insertmacro StripTrailingNewlines
!macroend

; ---------------------------------------------------------------------------
; Installer: data-directory page
; ---------------------------------------------------------------------------
!ifndef BUILD_UNINSTALLER

; Default = previously chosen location (reinstall keeps the library where it
; was), else the standard Documents folder.
Function DataDirPrefill
  StrCpy $DataDir "$DOCUMENTS\Opera Music"
  ${If} ${FileExists} "$INSTDIR\resources\opera-music.conf"
    FileOpen $1 "$INSTDIR\resources\opera-music.conf" r
    ${If} $1 != ""
      !insertmacro ReadDataDir $1
      FileClose $1
      ${If} $2 != ""
        StrCpy $DataDir $2
      ${EndIf}
    ${EndIf}
  ${EndIf}
FunctionEnd

Function DataDirBrowse
  Pop $0 ; button hwnd
  nsDialogs::SelectFolderDialog "Choose the data directory" $DataDir
  Pop $0
  ${If} $0 != "error"
  ${AndIf} $0 != ""
    StrCpy $DataDir $0
    ${NSD_SetText} $DataDirBox $0
  ${EndIf}
FunctionEnd

Function DataDirDefault
  Pop $0 ; button hwnd
  StrCpy $DataDir "$DOCUMENTS\Opera Music"
  ${NSD_SetText} $DataDirBox $DataDir
FunctionEnd

Function DataDirPageCreate
  Call DataDirPrefill

  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}

  ${NSD_CreateGroupBox} 0 0 100% 100% "Application data"
  Pop $0

  ${NSD_CreateLabel} 8u 14u 284u 28u \
    "Opera Music keeps its library database (library.db) and cover art in this folder. \
    $\r$\nYour original music files are never copied, moved or modified — they stay wherever they are."
  Pop $0

  ${NSD_CreateLabel} 8u 46u 284u 12u "Data folder:"
  Pop $0

  ${NSD_CreateText} 8u 60u 186u 13u $DataDir
  Pop $DataDirBox

  ${NSD_CreateButton} 198u 59u 46u 15u "Browse..."
  Pop $0
  ${NSD_OnClick} $0 DataDirBrowse

  ${NSD_CreateButton} 248u 59u 44u 15u "Default"
  Pop $0
  ${NSD_OnClick} $0 DataDirDefault

  ${NSD_CreateLabel} 8u 82u 284u 28u \
    "Tip: you can keep this default and just press Next. After installation you will \
    choose your music folders inside the app (Settings -> Music folders)."
  Pop $0

  nsDialogs::Show
FunctionEnd

; Sets $R9 = 1 when the path in $R8 is $INSTDIR or lives inside it (case-
; insensitive prefix match WITH a path-boundary check: "C:\Program Files\Opera
; Music Extra" must not match INSTDIR "C:\Program Files\Opera Music").
!macro DetectInsideInstDir
  StrCpy $R9 "0"
  GetFullPathName $R7 "$R8"
  GetFullPathName $R6 "$INSTDIR"
  StrLen $R5 $R6
  StrCpy $R4 $R7 $R5        ; first N chars of the candidate
  StrCpy $R3 $R7 "" $R5     ; the remainder after the prefix
  ${If} $R4 == $R6
    ${If} $R3 == ""
      StrCpy $R9 "1"        ; exact match
    ${Else}
      StrCpy $R2 $R3 1      ; first char of the remainder
      ${If} $R2 == "\"
        StrCpy $R9 "1"
      ${ElseIf} $R2 == "/"
        StrCpy $R9 "1"
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

Function DataDirPageLeave
  ${NSD_GetText} $DataDirBox $DataDir
  ${If} $DataDir == ""
    MessageBox MB_OK|MB_ICONEXCLAMATION \
      "Please enter a data folder path, or press Default to use:$\r$\n$\r$\n$DOCUMENTS\Opera Music"
    Abort
  ${EndIf}
  ; Strip trailing slashes (except drive root like C:\) so paths normalize cleanly.
  StrLen $R0 "$DataDir"
  ${Do}
    ${If} $R0 <= 3
      ${Break}
    ${EndIf}
    IntOp $R1 $R0 - 1
    StrCpy $R2 "$DataDir" 1 $R1
    ${If} $R2 == "\"
    ${OrIf} $R2 == "/"
      StrCpy $DataDir "$DataDir" $R1
      StrLen $R0 "$DataDir"
    ${Else}
      ${Break}
    ${EndIf}
  ${Loop}
  ; Never let a drive root (or anything shorter than a real subdirectory) be the
  ; data folder — the app writes library.db/covers there and the uninstaller
  ; cleans them up, and "$\r" style roots are far too broad for either.
  StrLen $R0 "$DataDir"
  ${If} $R0 <= 3
    MessageBox MB_OK|MB_ICONEXCLAMATION \
      "Please choose a subfolder, not a drive root:$\r$\n$\r$\n$DataDir"
    Abort
  ${EndIf}
  ; A data folder INSIDE the install dir dies with the next update: the old
  ; version is removed with a recursive $INSTDIR wipe (and the uninstaller's
  ; keep-data answer is overridden by /S during updates) — the library would
  ; silently disappear. Same protection class as the drive-root check.
  StrCpy $R8 $DataDir
  !insertmacro DetectInsideInstDir
  ${If} $R9 == "1"
    MessageBox MB_OK|MB_ICONEXCLAMATION \
      "Please choose a folder OUTSIDE the install directory:$\r$\n$\r$\n$DataDir$\r$\n$\r$\n\
      Updating or uninstalling Opera Music would delete it."
    Abort
  ${EndIf}
  ; The path must be creatable now — otherwise the app would fail on first run.
  ClearErrors
  CreateDirectory "$DataDir"
  IfErrors 0 data_dir_ok
    MessageBox MB_OK|MB_ICONEXCLAMATION "Cannot create that folder:$\r$\n$\r$\n$DataDir"
    Abort
  data_dir_ok:
FunctionEnd

; Guard Windows 10/11 and recover previous data-dir config on silent updates.
!macro customInit
  ${IfNot} ${AtLeastWin10}
    MessageBox MB_OK|MB_ICONSTOP \
      "Opera Music requires Windows 10 (64-bit) or Windows 11.$\r$\n$\r$\n\
      Windows 7 / 8 / 8.1 are no longer supported by Electron (Chromium), Node.js, or Python 3.12.$\r$\n\
      Please install on Windows 10 or Windows 11, or access Opera Music over your LAN from a modern browser." \
      /SD IDOK
    Quit
  ${EndIf}
  ${If} ${Silent}
    Call DataDirPrefill
  ${EndIf}
!macroend

; After the files are extracted: persist the choice for desktop/main.cjs.
!macro customInstall
  ${If} $DataDir == ""
    ; Silent installs (/S) skip the page entirely — recover the PREVIOUS
    ; choice first, or every silent update repointed the library at Documents
    ; and the user's real data dir was orphaned.
    Call DataDirPrefill
  ${EndIf}
  ; Belt and braces for paths the page never saw (silent mode) or an old conf
  ; that predates the inside-$INSTDIR check.
  StrCpy $R8 $DataDir
  !insertmacro DetectInsideInstDir
  ${If} $R9 == "1"
    StrCpy $DataDir "$DOCUMENTS\Opera Music"
    MessageBox MB_OK|MB_ICONEXCLAMATION \
      "The configured data folder sits inside the install directory and would be \
      deleted by the next update:$\r$\n$\r$\nOpera Music will use:$\r$\n$\r$\n$DOCUMENTS\Opera Music" \
      /SD IDOK
  ${EndIf}
  CreateDirectory "$DataDir"
  CreateDirectory "$INSTDIR\resources"
  FileOpen $0 "$INSTDIR\resources\opera-music.conf" w
  ${If} $0 != ""
    FileWriteUTF16LE /BOM $0 "$DataDir"
    FileClose $0
  ${Else}
    MessageBox MB_OK|MB_ICONEXCLAMATION \
      "Could not write opera-music.conf — Opera Music will fall back to:$\r$\n$\r$\n$DOCUMENTS\Opera Music"
  ${EndIf}
!macroend

!macro customPageAfterChangeDir
  Page custom DataDirPageCreate DataDirPageLeave
!macroend

!endif ; BUILD_UNINSTALLER


; ---------------------------------------------------------------------------
; Uninstaller: offer to remove the data folder (never silent-deleted)
; ---------------------------------------------------------------------------
!ifdef BUILD_UNINSTALLER

!macro customUnInit
  StrCpy $DataDir ""

  IfFileExists "$INSTDIR\resources\opera-music.conf" 0 done_read
    FileOpen $0 "$INSTDIR\resources\opera-music.conf" r
    ${If} $0 != ""
      !insertmacro ReadDataDir $0
      StrCpy $DataDir $2
      FileClose $0
    ${EndIf}
  done_read:

  ${If} $DataDir != ""
    ${If} ${FileExists} "$DataDir\library.db"
    ${OrIf} ${FileExists} "$DataDir\covers\*.*"
      MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 \
        "Also delete the Opera Music data folder?$\r$\n$\r$\n$DataDir$\r$\n$\r$\n\
        This removes the library database, its automatic backups, cover art and the \
        download engine's cache/environment. Your music files are NOT touched.$\r$\n\
        Choose No to keep the library for a later reinstall." \
        /SD IDNO IDYES deleteData
        Goto done
      deleteData:
        ; Delete ONLY what this app created. The old `RMDir /r "$DataDir"`
        ; contradicted the message right above it: had the user pointed the
        ; data dir at their music folder, it recursively erased everything in
        ; it, music included.
        Delete "$DataDir\library.db"
        Delete "$DataDir\library.db-wal"
        Delete "$DataDir\library.db-shm"
        ; The pre-update / pre-restore snapshots are library databases too;
        ; leaving them behind contradicted "the library is deleted".
        Delete "$DataDir\library.db.bak"
        Delete "$DataDir\library.db.before-restore"
        Delete "$DataDir\library.db.before-restore-wal"
        Delete "$DataDir\library.db.before-restore-shm"
        Delete "$DataDir\engine-analytics.db"
        Delete "$DataDir\engine-analytics.db-wal"
        Delete "$DataDir\engine-analytics.db-shm"
        Delete "$DataDir\engine-lyrics.db"
        Delete "$DataDir\engine-lyrics.db-wal"
        Delete "$DataDir\engine-lyrics.db-shm"
        Delete "$DataDir\desktop-preferences.json"
        Delete "$DataDir\desktop-preferences.json.tmp"
        RMDir /r "$DataDir\covers"
        RMDir /r "$DataDir\engine-venv"
        RMDir /r "$DataDir\unstream-jobs"
        ; Removes the folder only if we just emptied it; anything else stays.
        RMDir "$DataDir"
    ${EndIf}
  ${EndIf}

  done:

!macroend

!endif ; BUILD_UNINSTALLER
