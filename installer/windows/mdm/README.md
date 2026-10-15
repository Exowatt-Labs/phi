# Windows MDM deployment — candidate, pilot required

Package the approved signed installer as an Intune Win32 app with Microsoft's Content Prep
Tool. Install in System context; no user must be signed in.

- Install: Phi-Windows-<version>.exe /S
- Uninstall: "C:\Program Files\Exowatt\Phi\Uninstall.exe" /S
- Requirements: Windows 11 build 22621+, AMD64/x64. ARM64 is not supported by this package.
- Return codes: 0 success; 3010 soft reboot; 1633 unsupported platform; 1603 failure.
  Never map failures to success. Setup never automatically restarts Windows.
- Detection: use the generated package's Detect-Phi.ps1 in 64-bit PowerShell. The builder
  pins its minimum setup version, so an older install cannot suppress an MDM upgrade.
  At the same setup version, the installed package's source commit must also match;
  a rebuild therefore triggers repair. A newer valid installation satisfies detection.
  The source template deliberately fails
  until rendered by the builder. Installed files are verified; a user key is not a
  device-detection condition.

The runtime is native Windows. Git for Windows is bundled as a signed prerequisite and is
installed only when machine Git Bash is absent. Existing machine Git is preserved. WSL and
nested virtualization are not required.

After deployment, the user opens Phi Setup from Start and supplies their individual LiteLLM
key. The wizard checks catalog/model access and an actual disposable file-read through Phi
before saving the key in that user's Windows Credential Manager. No key is accepted in
installer arguments, MDM scripts, response files, payloads or logs. No fleet key is supported.

Setup adds its stable Program Files command folder to the machine PATH. Open a new terminal
after installation. Uninstall removes only the PATH entry setup added. Stable command and
Start-menu launchers resolve the active version through the owned machine record.

Upgrade/repair stages and verifies a version before switching it. Prior versions are retained.
Uninstall retains personal settings, sessions and Windows credentials, plus shared Git.
Use normal credential management and issuer revocation for offboarding.

Validate silent installation, repeat install, repair, upgrade, uninstall, restart handling,
and multiple-user/SYSTEM contexts before broad assignment. An unsigned candidate is not an
approved production artifact.

References:
https://learn.microsoft.com/en-us/intune/intune-service/apps/apps-win32-add
https://gitforwindows.org/
