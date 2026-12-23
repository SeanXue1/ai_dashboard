param([Parameter(Position = 0)][ValidateSet('start', 'stop', 'restart', 'status')][string]$Action = 'status')

$ErrorActionPreference = 'SilentlyContinue'
$TaskName = 'AI Usage Dashboard'
$Port = 4747

function Get-Listener {
    Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
}

function Stop-Dashboard {
    # The task only owns the VBS supervisor; node is its child, so stop both.
    Stop-ScheduledTask -TaskName $TaskName
    Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'wscript.exe' -and $_.CommandLine -match 'start-hidden' } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
    $c = Get-Listener
    if ($c) { Stop-Process -Id $c.OwningProcess -Force }
    Start-Sleep -Milliseconds 500
}

function Show-Status {
    $task = Get-ScheduledTask -TaskName $TaskName
    $info = Get-ScheduledTaskInfo -TaskName $TaskName
    $c = Get-Listener
    "task   : $($task.State) (last run $($info.LastRunTime.ToString('yyyy-MM-dd HH:mm:ss')))"
    if ($c) {
        $ok = $false
        try {
            $r = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/api/usage" -UseBasicParsing -TimeoutSec 20
            $ok = $r.StatusCode -eq 200
        } catch { }
        "server : http://127.0.0.1:$Port (node pid $($c.OwningProcess)), API ok: $ok"
    } else {
        'server : NOT running'
    }
}

switch ($Action) {
    'start' {
        if (Get-Listener) { 'Dashboard is already running.' }
        else { Start-ScheduledTask -TaskName $TaskName; Start-Sleep -Seconds 2; 'Started.' }
        Show-Status
    }
    'stop' {
        Stop-Dashboard
        'Stopped.'
        Show-Status
    }
    'restart' {
        Stop-Dashboard
        Start-ScheduledTask -TaskName $TaskName
        Start-Sleep -Seconds 2
        'Restarted.'
        Show-Status
    }
    'status' { Show-Status }
}
