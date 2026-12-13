# Dot-source from the stable plugin checkout. Only this process inherits the change.
$env:PATH = (@((Join-Path $PSScriptRoot 'bin')) + @(
    $env:PATH -split ';' | Where-Object { $_ -ne (Join-Path $PSScriptRoot 'bin') }
)) -join ';'
