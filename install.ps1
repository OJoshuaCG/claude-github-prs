# claude-github-prs bootstrap for Windows PowerShell.
# Usage: .\install.ps1 [--language <code>] | --status | --uninstall [--purge]
$ErrorActionPreference = 'Stop'
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
    Write-Error 'node not found. Install node 18+ from https://nodejs.org'
    exit 1
}
$major = [int](& $node.Source -p 'process.versions.node.split(".")[0]')
if ($major -lt 18) {
    Write-Error "node $(& $node.Source -v) is too old; 18+ is required."
    exit 1
}
& $node.Source (Join-Path $PSScriptRoot 'src/installer.mjs') @args
exit $LASTEXITCODE
