@echo off
rem Runs the WhatsApp bot and restarts it if node exits.
rem Started at logon by the "WhatsAppAgent" scheduled task. Restart = kill the node PID.
cd /d "%~dp0"
:loop
echo %date% %time% starting bot>> bot.log
"C:\Program Files\nodejs\node.exe" --env-file=.env src/index.js >> bot.log 2>&1
set code=%errorlevel%
rem 78 = unlinked, banned or a second copy: restarting would only make it worse.
if %code%==78 (
  echo %date% %time% bot stopped, see the STOPPED line above>> bot.log
  exit /b 78
)
echo %date% %time% bot exited with code %code%, restarting in 15s>> bot.log
timeout /t 15 /nobreak > nul
goto loop
