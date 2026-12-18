# Dot-source from the PowerShell profile alongside the installed SessionStart hook.
function global:codex {
    if ($MyInvocation.ExpectingInput) {
        $input | & codex.exe @args
        return
    }
    if (!$env:WT_SESSION -or $env:GH_STATUS_DISABLE -or
        ($args.Count -and $args[0] -notin 'resume', 'fork')) {
        & codex.exe @args
        return
    }
    # The preview can start and finish before Codex ever emits SessionStart.
    $previous = $env:GH_STATUS_OWNER
    $owner = $null
    try {
        try {
            $token = [guid]::NewGuid().ToString('N')
            $owner = [Threading.Mutex]::new($true, "gh-status-$token")
            $env:GH_STATUS_OWNER = "$PID-$token"
            & node.exe "$HOME/.codex/gh-status/terminal/preview.mjs"
        } catch { }
        & codex.exe @args
    } finally {
        $env:GH_STATUS_OWNER = $previous
        if ($owner) {
            $owner.ReleaseMutex()
            $owner.Dispose()
        }
    }
}
