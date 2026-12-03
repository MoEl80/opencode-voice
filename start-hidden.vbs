' Starts OpenCode-Voice with no window (e.g. from the Windows Startup folder).
' Runs from the folder this file is in; the log goes to data\server.log.
Set fso = CreateObject("Scripting.FileSystemObject")
here = fso.GetParentFolderName(WScript.ScriptFullName)
If Not fso.FolderExists(here & "\data") Then fso.CreateFolder(here & "\data")
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = here
sh.Run "cmd /c node server\proxy.mjs >> data\server.log 2>&1", 0, False
