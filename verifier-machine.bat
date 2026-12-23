@echo off
setlocal
rem ============================================================
rem  JARVIS - etat de la machine
rem
rem  Double-clic. Ne change RIEN : il lit et il affiche.
rem
rem  Deux causes classiques font qu'un mini PC rend bien moins
rem  que sa categorie, et toutes deux se voient ici :
rem
rem    1. le pilote graphique generique de Windows, au lieu du
rem       pilote Intel - l'iGPU calcule alors au ralenti ;
rem    2. un mode d'alimentation econome, qui bride la frequence
rem       sur une machine sans ventilateur.
rem
rem  Collez la sortie dans la conversation.
rem ============================================================

echo.
echo ===============================================
echo   JARVIS - ETAT DE LA MACHINE
echo ===============================================
echo.

echo [CARTE GRAPHIQUE ET PILOTE]
powershell -NoProfile -Command ^
  "Get-CimInstance Win32_VideoController | ForEach-Object { '  ' + $_.Name; '    pilote  : ' + $_.DriverVersion; '    date    : ' + $(if ($_.DriverDate) { $_.DriverDate.ToString('dd/MM/yyyy') } else { 'inconnue' }); '    memoire : ' + $(if ($_.AdapterRAM) { [string][math]::Round($_.AdapterRAM/1MB) + ' Mo' } else { 'partagee' }) }"
echo.
echo   Un pilote date de plus de deux ans, ou nomme
echo   " Microsoft Basic Display Adapter ", est le signe
echo   que le vrai pilote Intel n'est pas installe.
echo.

echo [ALIMENTATION]
powercfg /getactivescheme
echo.
echo   " Economie d'energie " ou " Equilibre " bride l'iGPU.
echo   Pour la borne, choisissez " Performances elevees ".
echo.

echo [PROCESSEUR]
powershell -NoProfile -Command ^
  "Get-CimInstance Win32_Processor | ForEach-Object { '  ' + $_.Name; '    coeurs    : ' + $_.NumberOfCores + ' (' + $_.NumberOfLogicalProcessors + ' fils)'; '    frequence : ' + $_.MaxClockSpeed + ' MHz annonces, ' + $_.CurrentClockSpeed + ' MHz a l''instant' }"
echo.
echo   Une frequence actuelle tres inferieure a celle annoncee,
echo   machine au repos, signale un bridage.
echo.

echo [MEMOIRE]
powershell -NoProfile -Command ^
  "$o = Get-CimInstance Win32_OperatingSystem; '  installee : ' + [math]::Round($o.TotalVisibleMemorySize/1MB,1) + ' Go'; '  libre     : ' + [math]::Round($o.FreePhysicalMemory/1MB,1) + ' Go (hors cache : ce chiffre seul ne prouve rien)'"
powershell -NoProfile -Command ^
  "$c = (Get-Counter '\Memory\%% Committed Bytes In Use' -EA SilentlyContinue).CounterSamples.CookedValue; if ($c) { '  engagee   : ' + [math]::Round($c) + ' %% de la limite - AU-DELA DE 85 %%, LA MACHINE PAGINE' } else { '  engagee   : compteur indisponible (nom francise)' }"
echo.
echo   Les huit plus gros consommateurs :
powershell -NoProfile -Command ^
  "Get-Process | Group-Object ProcessName | ForEach-Object { [pscustomobject]@{ Nom = $_.Name; Go = [math]::Round((($_.Group | Measure-Object WorkingSet64 -Sum).Sum)/1GB,2); N = $_.Count } } | Sort-Object Go -Descending | Select-Object -First 8 | ForEach-Object { '    ' + $_.Go.ToString('0.00') + ' Go  ' + $_.Nom + ' (x' + $_.N + ')' }"

echo [A VERIFIER DANS CHROME]
echo   Ouvrez  chrome://gpu  et cherchez la ligne
echo   " WebGL " : elle doit dire " Hardware accelerated ".
echo   Si elle dit " Software only ", tout le rendu passe par
echo   le processeur et rien d'autre n'explique la lenteur.
echo.

echo ===============================================
echo.
pause
