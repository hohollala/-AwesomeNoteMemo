@echo off
setlocal
python "%~dp0nodememo_app.py" --mode installed --open
if errorlevel 1 pause
