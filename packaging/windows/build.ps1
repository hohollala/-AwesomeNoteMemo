param([string]$OutputDirectory = 'dist')
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$web = Join-Path $repo 'stitch_node_note_maker'
$destination = [IO.Path]::GetFullPath($OutputDirectory, $repo)
$stage = Join-Path ([IO.Path]::GetTempPath()) ('nodememo-windows-' + [guid]::NewGuid())
New-Item -ItemType Directory -Force $destination, $stage, (Join-Path $stage 'assets') | Out-Null
$webAssets = @('index.html','app-name.js','app-icon.png','appearance.js','appearance.css','note-preview.css','canvas.css','workspace.css','workspace.js','workspace-store.js','node-connections.js',
    'node-ports.js','note-editor.js','1','2','3','vendor')
foreach ($item in $webAssets) {
    Copy-Item -LiteralPath (Join-Path $web $item) -Destination (Join-Path $stage 'assets') -Recurse
}
$icon = Join-Path $PSScriptRoot 'NodeMemo.ico'
$buildArgs = @('--clean','--noconfirm','--onefile','--windowed','--name','NodeMemo','--icon',$icon,
    '--paths',$web,'--distpath',(Join-Path $stage 'exe'),'--workpath',(Join-Path $stage 'work'),
    '--specpath',$stage,'--add-data',((Join-Path $stage 'assets') + ';.'),
    (Join-Path $PSScriptRoot 'nodememo_desktop.py'))
pyinstaller @buildArgs
if ($LASTEXITCODE) { throw 'NodeMemo executable build failed.' }
$binary = Join-Path $stage 'exe/NodeMemo.exe'
Copy-Item -LiteralPath $binary -Destination (Join-Path $destination 'NodeMemo-Portable.exe') -Force
$installers = @(
    @{ Name = 'NodeMemo'; Language = 1033; Codepage = 1252; File = 'NodeMemo-Setup.msi' },
    @{ Name = '어썸노드메모'; Language = 1042; Codepage = 949; File = 'NodeMemo-Setup-ko.msi' }
)
foreach ($installer in $installers) {
    $output = Join-Path $destination $installer.File
    wix build -arch x64 -d "Binary=$binary" -d "AppIcon=$icon" -d "DisplayName=$($installer.Name)" -d "Language=$($installer.Language)" -d "Codepage=$($installer.Codepage)" (Join-Path $PSScriptRoot 'NodeMemo.wxs') -o $output
    if ($LASTEXITCODE) { throw "NodeMemo installer build failed: $($installer.File)" }
    Get-Item -LiteralPath $output
}
Get-Item -LiteralPath (Join-Path $destination 'NodeMemo-Portable.exe')

