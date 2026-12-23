$ErrorActionPreference = "Stop"

# Read AppVersion dynamically from rust-host/Cargo.toml so installer and updater.rs stay in sync
$cargoToml = Get-Content "rust-host\Cargo.toml" -Raw
if ($cargoToml -match '(?m)^version\s*=\s*"([^"]+)"') {
    $AppVersion = $Matches[1]
} else {
    throw "Could not parse version from rust-host/Cargo.toml"
}
Write-Host "[build-rust] Version from Cargo.toml: $AppVersion"

Write-Host "[build-rust] Building frontend UI..."
npm run build:ui
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host "[build-rust] Building Rust release binary..."
Push-Location "rust-host"
try {
    cargo build --release
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
    Pop-Location
}

$exePath = "rust-host\target\release\paprika-lyrics.exe"
$exeMb = [Math]::Round((Get-Item $exePath).Length / 1MB, 2)
Write-Host "[build-rust] Built $exePath ($exeMb MB)"

$iscc = (Get-Command ISCC.exe -ErrorAction SilentlyContinue).Source
if (-not $iscc) {
    $candidates = @(
        "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe",
        "C:\Program Files (x86)\Inno Setup 6\ISCC.exe"
    )
    foreach ($c in $candidates) {
        if (Test-Path $c) { $iscc = $c; break }
    }
}

if ($iscc) {
    Write-Host "[build-rust] Compiling Inno Setup installer with $iscc..."
    & $iscc "/DAppVersion=$AppVersion" "installer\PaprikaLyrics.iss"
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    $setupPath = "dist\PaprikaLyrics-Setup-windows-x64.exe"
    if (Test-Path $setupPath) {
        $setupMb = [Math]::Round((Get-Item $setupPath).Length / 1MB, 2)
        Write-Host "[build-rust] Built $setupPath ($setupMb MB)"
    }
} else {
    Write-Host "[build-rust] ISCC.exe not found; skipping installer compilation."
}
