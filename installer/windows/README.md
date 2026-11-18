# Phi for Windows — validation candidate

This is the standalone Windows installer for the native Exowatt Phi harness.
It is implementation work in progress, not an approved production rollout package.

Machine setup installs versioned program files and Git for Windows when Git Bash is absent.
It preserves an existing machine Git installation. Start-menu setup runs under the end user's
Windows account, validates their LiteLLM key and coding model, performs a disposable Phi
file-read check, then saves the key in Windows Credential Manager. SYSTEM never configures
a user key. The command launcher supplies the key only in the child process environment.

This package uses the Windows target already supported by scripts/build-binaries.sh.
It requires no WSL distribution or virtualization. The private managed agent folder is
%LOCALAPPDATA%/Exowatt/Phi/agent; existing ~/.pi configuration is retained.

Source layout: Core holds portable validation; Windows holds credentials, configuration,
native process handling and prerequisites; UI is the setup wizard; Launcher starts native
Phi; Dispatch resolves the active version; package contains NSIS; mdm contains deployment
commands and detection; Tests and NativeTests contain validation.

Build with .NET SDK 8, Python 3 and NSIS 3.09. Run the portable tests with
dotnet test installer/windows/Tests/Phi.Setup.Tests.csproj -c Release.
Build the native Phi ZIP with scripts/build-binaries.sh --platform windows-x64.
tools/build-candidate.py requires a clean committed tree, --dotnet, --cache, --runtime,
--runtime-sha256, --runtime-commit, and the explicit --allow-unsigned-candidate flag.
The runtime commit must be an ancestor of the installer source commit. Cached Git bytes,
its vendor Authenticode signer, native runtime bytes and installed file manifests are pinned.
Generated artifacts are ignored. Fetch the exact prerequisites with
`python3 installer/windows/tools/fetch-prerequisites.py --cache <folder>`.
Roadrunner (`.woodpecker/windows-installer.yaml`) runs the portable tests and compiles every
project for PRs and pushes that touch installer/windows/. Build the unsigned candidate on a Linux
box with the .NET 8 SDK, Bun, Node 22 and NSIS: `npm run hydrate:model-data`, then
`scripts/build-binaries.sh --offline-model-data --platform windows-x64 --out <runtime dir>`,
`fetch-prerequisites.py`, and `build-candidate.py --allow-unsigned-candidate ...` as above. It never
publishes or promotes an LKG.

Release gates: complete approved runtime/third-party notices; trusted Windows signing of
shipped product binaries and the uninstaller; full install/repair/upgrade/uninstall and
credential-flow validation; required repository checks; and an actual MDM pilot.
The unsigned candidate builder cannot produce an approved rollout artifact.

Observed Windows checks include silent SYSTEM installation with the missing Git Bash
prerequisite, repeat install, corruption detection/repair, upgrade, uninstall and reinstall.
User configuration and a synthetic credential survived that cycle, then were cleaned up.
The native runtime completed read/bash/find/grep against a loopback faux provider. All nine
user/SYSTEM foundation checks and 32 portable installer tests passed.
See [VALIDATION.md](VALIDATION.md) for exact package hashes, scope and remaining rollout work.
No real key was used; an actual MDM pilot and live gateway check are still required.

See mdm/README.md and the official credential contract:
https://phi.docs.exowatt.com/auth-token/. Never read an existing credential file directly;
external consumers use phi auth token. The key-check origin is fixed at
https://llm.dev.exowatt.com, with TLS validation and redirects disabled.
