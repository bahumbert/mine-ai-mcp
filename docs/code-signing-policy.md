# Code signing policy

**The Windows setup is unsigned, on purpose for now.** A certificate Windows trusts costs money every year, and we
have not found a free one for this project. If that changes, this page and the release notes will say so.

## What that means for you

- Windows warns you when you open the setup, and shows no verified publisher. What you see and what to do:
  [the Windows guide](install/windows.md#the-windows-warning).
- The setup, `CraftyFolk-Setup-<version>.exe`, is built in the open: `.github/workflows/release-windows.yml` builds it on a
  GitHub-hosted runner from a `pre-alpha-X.Y.Z` tag of this repository.
- Each release holds the setup's SHA-256 checksum (`.sha256`) and a `release.txt` with the tag, the commit and the build's
  link. A checksum shows that your download is the released file; it does not replace a signature.

## Files inside

- `bun.exe` (Oven's Bun) is shipped as its publisher signed it.
- The uninstaller `unins000.exe` is unsigned.

## Components

Everything shipped is this repository (MIT), the open-source npm packages bundled into the app, `minecraft-data` (MIT,
copied into the app as files), and `bun.exe` (Oven's Bun: MIT, with JavaScriptCore and WebKit
statically linked under LGPL-2, as Bun's own licence file says). The 136 bundled npm packages: 122 MIT, 6 ISC, 4
BSD-3-Clause, 1 BSD-2-Clause, 2 Apache-2.0, and 1 BSD (`vec3`, which gives no version). Their notices are in
`THIRD-PARTY-NOTICES.txt` in the install folder.

The `.agent` submodule listed in `.gitmodules` is a private development folder (notes, tests, tooling). No build
fetches it, and no release contains it.

## Team roles

- Committers and reviewers: [bahumbert](https://github.com/bahumbert).
- Releases are published by hand by [bahumbert](https://github.com/bahumbert).

## Privacy

What the program sends over the network, and who chooses each contact, is in [privacy.md](privacy.md).
