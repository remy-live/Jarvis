@echo off
rem ============================================================
rem  JARVIS ARCADE - demarrage complet
rem
rem  Ouvre le serveur, le pont Kinect, puis le laboratoire.
rem  Double-clic, ou "demarrer.bat labo" / "demarrer.bat jeu".
rem
rem  L'ORDRE COMPTE : la borne cherche le pont a son demarrage et
rem  s'en passe s'il ne repond pas encore. Le pont part donc en
rem  premier, et la page n'est ouverte qu'apres.
rem ============================================================

cd /d "%~dp0"

set PAGE=labo.html
if /i "%~1"=="jeu" set PAGE=
if /i "%~1"=="labo" set PAGE=labo.html

echo.
echo  [1/3] Mise a jour du depot...
git pull --ff-only
if errorlevel 1 (
    echo.
    echo  Mise a jour impossible. Des modifications locales bloquent peut-etre
    echo  le pull. Le demarrage continue avec la version presente sur le disque.
    echo.
)

echo  [2/3] Lancement du pont Kinect...
if exist "bridge\KinectBridge\KinectBridge.csproj" (
    start "JARVIS - pont Kinect" cmd /k "cd /d "%~dp0bridge\KinectBridge" && dotnet run"
) else (
    echo  Pont introuvable : dossier bridge\KinectBridge absent.
)

echo  [3/3] Lancement du serveur...
start "JARVIS - serveur" cmd /k "cd /d "%~dp0" && npm start"

rem Le pont compile a son premier lancement : on lui laisse le temps de
rem repondre avant d'ouvrir la page, sinon la borne demarre sans lui.
echo.
echo  Demarrage en cours, patientez une quinzaine de secondes...
timeout /t 15 /nobreak >nul

start "" "http://localhost:8000/%PAGE%"

echo.
echo  Pret. Deux fenetres sont ouvertes :
echo    - JARVIS - pont Kinect : doit afficher "Version du pont : 2"
echo    - JARVIS - serveur     : doit afficher l'adresse du site
echo.
echo  Pour tout arreter : fermez ces deux fenetres.
echo.
pause
