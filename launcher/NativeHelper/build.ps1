$ErrorActionPreference = 'Stop'
$msvc = 'C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Tools\MSVC\14.44.35207'
$sdk = 'C:\Program Files (x86)\Windows Kits\10'
$sdkver = '10.0.26100.0'
$env:Path = "$msvc\bin\Hostx86\x86;$env:Path"
$env:INCLUDE = "$msvc\include;$sdk\Include\$sdkver\ucrt;$sdk\Include\$sdkver\shared;$sdk\Include\$sdkver\um;$sdk\Include\$sdkver\winrt"
$env:LIB = "$msvc\lib\x86;$sdk\Lib\$sdkver\ucrt\x86;$sdk\Lib\$sdkver\um\x86"
Set-Location $PSScriptRoot

& cl.exe /nologo /utf-8 /std:c++17 /EHsc /MT /O2 /DNDEBUG /c helper_core.cpp
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& cl.exe /nologo /utf-8 /std:c++17 /EHsc /MT /O2 /DNDEBUG /c helper.cpp
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& link.exe /nologo /DLL /MACHINE:X86 /OUT:NativeHelper.dll helper.obj helper_core.obj
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& cl.exe /nologo /utf-8 /std:c++17 /EHsc /MT /O2 /DNDEBUG test_core.cpp helper_core.cpp /Fe:test_core.exe
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& .\test_core.exe
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& cl.exe /nologo /utf-8 /std:c++17 /EHsc /MT /O2 /DNDEBUG test_install.cpp /Fe:test_install.exe
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& .\test_install.exe
exit $LASTEXITCODE
