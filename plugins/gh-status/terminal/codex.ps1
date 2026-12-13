# Dot-source from the PowerShell profile alongside the installed SessionStart hook.
function global:codex {
    if ($MyInvocation.ExpectingInput) {
        $input | & codex.exe @args
        return
    }
    if ($env:WT_SESSION -and !$env:GH_STATUS_DISABLE -and
        (!$args.Count -or $args[0] -in 'resume', 'fork')) {
        try {
            & node.exe "$HOME/.codex/gh-status/terminal/preview.mjs"
        } catch { }
    }
    & codex.exe @args
}
