# Windows PowerShell installer for Command Code Go OMP Provider
$ErrorActionPreference = "Stop"

$RepoUrl = "https://github.com/trefeon/pi-commandcode-go-provider.git"
$ExtDir = Join-Path $HOME ".omp\agent\extensions"
$TargetDir = Join-Path $ExtDir "pi-commandcode-go-provider"
$LoaderFile = Join-Path $ExtDir "commandcode-go.ts"

Write-Host "=== Installing Command Code Go Provider for OMP ===" -ForegroundColor Cyan

# Never write through planted symlinks/reparse points.
foreach ($Path in @($TargetDir, $LoaderFile)) {
    if (Test-Path $Path) {
        $item = Get-Item -LiteralPath $Path -Force
        if ($item.LinkType) {
            throw "Error: $Path is a symlink; refusing to proceed."
        }
    }
}

# Pin to a release tag (latest by default), never floating HEAD.
# Override with $env:COMMANDCODE_GO_INSTALL_REF.
$InstallRef = $env:COMMANDCODE_GO_INSTALL_REF
if (-not $InstallRef) {
    $tagLine = git ls-remote --tags --sort=-v:refname $RepoUrl | Where-Object { $_ -notmatch '\^\{\}$' } | Select-Object -First 1
    if ($tagLine -match 'refs/tags/([^\s^]+)') { $InstallRef = $Matches[1] }
}
if (-not $InstallRef -or $InstallRef -match '[\s]' -or $InstallRef.StartsWith('-')) {
    throw "Error: could not resolve a safe install ref."
}
Write-Host "Installing ref: $InstallRef"

if (-not (Test-Path $ExtDir)) {
    New-Item -ItemType Directory -Path $ExtDir -Force | Out-Null
}

# Neutralize repo-local git config hooks/fsmonitor for mutating commands.
$GitSafe = @('-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false')

if (Test-Path (Join-Path $TargetDir ".git")) {
    $existingRemote = git -C $TargetDir remote get-url origin 2>$null
    $allowedRemotes = @(
        $RepoUrl,
        $RepoUrl -replace '\.git$', '',
        'git@github.com:trefeon/pi-commandcode-go-provider.git'
    )
    if ($allowedRemotes -notcontains $existingRemote) {
        throw "Error: existing $TargetDir origin '$existingRemote' is not $RepoUrl; refusing to update."
    }
    Write-Host "Existing installation found. Updating to $InstallRef..." -ForegroundColor Yellow
    & git @GitSafe -C $TargetDir fetch --depth 1 origin "tag" $InstallRef 2>$null
    if ($LASTEXITCODE -ne 0) { & git @GitSafe -C $TargetDir fetch --depth 1 origin $InstallRef }
    & git @GitSafe -C $TargetDir checkout -q FETCH_HEAD
} else {
    Write-Host "Cloning repository into $TargetDir..." -ForegroundColor Yellow
    git clone --depth 1 $RepoUrl $TargetDir
    & git @GitSafe -C $TargetDir fetch --depth 1 origin "tag" $InstallRef 2>$null
    if ($LASTEXITCODE -ne 0) { & git @GitSafe -C $TargetDir fetch --depth 1 origin $InstallRef }
    & git @GitSafe -C $TargetDir checkout -q FETCH_HEAD
}

Write-Host "Registering auto-loader in $LoaderFile..." -ForegroundColor Yellow
$LoaderContent = @"
import extension from "./pi-commandcode-go-provider/index.ts";
export default extension;
"@

# Atomic replace via temp file + rename in the same directory.
$LoaderTmp = "$LoaderFile.tmp.$PID"
Set-Content -LiteralPath $LoaderTmp -Value $LoaderContent -Encoding UTF8
Move-Item -LiteralPath $LoaderTmp -Destination $LoaderFile -Force

Write-Host ""
Write-Host "=== Installation Complete! ===" -ForegroundColor Green
Write-Host "The provider is now automatically loaded by OMP."
Write-Host "Use:"
Write-Host "  omp --model commandcode-go/deepseek-v4.1-flash"
Write-Host "  or inside an interactive session: /model commandcode-go/deepseek-v4.1-flash"
Write-Host "To update anytime, run /commandcode-go-update inside OMP or re-run this script." -ForegroundColor Cyan
