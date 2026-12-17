$ErrorActionPreference = "Stop"
$framework = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319"
$csc = Join-Path $framework "csc.exe"
$metadata = Join-Path $env:WINDIR "System32\WinMetadata"
$bin = Join-Path $PSScriptRoot "bin"
$output = Join-Path $bin "cua-helper.exe"
New-Item -ItemType Directory -Path $bin -Force | Out-Null
$references = @("System.Web.Extensions", "System.Drawing", "System.Windows.Forms", "System.Runtime",
    "System.Runtime.WindowsRuntime", "System.Runtime.InteropServices.WindowsRuntime", "System.Threading.Tasks") |
    ForEach-Object { "/reference:$framework\$_.dll" }
$references += @("Foundation", "Graphics", "Storage") | ForEach-Object { "/reference:$metadata\Windows.$_.winmd" }
$sources = Get-ChildItem (Join-Path $PSScriptRoot "helper\windows\*.cs") -Name |
    ForEach-Object { Join-Path $PSScriptRoot "helper\windows\$_" }
& $csc /nologo /target:exe /platform:x64 /optimize+ /codepage:65001 $references "/out:$output" $sources
if ($LASTEXITCODE -ne 0) { throw "Failed to build cua-helper.exe" }
Write-Output "built: $output"
