# Distribution and components

The code distributed in this npm package is licensed under MIT. It does not
contain the micam backend, third-party Java runtime, FFmpeg binary, or
ffmpeg-for-homebridge installer. The runtime manifest contains provenance and
SHA-256 identifiers only; it does not grant rights to the identified components.
The included `backend/bridge.jar` contains only the original MIT-licensed
`mijia.bridge` adapter classes built from the supplied Java source.
No micam or Jackson implementation classes are included in that JAR.

The Homebridge settings page and optional local setup command import runtime
files already available on the user's machine. It does not download them or upload them to npm. Local runtime files
are separate from the package and retain their original rights and notices.

- micam, commit `2cc9d9e7607014d1d05c17bc5676544fbb0d5d24`, with local
  authentication and home-selection fixes. Source:
  https://github.com/eugeneRover/micam . The pinned repository has no license.
  No redistribution permission is asserted by this package.
- Eclipse Temurin / OpenJDK 21, Linux x64 glibc and musl, and a separately pinned Linux ARM64 glibc runtime. Source:
  https://github.com/adoptium/containers . The importer retains all existing
  runtime legal notices. Image digests and file hashes are in
  `runtime-manifest.json`. ARM64 Temurin and FFmpeg release URLs, archive checksums and runtime file hashes are in `runtime-manifest-arm64.json`.
- The known local runtime includes FFmpeg for Homebridge 2.2.2 / FFmpeg 8.0,
  built with `--enable-nonfree`. That binary is excluded from this npm package.
  Source/build information: https://github.com/homebridge/ffmpeg-for-homebridge .
- npm resolves `@homebridge/plugin-ui-utils` (MIT), `tough-cookie` (BSD-3-Clause),
  `tar` (BlueOak-1.0.0), and their dependencies separately, under their respective
  licenses. They are not bundled in the published tarball.
- The optional local fan and lamp adapter uses `miio-lite` 0.15.7 (MIT),
  installed by npm under its original license, and the public Xiaomi MIoT model
  catalogue. `miio-lite` is a fork of `miio` (Copyright 2017 Andreas Holstenson)
  without the legacy CLI dependency. Sources: https://github.com/smarthomefans/miio
  and https://github.com/aholstenson/miio .
  The adapter is original code and device credentials are loaded only from
  an existing private Homebridge configuration or the private local store.

The HomeKit streaming delegate uses Homebridge's public HAP API and requires
neither `homebridge-camera-ffmpeg` nor an independent relay service.

The optional Matter camera implementation resolves `@matter/main` and
`@matter/nodejs` 0.18.0 (Apache-2.0) and `werift` 0.25.1 (MIT), together with
their transitive npm dependencies under their own licenses. These libraries
are installed by npm, not bundled in this package tarball. Matter development
attestation credentials are supplied by the SDK. This package is an experimental
development device and makes no certification claim. WebRTC media encryption and
signaling use these libraries; FFmpeg conversion continues to use the separately
imported local binary described above.

The Xiaomi cloud metadata request schemas were independently established from
static inspection of the public official Mi Home Android application, version
11.8.707. No APK, DEX, decompiled implementation, Xiaomi application code, or
third-party application binary is included in this repository or npm package.

The optional legacy-camera backend downloads the unmodified upstream go2rtc
v1.9.15 Linux amd64 or arm64 release for the host CPU only when a supported legacy model is selected.
The executable is verified against its pinned size and SHA-256 before use;
it is not bundled in the npm package. The cache retains the following license.
Source and license: https://github.com/AlexxIT/go2rtc/tree/v1.9.15 and
https://github.com/AlexxIT/go2rtc/blob/v1.9.15/LICENSE .

The Linux Xiaobai PTZ executables build the project's helper in `helpers/xiaobai-ptz`
with the pinned go2rtc library. The package includes dependency notices in
`bin/xiaobai-licenses`. The helper does not include the Mi Home app or its assets.

```text
MIT License

Copyright (c) 2022 Alexey Khit

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
The adapter implements the narrow rename and existing-room move requests itself.
Using a local runtime does not establish permission to redistribute it. Users
must have the right to use their existing files and comply with their notices.
