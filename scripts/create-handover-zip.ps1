param(
  [string] $OutputPath
)

$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if (-not $OutputPath) {
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $OutputPath = Join-Path (Split-Path $projectRoot -Parent) "backend-codex-handover-$stamp.zip"
}
$OutputPath = [IO.Path]::GetFullPath($OutputPath)
$projectPrefix = $projectRoot.TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
if ($OutputPath.StartsWith($projectPrefix, [StringComparison]::OrdinalIgnoreCase)) {
  throw 'The handover ZIP must be written outside the backend project folder.'
}
if (Test-Path -LiteralPath $OutputPath) {
  throw "Refusing to overwrite existing handover ZIP: $OutputPath"
}

Add-Type -AssemblyName System.IO.Compression
$stream = [IO.File]::Open($OutputPath, [IO.FileMode]::CreateNew)
$archive = [System.IO.Compression.ZipArchive]::new($stream, [System.IO.Compression.ZipArchiveMode]::Create)
try {
  Get-ChildItem -LiteralPath $projectRoot -Force -Recurse -File | ForEach-Object {
    $file = $_
    $relative = $file.FullName.Substring($projectRoot.Length + 1)
    $segments = $relative -split '[\\/]'
    if ($segments | Where-Object { $_ -in @('.git', 'node_modules', 'dist', 'coverage') }) { return }

    $name = $file.Name
    $isExampleEnv = $name -match '(^\.env(?:\..+)?\.example$|\.env\.example$)'
    $isEnvFile = (($name -match '^\.env(?:\..*)?$' -or $name -match '(^|\.)[^/\\]+\.env$' -or $name -eq 'restore-test.env') -and -not $isExampleEnv)
    $isSecretFile = $name -match '(^|\.)(secret|secrets|credentials?)(\.|$)|^(id_rsa|id_ed25519)$|\.(pem|key|p12|pfx)$'
    if ($isEnvFile -or $isSecretFile) { return }

    $entryName = $relative.Replace('\', '/')
    $entry = $archive.CreateEntry($entryName, [System.IO.Compression.CompressionLevel]::Fastest)
    $input = [IO.File]::OpenRead($file.FullName)
    $output = $entry.Open()
    try { $input.CopyTo($output) } finally { $output.Dispose(); $input.Dispose() }
  }
} finally {
  $archive.Dispose()
  $stream.Dispose()
}

Write-Output "Created secret-filtered handover ZIP: $OutputPath"
