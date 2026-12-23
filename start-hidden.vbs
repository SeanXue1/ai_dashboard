' Starts the AI Usage Dashboard server with no console window and keeps it alive.
' Used by the "AI Usage Dashboard" Task Scheduler task (safe to run manually too).
'
' Supervisor loop: if node exits with a non-zero code (crash), wait 5 seconds
' and start it again. A clean exit (code 0 — e.g. port already in use because
' another instance is running) ends the loop instead of spawning duplicates.
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "F:\projects\ai_dashboard"
nodeCmd = """C:\Program Files\nodejs\node.exe"" server.js"

Do
  code = sh.Run(nodeCmd, 0, True)
  If code = 0 Then WScript.Quit 0
  WScript.Sleep 5000
Loop
