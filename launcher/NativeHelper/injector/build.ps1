$ErrorActionPreference = 'Stop'
$msvc = 'C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Tools\MSVC\14.44.35207'
$sdk = 'C:\Program Files (x86)\Windows Kits\10'
$sdkver = '10.0.26100.0'
$env:Path = "$msvc\bin\Hostx86\x86;$env:Path"
$env:INCLUDE = "$msvc\include;$sdk\Include\$sdkver\ucrt;$sdk\Include\$sdkver\shared;$sdk\Include\$sdkver\um;$sdk\Include\$sdkver\winrt"
$env:LIB = "$msvc\lib\x86;$sdk\Lib\$sdkver\ucrt\x86;$sdk\Lib\$sdkver\um\x86"
Set-Location $PSScriptRoot

$flags = '/nologo', '/utf-8', '/std:c++17', '/EHsc', '/MT', '/O2', '/DNDEBUG', '/W4'

Write-Host '[1/2] NativeInjector.exe'
& cl.exe @flags /Fe:NativeInjector.exe native_injector.cpp /link /MACHINE:X86 /SUBSYSTEM:CONSOLE /INCREMENTAL:NO
if ($LASTEXITCODE -ne 0) { Write-Host "cl failed: $LASTEXITCODE"; exit $LASTEXITCODE }

Write-Host '[2/2] dummy_target.exe (test only, base 0x10000000, no ASLR)'
& cl.exe @flags /Fe:dummy_target.exe dummy_target.cpp /link /MACHINE:X86 /SUBSYSTEM:CONSOLE /INCREMENTAL:NO /BASE:0x10000000 /DYNAMICBASE:NO /FIXED
if ($LASTEXITCODE -ne 0) { Write-Host "cl failed: $LASTEXITCODE"; exit $LASTEXITCODE }

foreach ($name in 'NativeInjector.exe', 'dummy_target.exe') {
  if (-not (Test-Path $name)) { Write-Host "missing $name"; exit 1 }
  Write-Host "--- $name"
  & dumpbin.exe /nologo /headers $name | Select-String -Pattern 'machine \(x86\)|subsystem|image base|Dynamic base' | ForEach-Object { '  ' + $_.Line.Trim() }
}
exit 0
