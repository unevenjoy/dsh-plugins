---
description: "Codium buttons in the right sidebar for the previewed file and the workspace folder."
---

# Open in Codium

Adds a compact **Codium** button to the right sidebar:

- in the header of a previewed file (document preview tab) it opens that file in VSCodium;
- in the header of the **Files** tab it opens the workspace folder in VSCodium.

## How it works

The buttons reuse the `desktopFiles` Remote that DSH already uses to hand a Host
path to a native application: `applications` lists the handlers the operating
system registered for a path, and `open` launches one of them after the Host
verifies the path. The bundle has no Host route and starts no subprocess, so the
launch permissions stay owned by the shipped desktop-files service.

VSCodium is launched through its registered application bundle (for example
`/nix/store/…-vscodium/Applications/VSCodium.app` on Nix), not through a shell
command, so the deployment's `PATH` is irrelevant.

## Limits

- The button renders only when VSCodium is a registered handler for the path's
  type. On macOS that covers folders and text or source files; images, PDFs, and
  extensionless files generally have no VSCodium association and show no button.
- The file's Host path must be available to the preview; remote or unwritable
  sessions without a Host mapping show no button. The slots report a `hostId`
  for remote execution hosts, and the control hides itself there because the
  local desktop has no path to open.
- The application list is queried once per opened path; re-opening a tab queries
  again. Installing VSCodium while the page is open needs a new preview or a page
  reload before its button appears.
- When no VSCodium handler is registered for the path, the control renders
  nothing — the same silent behavior as the shipped native-open controls.

A failed launch keeps the chip narrow: its label becomes **Error** / **Ошибка**
(with color and tooltip), and the next click tries again.
