$ErrorActionPreference = 'Stop'

function Require-Command([string]$Name) {
    if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
        throw "Required command '$Name' was not found. Install Git and GitHub CLI, reopen PowerShell, and retry."
    }
}

Require-Command 'git'
Require-Command 'gh'

$source = (Resolve-Path (Split-Path -Parent $MyInvocation.MyCommand.Path)).Path
$repoUrl = 'https://github.com/holdenkomododragon-wq/yourgym-website.git'
$work = Join-Path $env:TEMP ('yourgym-publish-' + [guid]::NewGuid().ToString('N'))

try {
    gh auth status 2>&1 | Out-Host
    if ($LASTEXITCODE -ne 0) {
        Write-Host 'Sign in to GitHub first...' -ForegroundColor Yellow
        gh auth login
        if ($LASTEXITCODE -ne 0) { throw 'GitHub sign-in did not complete.' }
    }
    gh auth setup-git
    if ($LASTEXITCODE -ne 0) { throw 'Could not configure Git to use your GitHub sign-in.' }

    Write-Host 'Downloading the current main branch from your real repository...' -ForegroundColor Cyan
    git clone --branch main $repoUrl $work
    if ($LASTEXITCODE -ne 0) { throw 'Could not clone the existing repository. Check your GitHub access and internet connection.' }

    Write-Host 'Copying the updated website files into the cloned repository...' -ForegroundColor Cyan
    robocopy $source $work /E /XD .git /XF '*.zip' | Out-Host
    $copyCode = $LASTEXITCODE
    if ($copyCode -ge 8) { throw "File copy failed (robocopy exit code $copyCode)." }

    Set-Location $work
    git add -A
    if ($LASTEXITCODE -ne 0) { throw 'Git could not stage the updated files.' }
    git diff --cached --quiet
    $diffCode = $LASTEXITCODE
    if ($diffCode -eq 0) {
        Write-Host 'GitHub already has these exact files; no new commit was needed.' -ForegroundColor Yellow
    } elseif ($diffCode -eq 1) {
        git commit -m 'Add iPhone and iPad install button to homepage'
        if ($LASTEXITCODE -ne 0) { throw 'Git commit failed.' }
        git push origin main
        if ($LASTEXITCODE -ne 0) { throw 'Push failed. Your live GitHub repository has NOT been updated.' }
    } else {
        throw 'Git could not inspect staged changes.'
    }

    Write-Host 'Verifying the actual file on GitHub...' -ForegroundColor Cyan
    $rawUrl = 'https://raw.githubusercontent.com/holdenkomododragon-wq/yourgym-website/main/index.html'
    $liveHtml = (Invoke-WebRequest -Uri $rawUrl -UseBasicParsing).Content
    if ($liveHtml -notmatch 'Download for iPhone or iPad' -or $liveHtml -notmatch './app/install.html') {
        throw 'The pushed homepage could not be verified on GitHub. Do not assume the website is updated.'
    }

    Write-Host ''
    Write-Host 'SUCCESS: GitHub main/index.html now contains the iPhone/iPad button and install-page link.' -ForegroundColor Green
    Write-Host 'GitHub file: https://github.com/holdenkomododragon-wq/yourgym-website/blob/main/index.html'
    Write-Host 'Website: https://yourgym.us'
    Write-Host 'If the website still shows the old page, wait a few minutes for GitHub Pages, then hard-refresh with Ctrl+F5.'
    Start-Process 'https://github.com/holdenkomododragon-wq/yourgym-website/blob/main/index.html'
} finally {
    Set-Location $source
    if (Test-Path $work) { Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue }
}
