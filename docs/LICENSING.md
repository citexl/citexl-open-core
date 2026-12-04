# Licensing

## The licence for CiteXL Open Core

CiteXL Open Core is licensed under the **Apache License, Version 2.0**. The full text is in [LICENSE](../LICENSE). The copyright holder is Techdome Solutions Private Limited, and the copyright notice is in [NOTICE](../NOTICE).

In plain words, the licence lets you:

- use the software for any purpose, including commercial use;
- change it and distribute your changes;
- distribute it, with or without changes, as part of your own product.

In return you must:

- include a copy of the licence and keep the copyright and attribution notices (the `NOTICE` file);
- mark files you changed;
- accept that the software comes with no warranty.

The licence also includes an explicit patent grant from every contributor, and it ends for anyone who starts a patent claim over the software.

## What the licence does not cover

- **The names and logos.** "CiteXL" and "Techdome", and their logos, are not licensed. You may say that your work is based on or compatible with CiteXL Open Core, but you may not use the names or logos as the name of your own product or service, or in a way that suggests we endorse it.
- **The hosted CiteXL service.** The hosted product includes features that are not in this repository (see [FEATURES.md](FEATURES.md)). They are not licensed here.
- **Third-party services.** Connecting this software to an outside service, such as a payment provider or a sign-in provider, is governed by that service's own terms.

## Contributions

Contributions are accepted under the same licence. See [CONTRIBUTING.md](../CONTRIBUTING.md).

## Third-party software

CiteXL Open Core uses third-party packages, each under its own licence. The complete list, with the licence text for each, is in [THIRD_PARTY_NOTICES](../THIRD_PARTY_NOTICES) and [THIRD_PARTY_NOTICES-npm.txt](../THIRD_PARTY_NOTICES-npm.txt).

The npm packages the backend and the app install are, by licence:

| Licence | Packages |
| --- | --- |
| MIT | 327 |
| ISC | 24 |
| BSD-2-Clause | 15 |
| Apache-2.0 | 7 |
| BSD-3-Clause | 5 |
| BlueOak-1.0.0 | 3 |
| OFL-1.1 (fonts) | 2 |
| MPL-2.0 | 2 |
| CC0-1.0 | 2 |

Most of these allow use in a product under any licence, as long as the notice is kept. Two items need a note:

- **`lightningcss`** is under the Mozilla Public License 2.0. It is a build-time dependency, installed from npm and used unmodified. The licence applies to its own files only, so it does not affect the licence of CiteXL code.
- **`sharp`** (image processing, used by the app build) installs a prebuilt native library, `libvips`, which is under the LGPL-3.0. It is installed from npm and used unmodified, as a separate component that is not copied into this repository. If you redistribute a built product that includes it, follow the LGPL terms for that component.

No package in the list is under the GPL or AGPL.

The `THIRD_PARTY_NOTICES-npm.txt` list is generated from an installed copy of the repository with `scripts/open-source-licenses/generate-npm-notices.mjs`. Package versions in it change as dependencies are updated, so it is regenerated for each release.

## Icons

The inline icons in `app/src/components/ui/Icons.astro` come from Lucide (ISC licence) and Feather (MIT licence). Their notices are in `THIRD_PARTY_NOTICES`.

## Questions about the licence

For questions about licensing, open an issue marked as a question. For anything that needs a private answer, use the private report described in [SECURITY.md](../SECURITY.md).
