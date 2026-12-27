# Shared, portable toolchain discovery for the Phase 1 application.
# It discovers standard Windows prerequisites only (VS Build Tools via vswhere,
# Rustup toolchain in %USERPROFILE%\.cargo\bin, Node from PATH/standard install).
# No Phase 0 machine-specific short-path or portable-kit workarounds are required.

function Get-VsWherePath {
    $pf86 = ${env:ProgramFiles(x86)}
    if ([string]::IsNullOrWhiteSpace($pf86)) { return $null }
    $candidate = Join-Path $pf86 "Microsoft Visual Studio\Installer\vswhere.exe"
    if (Test-Path -LiteralPath $candidate) { return $candidate }
    return $null
}

function Get-VsInstallPath {
    $vswhere = Get-VsWherePath
    if (-not $vswhere) { return $null }
    $path = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath 2>$null | Select-Object -First 1
    if ($path) { return $path.Trim() }
    return $null
}

function Import-VcVarsEnvironment {
    param([Parameter(Mandatory = $true)][string]$VcVarsPath)
    $cmdLine = '"' + $VcVarsPath + '" >nul 2>nul && set'
    $lines = & cmd.exe /d /s /c $cmdLine
    $allowed = @(
        'PATH', 'INCLUDE', 'LIB', 'LIBPATH', 'VCINSTALLDIR', 'VCToolsInstallDir',
        'VCToolsVersion', 'WindowsSdkDir', 'WindowsSDKVersion', 'WindowsSDKBinPath',
        'UCRTVersion', 'UniversalCRTSdkDir', 'Platform', 'VSCMD_ARG_HOST_ARCH',
        'VSCMD_ARG_TGT_ARCH', 'VSCMD_VER', 'VSCMD_START_DIR'
    )
    foreach ($line in $lines) {
        if ($line -match '^([^=]+)=(.*)$') {
            $name = $matches[1]
            $value = $matches[2]
            if ($allowed -contains $name) {
                Set-Item -Path ("Env:" + $name) -Value $value
            }
        }
    }
}

function Get-WebView2Version {
    $keys = @(
        'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
        'HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
        'HKCU:\Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
    )
    foreach ($key in $keys) {
        try {
            $item = Get-ItemProperty -Path $key -ErrorAction Stop
            if ($item.pv) { return [string]$item.pv }
        } catch { }
    }
    return $null
}

