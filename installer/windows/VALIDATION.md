# Windows installer validation — 2026-10-15

These are observed results on WS-PPRASHANTH, Windows 11 x64, with the normal
non-elevated desktop account and separate SYSTEM scheduled tasks. They are synthetic
validation results, not a production signing approval, live-key check or MDM pilot.

## Tested packages

Installer source: `4f5752252aaf47054713ea188ddbe892769baa32`.
Native Phi source: `5af476ec` (full commit recorded in each payload),
Phi version `0.83.0-exo.67`.

| Setup version | Installer SHA-256 | Bytes |
|---|---|---:|
| 0.2.0 | `cdc2e33e4bcb35630e3ce4b81d9e2c186c2b10e40aff3e18535810d36dcfa04a` | 161401391 |
| 0.2.1 | `eef02b48680eaedbcc10c1a055e5bead1290fb5097f6295975da80c542f47df8` | 161401402 |

The runtime ZIP SHA-256 was
`c85be9d1d07d29c9328ef8c3c5a491e1288329caeb2a14486ec4d4d05db5603c`.
Both installers are explicitly unsigned internal candidates. No LKG was promoted.

## Observed machine lifecycle

| Check | Result |
|---|---|
| SYSTEM silent 0.2.0 installation | Exit 0; record, shortcuts and PATH present; detection 0 |
| Missing Git Bash prerequisite | Installed successfully; native tools worked afterward |
| SYSTEM user connection | No connection profile created |
| Repeat installation | Exit 0; detection 0 |
| Corrupted owned license fixture | Detection 1 |
| Repair | Exit 0; detection 0; original file hash restored |
| Upgrade to 0.2.1 | Exit 0; detection 0; 0.2.0 retained |
| Silent uninstall | Exit 0; machine record and managed files removed; detection 1 |
| Shared Git and unrelated PATH segments | Retained exactly |
| Reinstall 0.2.1 | Exit 0; detection 0 |
| User connection and credential across the complete cycle | Retained; synthetic fixture cleaned afterward |

The first installation reused an owned directory left by an unsuccessful WSL prototype,
with no active product record. The later uninstall/reinstall exercised a clean target.
The native package uses no WSL components. The prototype's optional Windows features
had already requested a restart; this test did not restart Windows or establish a
clean-OS reboot result.

## Native user/runtime checks

Nine foundation checks passed: normal desktop identity; synthetic Credential Manager
save/read/delete; CRT argument round-trip; bounded blocked stdin; bounded inherited
output pipes; masked key and layout screenshots; SYSTEM identity; SYSTEM refusal to
save a user key; and SYSTEM refusal to create a user profile.

The real Windows Phi executable completed a loopback-only OpenAI-compatible SSE
fixture with five requests: file read, Git Bash command, fd find, ripgrep search and
final response. Version, branded help, managed model catalog and sanctioned
`phi auth token` environment-reference checks passed. No paid API or real key was used.
The installed launcher also resolved the synthetic saved credential through
`phi auth token`; its stdout was compared privately and never written to evidence.

Portable installer tests: 32 passed. Native .NET builds: no errors or warnings.
Root `npm run check` and isolated `./test.sh` passed. A CI-only concurrency fixture
race was fixed by waiting for streaming instead of assuming a 10 ms startup.
GitHub and Roadrunner statuses must be checked for the latest PR commit.

## MDM upgrade detection

On the installed 0.2.1 package, the rendered detector accepted an older minimum and
its exact version/package, rejected a newer required version and a different source
commit at the same version, and rejected the unrendered template. Exit codes were
0, 0, 1, 1 and 1. This prevents an old installation or same-version rebuild from
suppressing an MDM upgrade/repair. Higher valid setup versions are retained.

Repeat read-only on an installed Windows test seat with 64-bit PowerShell:
`NativeTests/Test-MdmDetection.ps1 -Template mdm/Detect-Phi.ps1 -Evidence <new-folder>`.
Use the rendered detector included in each generated MDM bundle for deployment.

## Repeating the user fixture

`Phi.NativeTests.exe --runtime <app-folder> <new-evidence-folder>` tests the native
binary and its bundled tools without a live gateway key. Run as the desktop owner.

On an empty managed profile only, use
`Phi.NativeTests.exe --connection begin <app-folder> <evidence-folder>`, run the
machine lifecycle, then `--connection end <app-folder> <same-evidence-folder>`.
The public synthetic credential deliberately remains between begin/end so retention
can be measured. End checks metadata for concurrent edits before removing only its
four newly created configuration files and synthetic credential. Never use the
begin fixture on an existing connection; it refuses to overwrite one.

The `--user <evidence-folder>` and `--system <evidence-folder>` modes exercise the
foundation separately. Store any executable or script run as SYSTEM in an
administrator-protected folder, verify its hash after copying, and retain the JSON
results. Do not log `phi auth token` output or inspect an existing credential store.

## Remaining rollout work

Serval EXO-707 resolved source access. EXO-709 is escalated and awaiting assignment
for the approved Windows signing account/profile and workload identity, coordinated
with Felipe Arce and Rene Gonzalo Infante. No signing certificate was present on the
Windows seat; Phi has no signing secrets configured.

Complete runtime notices, trusted signing (including the generated uninstaller),
live catalog/tool verification with an individually minted key, a fresh-device/
restart test and an actual MDM pilot remain. The candidate is not fleet-deployable.
