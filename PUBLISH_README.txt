YOURGYM WEBSITE UPDATE — IMPORTANT

This ZIP contains the homepage update. The iPhone/iPad button is in the root index.html and points to ./app/install.html.

To publish the update to the EXISTING repository (not create a new repository):

1. Extract this ZIP.
2. Open PowerShell in the extracted folder (the folder containing PUBLISH_TO_GITHUB.ps1).
3. Run:

   Set-ExecutionPolicy -Scope Process Bypass
   .\PUBLISH_TO_GITHUB.ps1

4. Sign in to GitHub if asked.

The script clones holdenkomododragon-wq/yourgym-website, copies the extracted files over it, commits and pushes to main, then downloads main/index.html from raw.githubusercontent.com and checks that the iPhone/iPad button is actually present. It reports SUCCESS only after that verification passes.

After success, wait a few minutes for GitHub Pages and refresh https://yourgym.us with Ctrl+F5.

The iPhone/iPad option opens a mobile web app setup guide. It is not an IPA or App Store download.
