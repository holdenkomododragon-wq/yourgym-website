# YourGym homepage cleanup
# This script removes decorative symbols from index.html and unused styles from styles.css.
# It never changes the EXE, CNAME, Supabase settings, or any other site file.

[CmdletBinding()]
param(
    [string]$RepoPath = $PSScriptRoot
)

$ErrorActionPreference = 'Stop'

function Invoke-Git {
    param([string[]]$GitArgs)
    & git -C $script:ResolvedRepo @GitArgs
    if ($LASTEXITCODE -ne 0) {
        throw ("Git command failed: git " + ($GitArgs -join ' '))
    }
}

function Remove-Matches {
    param(
        [string]$Text,
        [string]$Pattern,
        [string]$Replacement = '',
        [string]$Label
    )
    $count = [regex]::Matches($Text, $Pattern, [System.Text.RegularExpressions.RegexOptions]::Singleline).Count
    $updated = [regex]::Replace($Text, $Pattern, $Replacement, [System.Text.RegularExpressions.RegexOptions]::Singleline)
    Write-Host ("Removed {0} {1}." -f $count, $Label)
    return $updated
}

try {
    if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
        throw 'Git is not installed. Install Git for Windows, reopen PowerShell, and run this script again.'
    }

    $script:ResolvedRepo = (Resolve-Path -LiteralPath $RepoPath).Path
    $gitFolder = Join-Path $script:ResolvedRepo '.git'
    $htmlPath = Join-Path $script:ResolvedRepo 'index.html'
    $cssPath = Join-Path $script:ResolvedRepo 'styles.css'

    if (-not (Test-Path -LiteralPath $gitFolder)) {
        throw 'This folder is not a Git repository. Save this script inside your cloned yourgym-website folder and run it there.'
    }
    if (-not (Test-Path -LiteralPath $htmlPath) -or -not (Test-Path -LiteralPath $cssPath)) {
        throw 'index.html or styles.css is missing. Run the script from the yourgym-website repository folder.'
    }

    $remote = (& git -C $script:ResolvedRepo remote get-url origin 2>$null | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or $remote -notmatch 'holdenkomododragon-wq/yourgym-website') {
        throw 'The origin remote is not yourgym-website. This script stopped without editing files.'
    }

    $branch = (& git -C $script:ResolvedRepo branch --show-current 2>$null | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or $branch -ne 'main') {
        throw 'Your local repository is not on the main branch. Switch to main before running this script.'
    }

    $targetChanges = (& git -C $script:ResolvedRepo status --porcelain -- index.html styles.css 2>$null | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) {
        throw 'Could not inspect the local Git status.'
    }
    if (-not [string]::IsNullOrWhiteSpace($targetChanges)) {
        throw 'index.html or styles.css already has local changes. Back them up or restore them before running this cleanup.'
    }

    Write-Host ''
    Write-Host 'Checking the latest website files from GitHub...'
    Invoke-Git @('fetch', 'origin')
    Invoke-Git @('pull', '--ff-only', 'origin', 'main')

    $htmlOriginal = [System.IO.File]::ReadAllText($htmlPath)
    $cssOriginal = [System.IO.File]::ReadAllText($cssPath)
    $html = $htmlOriginal
    $css = $cssOriginal

    # Remove the check and separator marks beside the version note.
    $html = Remove-Matches $html '<div class="hero-note">.*?</div>' '<div class="hero-note">Windows desktop app - Version 1.8.25.30</div>' 'hero version note and its decorative marks'

    # Remove the arrow from the large equipment card.
    $html = Remove-Matches $html '<span class="arrow-round">.*?</span>' '' 'equipment-card arrows'

    # Remove the small icons from the two floating callout cards.
    $html = Remove-Matches $html '<span class="chip-icon">.*?</span>' '' 'floating-card icons'

    # Remove all decorative separators from the horizontal ticker.
    $html = Remove-Matches $html '<i>\|</i>' '' 'ticker separators'

    # Remove the three decorative step-card symbols.
    $html = Remove-Matches $html '<div class="step-symbol [^"]+">.*?</div>' '' 'step-card symbols'

    # Remove CSS that belonged only to the deleted symbols.
    $css = Remove-Matches $css '\.arrow-round\{[^}]*\}' '' 'arrow styles'
    $css = Remove-Matches $css '\.chip-icon\{[^}]*\}' '' 'floating-icon styles'
    $css = Remove-Matches $css '\.ticker-inner i\{[^}]*\}' '' 'ticker-symbol styles'
    $css = Remove-Matches $css '\.step-symbol\{[^}]*\}' '' 'step-symbol styles'
    $css = Remove-Matches $css '\.symbol-equipment\{[^}]*\}|\.symbol-movement\{[^}]*\}|\.symbol-plan\{[^}]*\}' '' 'step-symbol color styles'

    # Do not publish if the HTML still contains the known mojibake sequences.
    $badEncodingPattern = [regex]::Escape([string][char]0x00C3) + '|' + [regex]::Escape([string][char]0x00C2) + '|' + [regex]::Escape([string][char]0x00E2)
    if ($html -match $badEncodingPattern) {
        throw 'The HTML still contains corrupted character sequences. No updated files were saved.'
    }

    if ($html -eq $htmlOriginal -and $css -eq $cssOriginal) {
        Write-Host ''
        Write-Host 'The cleanup is already applied. There are no file changes to publish.' -ForegroundColor Green
        exit 0
    }

    $timestamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $backupHtml = $htmlPath + '.backup-' + $timestamp
    $backupCss = $cssPath + '.backup-' + $timestamp
    Copy-Item -LiteralPath $htmlPath -Destination $backupHtml
    Copy-Item -LiteralPath $cssPath -Destination $backupCss

    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($htmlPath, $html, $utf8NoBom)
    [System.IO.File]::WriteAllText($cssPath, $css, $utf8NoBom)

    Write-Host ''
    Write-Host 'Homepage cleanup is ready.' -ForegroundColor Green
    Write-Host 'Only index.html and styles.css were changed.'
    Write-Host 'The download link, YourGym.exe, CNAME, domain settings, and other files were not changed.'
    Write-Host ("Backups saved as: {0} and {1}" -f $backupHtml, $backupCss)
    Write-Host ''
    Write-Host 'Preview of the changes:' -ForegroundColor Cyan
    Invoke-Git @('diff', '--', 'index.html', 'styles.css')

    Write-Host ''
    $answer = Read-Host 'Publish these two website-file changes to GitHub now? Type Y to publish, or N to stop'
    if ($answer -notmatch '^(Y|YES)$') {
        Write-Host 'No changes were pushed. The edited files and backups remain on this computer.' -ForegroundColor Yellow
        exit 0
    }

    $staged = (& git -C $script:ResolvedRepo diff --cached --quiet 2>$null)
    if ($LASTEXITCODE -ne 0) {
        throw 'There are already staged Git changes. Unstage those changes before publishing this cleanup.'
    }

    Invoke-Git @('add', '--', 'index.html', 'styles.css')
    Invoke-Git @('diff', '--cached', '--check')
    Invoke-Git @('commit', '-m', 'Remove leftover decorative symbols from YourGym homepage')
    Invoke-Git @('push', 'origin', 'main')

    Write-Host ''
    Write-Host 'Published successfully to GitHub.' -ForegroundColor Green
    Write-Host 'Open https://yourgym.us and press Ctrl+F5 to refresh the homepage.'
}
catch {
    Write-Host ''
    Write-Host ('ERROR: ' + $_.Exception.Message) -ForegroundColor Red
    Write-Host 'Check git status before trying again. The script does not stage or push files automatically after an error.' -ForegroundColor Yellow
    exit 1
}
