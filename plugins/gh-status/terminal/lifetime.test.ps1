# Run in a fresh PowerShell process on Windows with Node and uv on PATH.
# Real hidden sample dashboards, no GitHub, clipboard or Codex account needed.
$ErrorActionPreference = 'Stop'
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$panes = [Collections.Generic.List[Diagnostics.Process]]::new()
function Start-SamplePane([string] $owner) {
    $arguments = @("`"$PSScriptRoot/status.mjs`"", '--watch', '--sample')
    if ($owner) { $arguments += "--owner=$owner" }
    $pane = Start-Process $node -ArgumentList $arguments -PassThru -WindowStyle Hidden
    $panes.Add($pane)
    return $pane
}
function Assert-Closed($pane) {
    if (!$pane.WaitForExit(5000) -or $pane.ExitCode -ne 0) {
        throw "Pane $($pane.Id) did not close cleanly"
    }
}

# Stand in for the preview launcher and interactive CLI inside the real wrapper.
function node.exe {
    if ($env:GH_STATUS_OWNER -notmatch "^$PID-([a-f0-9]{32})$") { throw 'Missing preview owner' }
    $script:preview = Start-SamplePane $Matches[1]
}
function codex.exe {
    if ("$args" -ne $expected) { throw 'Changed CLI arguments' }
    Start-Sleep -Milliseconds 1200
    if (!$preview -or $preview.HasExited) { throw 'No live preview while Codex was idle' }
    if ($early) { $preview.Kill(); $preview.WaitForExit() }
}
. "$PSScriptRoot/codex.ps1"
$env:WT_SESSION = [guid]::NewGuid().ToString()
$env:GH_STATUS_DISABLE = $null
$env:GH_STATUS_OWNER = 'previous'
try {
    $standalone = Start-SamplePane
    $cli = Start-Process $node -ArgumentList '-e', 'setTimeout(()=>{},30000)' -PassThru -WindowStyle Hidden
    $identity = "$($cli.Id)-$($cli.StartTime.ToFileTimeUtc())"
    $hook = Start-SamplePane $identity
    Assert-Closed (Start-SamplePane "$($cli.Id)-1")
    $early = $false
    foreach ($expected in '', 'resume', 'fork') {
        if ($expected) { codex $expected } else { codex }
        if ($env:GH_STATUS_OWNER -ne 'previous') { throw 'Leaked preview owner' }
        Assert-Closed $preview
        if ($hook.HasExited -or $standalone.HasExited) { throw 'Unrelated pane exited' }
    }
    $early = $true
    codex fork
    $cli.Kill()
    Assert-Closed $hook
    Assert-Closed (Start-SamplePane $identity)
    if ($standalone.HasExited) { throw 'Standalone pane exited' }
    'Pane lifetime checks passed'
} finally {
    foreach ($pane in $panes) { if (!$pane.HasExited) { $pane.Kill() } }
    if ($cli -and !$cli.HasExited) { $cli.Kill() }
}
