$ErrorActionPreference = "Stop"
$csc = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319\csc.exe"
$bin = Join-Path $PSScriptRoot "bin"
$output = Join-Path $bin "cua-helper.exe"
New-Item -ItemType Directory -Path $bin -Force | Out-Null
& $csc /nologo /target:exe /platform:x64 /optimize+ /reference:System.Web.Extensions.dll `
    "/out:$output" (Join-Path $PSScriptRoot "helper\windows\Program.cs")
if ($LASTEXITCODE -ne 0) { throw "Failed to build cua-helper.exe" }
Write-Output "built: $output"
