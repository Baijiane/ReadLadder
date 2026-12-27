param(
    [switch]$CheckOnly,
    [switch]$Json
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib\toolchain.ps1')

try {
    $info = Get-ResearchReaderToolchainInfo -Activate
    if ($Json) {
        $info | ConvertTo-Json -Depth 10
    } else {
        Write-Host "OS              : $($info.os.caption) $($info.os.version) (build $($info.os.build))"
        Write-Host "Node            : $($info.node.version) ($($info.node.path))"
        Write-Host "npm             : $($info.npm.version) ($($info.npm.path))"
        Write-Host "cargo / rustc   : $($info.rust.cargo_version) / $($info.rust.rustc_version)"
        Write-Host "VS Build Tools  : $($info.visual_studio.installation_path)"
        Write-Host "vcvars64        : $($info.visual_studio.vcvars64_path) (exists=$($info.visual_studio.vcvars64_exists))"
        Write-Host "cl / link       : $($info.visual_studio.cl_path) / $($info.visual_studio.link_path)"
        Write-Host "WebView2        : $($info.webview2.version)"
        Write-Host "CARGO_TARGET_DIR: $($info.cargo_target_dir)"
        if ($info.standard_toolchain_detected) {
            Write-Host "Standard toolchain: OK"
        } else {
            Write-Host "Standard toolchain issues:"
            foreach ($issue in $info.issues) { Write-Host " - $issue" }
        }
        if (-not $CheckOnly) {
            Write-Host ""
            Write-Host "No installation is performed by this script. Install missing prerequisites as described in app\README.md, then run scripts\dev.ps1."
        }
    }
    if (-not $info.standard_toolchain_detected) { exit 1 }
} catch {
    if ($Json) {
        [pscustomobject]@{ standard_toolchain_detected = $false; error = $_.Exception.Message } | ConvertTo-Json
    } else {
        Write-Error $_.Exception.Message
    }
    exit 1
}
