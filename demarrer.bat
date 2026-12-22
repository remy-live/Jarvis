@echo off
setlocal
rem ============================================================
rem  JARVIS ARCADE - arret puis demarrage complet
rem
rem  Double-clic, ou :
rem     demarrer.bat          ouvre le laboratoire
rem     demarrer.bat jeu      ouvre la borne
rem     demarrer.bat stop     arrete tout, sans relancer
rem
rem  Il TUE d'abord ce qui tourne deja. Sans cela, un serveur
rem  oublie garde le port 8000 et le nouveau s'arrete sur
rem  "EADDRINUSE: address already in use".
rem
rem  L'ORDRE COMPTE ensuite : la borne cherche le pont a son
rem  demarrage et s'en passe s'il ne repond pas encore. Le pont
rem  part donc en premier, et la page n'est ouverte qu'apres.
rem ============================================================

rem ---------- Trouver le depot ----------
rem Le script marche depuis le depot (double-clic) comme depuis le dossier
rem Telechargements : on cherche le projet, on ne suppose pas qu'il est a
rem cote. Pour un dossier different, posez JARVIS_DIR avant d'appeler.
set "RACINE="
if exist "%~dp0scripts\serve.mjs" set "RACINE=%~dp0"
if not defined RACINE if defined JARVIS_DIR if exist "%JARVIS_DIR%\scripts\serve.mjs" set "RACINE=%JARVIS_DIR%\"
if not defined RACINE if exist "C:\jarvis\scripts\serve.mjs" set "RACINE=C:\jarvis\"
if not defined RACINE if exist "%USERPROFILE%\jarvis\scripts\serve.mjs" set "RACINE=%USERPROFILE%\jarvis\"
if not defined RACINE if exist "%USERPROFILE%\Jarvis\scripts\serve.mjs" set "RACINE=%USERPROFILE%\Jarvis\"

if not defined RACINE (
    echo.
    echo  Projet JARVIS introuvable.
    echo.
    echo  Cherche dans :
    echo    - le dossier de ce fichier : %~dp0
    echo    - C:\jarvis
    echo    - %USERPROFILE%\jarvis
    echo.
    echo  Si le projet est ailleurs, lancez :
    echo    set JARVIS_DIR=D:\chemin\vers\jarvis
    echo    %~nx0
    echo.
    pause
    exit /b 1
)

cd /d "%RACINE%"
echo.
echo  Projet : %CD%

set PORT_WEB=8000
set PORT_PONT=8181

set PAGE=labo.html
if /i "%~1"=="jeu" set PAGE=

rem ---------- 1. Tout arreter ----------
echo.
echo  [1/4] Arret de ce qui tourne deja...

rem Par le titre des fenetres ouvertes par ce script.
taskkill /f /fi "WINDOWTITLE eq JARVIS - serveur*" >nul 2>&1
taskkill /f /fi "WINDOWTITLE eq JARVIS - pont Kinect*" >nul 2>&1

rem Par le port, au cas ou la fenetre aurait ete renommee ou le
rem processus lance a la main. On ne tue QUE ce qui ecoute sur nos
rem deux ports : un "taskkill /im node.exe" emporterait au passage
rem tout autre travail en cours sur la machine.
call :tuer_port %PORT_WEB%
call :tuer_port %PORT_PONT%

rem Laisse a Windows le temps de liberer les ports.
timeout /t 2 /nobreak >nul

if /i "%~1"=="stop" (
    echo.
    echo  Tout est arrete.
    echo.
    timeout /t 3 >nul
    exit /b 0
)

rem ---------- 2. Mise a jour ----------
echo  [2/4] Mise a jour du depot...
git pull --ff-only
if errorlevel 1 (
    echo.
    echo  Mise a jour impossible : des modifications locales bloquent
    echo  peut-etre le pull. Le demarrage continue avec la version
    echo  presente sur le disque.
    echo.
)

rem ---------- 3. Pont puis serveur ----------
echo  [3/4] Lancement du pont Kinect...
if exist "bridge\KinectBridge\KinectBridge.csproj" (
    start "JARVIS - pont Kinect" cmd /k "cd /d "%RACINE%bridge\KinectBridge" && dotnet run"
) else (
    echo  Pont introuvable : dossier bridge\KinectBridge absent.
)

echo  [4/4] Lancement du serveur...
start "JARVIS - serveur" cmd /k "cd /d "%RACINE%" && npm start"

rem ---------- 4. Attendre le pont, puis ouvrir ----------
rem Le pont se recompile apres un git pull : inutile d'ouvrir la page
rem avant qu'il reponde, la borne basculerait sur la webcam.
echo.
echo  Attente du pont sur le port %PORT_PONT%...
set ESSAIS=0
:attendre
set /a ESSAIS+=1
netstat -ano | findstr ":%PORT_PONT%" | findstr LISTENING >nul 2>&1
if not errorlevel 1 goto pret
if %ESSAIS% geq 40 goto sans_pont
timeout /t 2 /nobreak >nul
goto attendre

:pret
echo  Pont pret.
goto ouvrir

:sans_pont
echo.
echo  Le pont n'a pas repondu en 80 secondes. La page s'ouvre quand
echo  meme : la webcam prendra le relais. Regardez la fenetre
echo  "JARVIS - pont Kinect" pour savoir ce qui bloque.

:ouvrir
start "" "http://localhost:%PORT_WEB%/%PAGE%"

echo.
echo  Pret. Deux fenetres sont ouvertes :
echo    - JARVIS - pont Kinect : doit afficher "Version du pont : 2"
echo    - JARVIS - serveur     : doit afficher l'adresse du site
echo.
echo  Pour tout arreter : demarrer.bat stop
echo.
pause
exit /b 0

rem ------------------------------------------------------------
:tuer_port
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":%~1" ^| findstr LISTENING') do (
    taskkill /f /pid %%p >nul 2>&1
)
exit /b 0