function Get-ResearchReaderToolchainInfo {
    param([switch]$Activate)

    $issues = New-Object System.Collections.Generic.List[string]

    $cargoBin = Join-Path $env:USERPROFILE '.cargo\bin'
    if (Test-Path -LiteralPath $cargoBin) {
        if (($env:Path -split ';') -notcontains $cargoBin) {
            $env:Path = "$cargoBin;$env:Path"
        }
    } else {
        $issues.Add("Rustup cargo bin not found at $cargoBin (install rustup MSVC toolchain)")
    }

    $nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
    $nodePath = if ($nodeCmd) { $nodeCmd.Source } else { $null }
    $nodeVersion = if ($nodePath) { (& $nodePath --version 2>$null | Select-Object -First 1) } else { $null }
    if (-not $nodePath) { $issues.Add("Node.js node.exe not found on PATH") }

    $npmPath = $null
    $npmVersion = $null
    $npmCmd = Get-Command npm.cmd -ErrorAction SilentlyContinue
    if (-not $npmCmd) { $npmCmd = Get-Command npm -ErrorAction SilentlyContinue }
    if ($npmCmd) {
        $npmPath = $npmCmd.Source
        $npmVersion = (& $npmPath --version 2>$null | Select-Object -First 1)
    }
    if (-not $npmPath) { $issues.Add("npm not found on PATH") }

    $cargoCmd = Get-Command cargo.exe -ErrorAction SilentlyContinue
    $cargoPath = if ($cargoCmd) { $cargoCmd.Source } else { $null }
    $cargoVersion = if ($cargoPath) { (& $cargoPath --version 2>$null | Select-Object -First 1) } else { $null }
    $rustcCmd = Get-Command rustc.exe -ErrorAction SilentlyContinue
    $rustcPath = if ($rustcCmd) { $rustcCmd.Source } else { $null }
    $rustcVersion = if ($rustcPath) { (& $rustcPath --version 2>$null | Select-Object -First 1) } else { $null }
    if (-not $cargoPath) { $issues.Add("cargo.exe not found after adding %USERPROFILE%\.cargo\bin") }
    if (-not $rustcPath) { $issues.Add("rustc.exe not found after adding %USERPROFILE%\.cargo\bin") }

    $vswhere = Get-VsWherePath
    $vsInstall = Get-VsInstallPath
    $vcvars = if ($vsInstall) { Join-Path $vsInstall 'VC\Auxiliary\Build\vcvars64.bat' } else { $null }
    $vcvarsExists = [bool]($vcvars -and (Test-Path -LiteralPath $vcvars))
    if (-not $vswhere) { $issues.Add("vswhere.exe not found; install Visual Studio 2022 Build Tools (C++ workload)") }
    if (-not $vsInstall) { $issues.Add("No Visual Studio installation with VC Tools found via vswhere") }
    if ($vsInstall -and -not $vcvarsExists) { $issues.Add("vcvars64.bat not found at $vcvars") }

    $vctoolsVersion = $null
    $msvcDir = if ($vsInstall) { Join-Path $vsInstall 'VC\Tools\MSVC' } else { $null }
    if ($msvcDir -and (Test-Path -LiteralPath $msvcDir)) {
        $vctoolsVersion = Get-ChildItem -LiteralPath $msvcDir -Directory -ErrorAction SilentlyContinue |
            Sort-Object Name -Descending | Select-Object -First 1 -ExpandProperty Name
    }

    $clPath = $null
    $linkPath = $null
    $vcvarsImported = $false
    if ($Activate -and $vcvarsExists) {
        try {
            Import-VcVarsEnvironment -VcVarsPath $vcvars
            $vcvarsImported = $true
            if (($env:Path -split ';') -notcontains $cargoBin) {
                $env:Path = "$cargoBin;$env:Path"
            }
            $cl = Get-Command cl.exe -ErrorAction SilentlyContinue
            $link = Get-Command link.exe -ErrorAction SilentlyContinue
            if ($cl) { $clPath = $cl.Source }
            if ($link) { $linkPath = $link.Source }
            if (-not $clPath) { $issues.Add("cl.exe not found after importing vcvars64 environment") }
            if (-not $linkPath) { $issues.Add("link.exe not found after importing vcvars64 environment") }
        } catch {
            $issues.Add("Importing vcvars64 failed: $($_.Exception.Message)")
        }
    }

    $webview2 = Get-WebView2Version
    if (-not $webview2) { $issues.Add("WebView2 Runtime version not found in registry (install Evergreen Runtime)") }

    $os = Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue
    $osCaption = if ($os) { [string]$os.Caption } else { $null }
    $osVersion = if ($os) { [string]$os.Version } else { $null }
    $osBuild = if ($os) { [string]$os.BuildNumber } else { $null }

    $cargoTargetDir = $env:CARGO_TARGET_DIR
    if (-not $cargoTargetDir) {
        # Keep build artifacts on the same volume as the project, outside C:,
        # without hardcoding a drive letter. D:\ResearchReaderData is derived
        # from the repository location; an explicit CARGO_TARGET_DIR still wins.
        $repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
        $volumeRoot = [System.IO.Path]::GetPathRoot([System.IO.Path]::GetFullPath($repoRoot))
        $cargoTargetDir = Join-Path (Join-Path $volumeRoot 'ResearchReaderData') 'cargo-target'
    }

    $issuesArray = @($issues.ToArray())
    return [pscustomobject]@{
        schema_version = 'p1-00-toolchain.v1'
        generated_at = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
        os = [pscustomobject]@{
            caption = $osCaption
            version = $osVersion
            build = $osBuild
            architecture = $env:PROCESSOR_ARCHITECTURE
        }
        node = [pscustomobject]@{ path = $nodePath; version = $nodeVersion }
        npm = [pscustomobject]@{ path = $npmPath; version = $npmVersion }
        rust = [pscustomobject]@{
            cargo_path = $cargoPath
            cargo_version = $cargoVersion
            rustc_path = $rustcPath
            rustc_version = $rustcVersion
        }
        visual_studio = [pscustomobject]@{
            vswhere_path = $vswhere
            installation_path = $vsInstall
            vcvars64_path = $vcvars
            vcvars64_exists = $vcvarsExists
            vcvars_imported = $vcvarsImported
            vctools_version = $vctoolsVersion
            cl_path = $clPath
            link_path = $linkPath
        }
        webview2 = [pscustomobject]@{ version = $webview2; source = 'Windows registry' }
        cargo_target_dir = $cargoTargetDir
        standard_toolchain_detected = ($issuesArray.Count -eq 0)
        uses_phase0_workarounds = $false
        issues = $issuesArray
    }
}

function Initialize-ResearchReaderToolchain {
    $info = Get-ResearchReaderToolchainInfo -Activate
    if (-not $info.standard_toolchain_detected) {
        $details = ($info.issues -join '; ')
        throw "Standard toolchain is incomplete: $details. Run scripts\bootstrap.ps1 -CheckOnly for details."
    }
    if (-not $env:CARGO_TARGET_DIR) {
        $env:CARGO_TARGET_DIR = $info.cargo_target_dir
    }
    $info.cargo_target_dir = $env:CARGO_TARGET_DIR
    # The Tauri CLI can launch cargo with a PATH where Git's /usr/bin/link
    # shadows MSVC link.exe in this environment. Point rustc/cargo at the
    # discovered MSVC linker explicitly; the path is derived from vswhere,
    # never hardcoded.
    if ($info.visual_studio.link_path -and -not $env:CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER) {
        $env:CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER = $info.visual_studio.link_path
    }
    return $info
}
