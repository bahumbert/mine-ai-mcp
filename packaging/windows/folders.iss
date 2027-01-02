// The folders the installer and the uninstaller use: the data folder's two defaults (the old MineAI folder and the new CraftyFolk one),
// the folder reads, and FolderIsOurs, the folder check's test of a chosen folder that already holds files.

// The folder an install made before the rename saved its data in: `{localappdata}\MineAI`. An update, an uninstall and the default
// (DefaultDataDir, FolderIsOurs) read it.
function LegacyDataDir(): String;
begin
  Result := ExpandConstant('{localappdata}\MineAI');
end;

// The data folder of a new install: `{localappdata}\CraftyFolk`.
function NewDataDir(): String;
begin
  Result := ExpandConstant('{localappdata}\CraftyFolk');
end;

// The data folder of a player who chose none. The old folder is the default only when it holds the marker and the new folder does
// not; otherwise the new folder.
function DefaultDataDir(): String;
begin
  if (not FileExists(AddBackslash(NewDataDir()) + DATA_MARKER_FILE)) and FileExists(AddBackslash(LegacyDataDir()) + DATA_MARKER_FILE) then
    Result := LegacyDataDir()
  else
    Result := NewDataDir();
end;

function NormalFolder(const Folder: String): String;
begin
  Result := RemoveBackslashUnlessRoot(ExpandFileName(Trim(Folder)));
end;

// The data folder of this run, for `{code:DataDir}` and every other use: Setup, the page's value (set from /DATADIR= when
// silent, from the previous install on an update); the uninstaller, the value read in InitializeUninstall.
function DataDir(Ignored: String): String;
begin
  if IsUninstaller() then
    Result := UninstallDataDir
  else if DataPage <> nil then
    Result := NormalFolder(DataPage.Values[0])
  else
    Result := DefaultDataDir();
end;

// The data folder of the install being updated, '' at a first install. An install made before the folders were a choice saved
// no DataDir: when there is a previous program folder (WizardForm.PrevAppDir) its data is in the old MineAI folder.
function PreviousDataDir(): String;
begin
  Result := GetPreviousData(DATA_DIR_KEY, '');
  if (Result = '') and (WizardForm.PrevAppDir <> '') then
    Result := LegacyDataDir();
end;

// A full path (a drive letter, a colon, a backslash): a relative one would resolve from Setup's own current folder.
function IsFullFolder(const Folder: String): Boolean;
var
  Text: String;
begin
  Text := Trim(Folder);
  Result := (Length(Text) >= 3) and (Text[2] = ':') and (Text[3] = '\') and (Uppercase(Text[1]) >= 'A') and (Uppercase(Text[1]) <= 'Z');
end;

function SameFolder(const A, B: String): Boolean;
begin
  Result := CompareText(NormalFolder(A), NormalFolder(B)) = 0;
end;

// True for the folder itself too.
function FolderIsInside(const Inner, Outer: String): Boolean;
begin
  Result := Pos(AddBackslash(Lowercase(NormalFolder(Outer))), AddBackslash(Lowercase(NormalFolder(Inner)))) = 1;
end;

function FolderHoldsFiles(const Folder: String): Boolean;
var
  Found: TFindRec;
begin
  Result := False;
  if FindFirst(AddBackslash(Folder) + '*', Found) then
  begin
    try
      repeat
        if (Found.Name <> '.') and (Found.Name <> '..') then
          Result := True;
      until Result or (not FindNext(Found));
    finally
      FindClose(Found);
    end;
  end;
end;

// Whether an existing folder that holds files is ours, for the folder check (FolderProblem): `unins000.exe` and `settings.json` sit
// in many other programs' folders, so neither proves a folder ours: the program folder holds the launcher, the data folder the
// marker (or is one of the two default folders: the old MineAI one may predate the marker, and the new CraftyFolk one may hold
// personas from a copy interrupted before the marker, which must be accepted again). The uninstaller deletes a data folder only
// with the marker (DeleteDataFolder). Never the Ollama folder: Ollama's own setup and uninstaller own it.
function FolderIsOurs(const Folder, Kind: String): Boolean;
begin
  if Kind = 'app' then
    Result := FileExists(AddBackslash(Folder) + '{#LauncherScript}') or FileExists(AddBackslash(Folder) + '{#SourceLauncherScript}')
  else if Kind = 'data' then
    Result := FileExists(AddBackslash(Folder) + DATA_MARKER_FILE) or SameFolder(Folder, NewDataDir()) or SameFolder(Folder, LegacyDataDir())
  else
    Result := False;
end;
