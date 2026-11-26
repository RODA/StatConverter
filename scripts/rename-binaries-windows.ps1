# Get name and version from package.json
$packageJson = Get-Content "./package.json" -Raw | ConvertFrom-Json
$versionInfo = node -e "const info = require('./scripts/version-info').getVersionInfo(); process.stdout.write(JSON.stringify(info));"
$versionData = $versionInfo | ConvertFrom-Json
$normalizedVersion = $versionData.normalizedVersion
$name = if ($packageJson.build -and $packageJson.build.productName) { $packageJson.build.productName } else { $packageJson.name }

# Normalize name used in filenames (avoid spaces in file names we create)
$nameForFile = ($name -replace "\s+", "_")

# Define original and new file names (installer). electron-builder canonicalizes
# 1.3.03 to 1.3.3, so match the generated artifact using the normalized version, then
# rename it to a version-free name: SmartScreen builds its reputation per file, so a
# download name that stays the same across releases keeps the trust it has earned, and
# the download page never needs re-linking.
$originalFile = "build/output/${name} Setup $normalizedVersion.exe"
$newName = "${nameForFile}_setup_intel.exe"
$newPath = "build/output/$newName"

# Rename if file exists
if (Test-Path $originalFile) {
    Rename-Item -Path $originalFile -NewName $newName
    Write-Host "Renamed to $newName"
} else {
    Write-Error "Original file not found: $originalFile"
    exit 1
} 

# Rename the standalone portable executable to include the Intel suffix.
$portableCandidates = @(
    "build/output/${name} Portable $normalizedVersion.exe",
    "build/output/${name} $normalizedVersion.exe"
)
$portableNewName = "${nameForFile}_intel.exe"
$portableNewPath = "build/output/$portableNewName"
$portableOriginalFile = $portableCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1

if ($portableOriginalFile) {
    if ($portableOriginalFile -ne $portableNewPath) {
        Rename-Item -Path $portableOriginalFile -NewName $portableNewName
        Write-Host "Renamed portable executable to $portableNewName"
    } else {
        Write-Host "Portable executable already named $portableNewName"
    }
} else {
    Write-Warning "Portable executable not found. Checked: $($portableCandidates -join ', ')"
}

# Keep the Windows update channel. Its installer checksum and blockmap are refreshed
# after Azure signing, because signing changes the installer bytes.
$artifactDir = "build/output"
$patterns = @("*.yml", "*.yaml", "*.blockmap")

foreach ($pattern in $patterns) {
    $files = Get-ChildItem -Path $artifactDir -Filter $pattern -File -ErrorAction SilentlyContinue
    foreach ($f in $files) {
        if ($f.Name -like "latest*.yml" -or $f.Name -like "*setup*.exe.blockmap") {
            Write-Host "Keeping: $($f.Name)"
            continue
        }
        try {
            Remove-Item -Path $f.FullName -Force -ErrorAction Stop
            Write-Host "Removed: $($f.Name)"
        } catch {
            Write-Warning "Could not remove: $($f.Name) - $($_.Exception.Message)"
        }
    }
}

# Zip the entire unpacked tree, including DLLs and hidden files.
$unpackedDir = "build/output/win-unpacked"
$finalDirName = "$($nameForFile)_intel"
$finalDirPath = "build/output/$finalDirName"
if (Test-Path -LiteralPath $finalDirPath) { throw "Output folder already exists: $finalDirPath" }
Rename-Item -LiteralPath $unpackedDir -NewName $finalDirName -ErrorAction Stop
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zipPath = [IO.Path]::GetFullPath("build/output/$finalDirName.zip")
if (Test-Path $zipPath) { Remove-Item -LiteralPath $zipPath -ErrorAction Stop }
[IO.Compression.ZipFile]::CreateFromDirectory(
    [IO.Path]::GetFullPath($finalDirPath), $zipPath, [IO.Compression.CompressionLevel]::Optimal, $true
)
$archive = [IO.Compression.ZipFile]::OpenRead($zipPath)
try {
    $entries = @{}
    foreach ($entry in $archive.Entries) { $entries[$entry.FullName.Replace('\', '/')] = $entry.Length }
    $parent = (Resolve-Path $artifactDir).Path
    foreach ($file in (Get-ChildItem -LiteralPath $finalDirPath -Recurse -File -Force)) {
        $nameInZip = $file.FullName.Substring($parent.Length + 1).Replace('\', '/')
        if (!$entries.ContainsKey($nameInZip) -or $entries[$nameInZip] -ne $file.Length) {
            throw "Windows archive is missing or truncated: $nameInZip"
        }
    }
} finally {
    $archive.Dispose()
}
