param([switch]$BackendOnly)
# Opt in for this backend process only. Do not change Windows or global Node networking.
$ErrorActionPreference = 'Stop'
$settings = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
if ($settings.ProxyEnable -ne 1 -or $settings.ProxyServer -notmatch '^(127\.0\.0\.1|localhost):([1-9]\d{0,4})$' -or [int]$Matches[2] -gt 65535) {
    throw 'Expected an enabled Windows loopback HTTP proxy (single host:port).'
}
$previous = $env:PAPERTEAM_CHATGPT_PROXY
Push-Location (Split-Path -Parent $PSScriptRoot)
try {
    $env:PAPERTEAM_CHATGPT_PROXY = "http://$($settings.ProxyServer)"
    Write-Host 'Using the Windows loopback proxy for PaperTeam ChatGPT only.'
    if ($BackendOnly) { npm --prefix backend run dev } else { npm run dev }
    if ($LASTEXITCODE -ne 0) { throw 'Backend stopped with an error.' }
} finally {
    $env:PAPERTEAM_CHATGPT_PROXY = $previous
    Pop-Location
}
