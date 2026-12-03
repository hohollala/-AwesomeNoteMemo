param([string]$Output = "dist/NodeMemo-Android.apk")
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$web = Join-Path $repo 'stitch_node_note_maker'
$sdk = if ($env:ANDROID_HOME) { $env:ANDROID_HOME } else { Join-Path $env:LOCALAPPDATA 'Android/Sdk' }
$tools = Join-Path $sdk 'build-tools/36.0.0'
$platform = Join-Path $sdk 'platforms/android-36/android.jar'
$key = Join-Path $env:USERPROFILE '.android/debug.keystore'
$destination = [IO.Path]::GetFullPath($Output, $repo)
$stage = Join-Path ([IO.Path]::GetTempPath()) ('nodememo-android-' + [guid]::NewGuid())
New-Item -ItemType Directory -Force $stage, (Split-Path $destination), (Join-Path $stage 'assets/web'), (Join-Path $stage 'classes'), (Join-Path $stage 'dex') | Out-Null

function Run-Native([string]$Executable, [string[]]$Arguments) {
    & $Executable @Arguments
    if ($LASTEXITCODE) { throw "$Executable failed with exit code $LASTEXITCODE" }
}
$webAssets = @('index.html','app-name.js','app-icon.png','appearance.js','appearance.css','note-preview.css','canvas.css','workspace.css','workspace.js','workspace-store.js','node-connections.js',
    'node-ports.js','note-editor.js','1','2','3','vendor')
foreach ($item in $webAssets) {
    Copy-Item -LiteralPath (Join-Path $web $item) -Destination (Join-Path $stage 'assets/web') -Recurse
}
Run-Native javac @('-encoding','UTF-8','--release','8','-classpath',$platform,'-d',(Join-Path $stage 'classes'),(Join-Path $PSScriptRoot 'MainActivity.java'))
Run-Native jar @('--create','--file',(Join-Path $stage 'classes.jar'),'-C',(Join-Path $stage 'classes'),'.')
Run-Native (Join-Path $tools 'd8.bat') @('--min-api','26','--lib',$platform,'--output',(Join-Path $stage 'dex'),(Join-Path $stage 'classes.jar'))
$unsigned = Join-Path $stage 'unsigned.apk'
$resources = Join-Path $stage 'resources.zip'
Run-Native (Join-Path $tools 'aapt2.exe') @('compile','--dir',(Join-Path $PSScriptRoot 'res'),'-o',$resources)
Run-Native (Join-Path $tools 'aapt2.exe') @('link','-I',$platform,'--manifest',(Join-Path $PSScriptRoot 'AndroidManifest.xml'),'-A',(Join-Path $stage 'assets'),'-o',$unsigned,$resources)
$rebuilt = Join-Path $stage 'with-dex.apk'
$zipScript = 'import sys, zipfile; raw, dex, output = sys.argv[1:]; source = zipfile.ZipFile(raw); target = zipfile.ZipFile(output, "w"); [target.writestr(entry, source.read(entry)) for entry in source.infolist()]; target.write(dex, "classes.dex", zipfile.ZIP_DEFLATED); target.close(); source.close()'
Run-Native python @('-c',$zipScript,$unsigned,(Join-Path $stage 'dex/classes.dex'),$rebuilt)
$unsigned = $rebuilt

$aligned = Join-Path $stage 'aligned.apk'
Run-Native (Join-Path $tools 'zipalign.exe') @('-f','-p','4',$unsigned,$aligned)
Run-Native (Join-Path $tools 'apksigner.bat') @('sign','--v4-signing-enabled','false','--ks',$key,'--ks-key-alias','androiddebugkey','--ks-pass','pass:android','--key-pass','pass:android','--out',$destination,$aligned)
Run-Native (Join-Path $tools 'apksigner.bat') @('verify','--verbose',$destination)
Get-Item -LiteralPath $destination

