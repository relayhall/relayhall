# Third-party licence inventory

Licences for third-party assets shipped in the RelayHall source tree (npm
package licences are tracked by their own manifests). Every entry carries the
verbatim licence text or a pointer to it in-tree.

## IBM Plex Sans and IBM Plex Mono (webfonts)

- **Files:** `frontend/src/assets/fonts/IBMPlexSans-{Regular,Italic,Medium,SemiBold,Bold}.woff2`,
  `frontend/src/assets/fonts/IBMPlexMono-{Regular,Medium}.woff2`
- **Source:** npm `@ibm/plex-sans` 1.1.0, `@ibm/plex-mono` 2.5.0 (complete woff2 faces)
- **Licence:** SIL Open Font License 1.1 — verbatim text below.

---

Copyright © 2017 IBM Corp. with Reserved Font Name "Plex"

This Font Software is licensed under the SIL Open Font License, Version 1.1.

This license is copied below, and is also available with a FAQ at: http://scripts.sil.org/OFL


-----------------------------------------------------------
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded, 
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.

## Application Dependencies, SBOMs, and Source Offer

- **Root Attribution Notice:** [`NOTICE`](../NOTICE)
- **Dependency Licence Policy:** [`dependency-policy.json`](../dependency-policy.json)
- **CycloneDX 1.6 Application SBOMs:**
  - `deployment/sbom/sbom.backend.json` (`relayhall-backend` npm graph)
  - `deployment/sbom/sbom.frontend.json` (`relayhall-frontend` npm graph)
  - `deployment/sbom/sbom.cli.json` (`cli/relayhall` Python environment)
- **Written Source Offer & Image Publish Gate:** [`docs/source-offer.md`](source-offer.md) and `deployment/sbom/source-offer.json`

## Windows x64 Self-Contained Connector Bundled Runtime

- **Pinned archive:** `python-3.13.12-embed-amd64.zip` (`cli/connector-bundle-pins.json`,
  SHA-256 `76f238f606250c87c6beac75dccd35ee99070a13490555936abb6cb64ecce3d0`)
- **Inventory:** `deployment/sbom/sbom.connector-windows-x64.json`
- **Licences:** PSF-2.0 (CPython 3.13.12), Apache-2.0 (OpenSSL 3.0.18), blessing (SQLite 3.50.4),
  MIT (libffi, expat), Zlib (zlib), bzip2-1.0.6 (bzip2 1.0.8), 0BSD (xz/lzma),
  BSD-2-Clause (mpdecimal), and Microsoft Visual C++ Redistributable runtime DLLs shipped in the
  PSF embeddable package. Verbatim upstream `LICENSE.txt` and `NOTICE.runtime.txt` are retained in
  every generated bundle.
