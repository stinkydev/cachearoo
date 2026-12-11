@rem The Node.js the installer bundles; keep in step with setup/deb/build-deb.sh
set NODE_VERSION=24.24.0
powershell -NoProfile -ExecutionPolicy Bypass -File fetch-node.ps1 -Version %NODE_VERSION% || exit /b 1
for /f "tokens=*" %%a in ('node ..\..\version.js') do set ver=%%a
iscc /Dversion=%ver% "Cachearoo.iss"
