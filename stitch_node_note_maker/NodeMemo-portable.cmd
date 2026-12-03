@echo off
setlocal
python "%~dp0nodememo_app.py" --mode portable --open
if errorlevel 1 pause
