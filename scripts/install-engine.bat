@echo off
chcp 65001 >nul
setlocal

echo ==================================================
echo   Zotero Bilingual Reader - Engine Installer
echo   Install uv and pdf2zh_next (BabelDOC)
echo ==================================================
echo.

set "PATH=%USERPROFILE%\.local\bin;%PATH%"

where uv >nul 2>&1
if errorlevel 1 (
    if not exist "%USERPROFILE%\.local\bin\uv.exe" (
        echo [1/3] Installing uv...
        powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://astral.sh/uv/install.ps1 | iex"
        if errorlevel 1 (
            echo [ERROR] Failed to install uv.
            pause
            exit /b 1
        )
    )
) else (
    echo [1/3] uv already installed.
)

set "UV_EXE=uv"
if exist "%USERPROFILE%\.local\bin\uv.exe" set "UV_EXE=%USERPROFILE%\.local\bin\uv.exe"

echo [2/3] Installing Python 3.12 and pdf2zh-next...
"%UV_EXE%" tool install --python 3.12 pdf2zh-next
if errorlevel 1 (
    echo [ERROR] Failed to install pdf2zh-next.
    pause
    exit /b 1
)

echo [3/3] Verifying pdf2zh_next.exe...
if exist "%USERPROFILE%\.local\bin\pdf2zh_next.exe" (
    "%USERPROFILE%\.local\bin\pdf2zh_next.exe" --version
) else (
    pdf2zh_next.exe --version
)

echo.
echo Done! Now install zotero-bilingual-reader.xpi in Zotero.
pause
