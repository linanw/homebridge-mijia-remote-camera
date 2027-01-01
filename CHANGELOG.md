# Changelog

## 0.7.0-beta.6

- Keep HomeKit fan and lamp characteristic reads responsive during MIoT queries. Return the last confirmed state while one background read refreshes it. Return a HomeKit communication error promptly when a value is unavailable.
- Preserve confirmed command readback and Matter state reporting. See the [release notes](docs/releases/0.7.0-beta.6.md).

## 0.7.0-beta.5

- Add four-direction single-step Matter PTZ for the legacy `chuangmi.camera.xiaobai`. Bundle the control helper for Linux x64 and ARM64.
- Preserve the existing camera and endpoint identities. Verified all four directions against the physical camera from MatterDesk on Spark. See the [release notes](docs/releases/0.7.0-beta.5.md).
- Update the runtime bundle importer dependency to node-tar 8.2.4 to pass the production dependency audit.

## 0.7.0-beta.4

- Add an owner-local, per-camera maintenance pause and explicit resume for the unified platform. The pause persists by physical camera identity, clears the selected runtime's retries, and protects it from automatic reconnects and account refreshes without restarting other device adapters or removing its published HAP/Matter identities.
- Report maintenance readiness only after the selected runtime has drained its tracked media and helper processes. A failed drain leaves the maintenance barrier active. The existing account reauthorization barrier remains independent.
- Keep the original camera storage, pairing data, native runtime manifests and package dependencies. Back up Homebridge persistent data before upgrading or rolling back. Real CS2 ARM64 relay verification is pending; see [candidate verification](docs/releases/0.7.0-beta.4.md).

## 0.7.0-beta.3

- Add a pinned Linux ARM64 glibc runtime manifest and select the matching official go2rtc binary for legacy cameras. Preserve the existing x64 runtime manifest and go2rtc cache.
- Verify private component import and repeat validation on native ARM64, including the Java bridge, CPU-only synthetic H.264/AAC-ELD processing, and authenticated local go2rtc media.
- Real Xiaomi cameras and ARM HomeKit/Matter household connections remain pending validation. See [candidate verification](docs/releases/0.7.0-beta.3.md).

## 0.7.0-beta.2

- Preserve keyboard interaction while the unified settings page polls for device status, including when switching accounts and households.
- Refine mobile controls and dark-mode readability based on rendered settings verification.
- Treat an unreadable or redirected credential file as an unavailable account, keeping the other authorized account profiles operational.

## 0.7.0-beta.1

- Expand the original camera platform into a unified Mi Home platform with isolated account/region profiles, multiple homes, and selected camera, fan and lamp devices.
- Use discovered MIoT model capabilities for HomeKit and native Homebridge Matter fan and light endpoints, with independent device state and source metadata readback.
- Import existing configured local fan and desk lamp devices after verifying their actual model and device identity. Keep cloud discovery as the preferred route when the same physical device is found.
- Preserve the existing camera aliases, storage, HomeKit identities, Matter identities and ports. Preserve retained inventory when a provider session or home is temporarily unavailable.
- Add unified settings, local import, per-camera controls and the cache-only device ID/network panel. Keep camera-only configuration compatible.

## 0.6.0 — 2026-12-20

- Run additional configured cameras independently, so a failing C500 relay does not stop a local Xiaobai camera. Add cameras through the existing settings page without replacing the primary selection.
- Keep each camera's HomeKit UUID, Matter serial, endpoint and original Matter storage. Separate transport locks and ports, and read the single canonical Xiaomi account without copying login credentials.
- Pause every camera during account authorization; isolate failed companion startup and release all owned children on shutdown. Show actual video receipt and Matter availability separately for each camera.
- Restore the Matter service when returning to the published camera after changing selection. Regression coverage includes real concurrent Matter listeners, persistent identity, account paths and settings edits.
- This update does not claim to repair the C500 Pro remote relay's missing connection offers. A Matter-online camera can still have an unavailable source.

## 0.5.3 — 2026-12-03

- Update the private runtime importer to node-tar 8.1.0. The previous dependency failed the project's production dependency audit.
- This patch includes the device ID/network panel and shared MatterDesk camera metadata from 0.5.2. It uses the same private runtime bundle, camera identity, HomeKit pairing and Matter fabric data.
- Linux validation covered the dependency audit, runtime import fixtures, local Homebridge settings, and rollback. Camera and Apple Home account writes were not performed on production hardware during release testing.

## 0.5.2 — 2026-12-03

- Homebridge settings now show each discovered camera and its complete Xiaomi DID, last reported IP and MAC, including offline cameras and existing selected-camera records. The panel uses local data from the normal discovery process.
- The camera endpoint adds MatterDesk's common name and room cluster alongside the existing Xiaomi cluster. Source permissions, camera ownership and a fresh Xiaomi read govern cloud renames and moves. Apple Home delivery has separate binding and verified receipt status.
- Preserve the existing Homebridge storage, camera selection, child bridge and private runtime bundle during upgrade or rollback. The exchange path relative to Homebridge storage is mijia-remote-camera/mijia-homekit. Its adjacent mijia-metadata directory holds the private journal.
- This original plugin has no upstream merge. Tested on Linux with isolated Homebridge and authenticated Matter loopback, including commissioning, video, controls, reconnect, stable IDs and the previous settings form. Xiaomi provider and HomeKit receipts were exercised with fixtures. Actual Apple authorization and live camera writes were not exercised for this release.

## 0.5.1 — 2026-11-27

- Offer passive ICE-TCP alongside UDP for Matter WebRTC clients whose network policy prevents UDP candidates. Retain ICE authentication, DTLS and SRTP protection.
- Flush queued ICE candidates in ordered batches of at most 32, including candidates gathered while a previous batch is being delivered. Stop immediately when the session ends or is replaced.
- Clean up TCP protocols registered after a connection is cancelled during ICE gathering, without closing a replacement session that reuses its ID.
- Add real TCP-only encrypted RTP, cancellation cleanup and candidate batching regression coverage.
- Hardware validation: Synology DS1618+ Docker host network with the local Xiaobai camera; actual Edge playback at 640×360 with increasing decoded frames over TCP, plus a separate TCP-only camera RTP probe. Existing Matter nodes and pairings retained. Apple Home companion and long-term stability remain outside this verification.

## 0.5.0 — 2026-11-26

- Add a managed local TUTK video backend for the exact legacy model `chuangmi.camera.xiaobai`. Obtain device-scoped authorization from the selected Mi Home device instead of sending this model through the CS2/vendor lookup.
- Download the pinned official MIT go2rtc 1.9.15 Linux x64 binary only when a supported legacy camera is selected; verify its fixed size and SHA-256 before execution and on cache reuse. Keep the existing user-imported micam, Java and FFmpeg boundary.
- Keep credentials in private IPC/config files, authenticate the loopback backend API, and expose the existing loopback MPEG-TS interface to HomeKit and Matter. Confirm real decoded frames before reporting readiness, maintain a live connection, and clean up children on cancellation, shutdown or video loss.
- Preserve existing CS2 behavior and per-device HomeKit/Matter identities. Legacy support currently provides H264 video and snapshots; audio, talkback, PTZ and night controls remain unavailable for this legacy model.
- Hardware validation: Synology DS1618+ Homebridge Docker host network, selected local xiaobai, actual 1280×720 H264 decoding and two simultaneous MPEG-TS consumers. This local-model addition does not establish recovery of a different remote CS2 camera's relay connection. Apple Home room/name companion remains deferred.

## 0.4.4 — 2026-10-26

- Retry temporary Xiaomi device-lookup request failures during stream startup with the existing backoff, instead of permanently blocking the selected camera. Keep authentication, permission, selection and response-format failures blocked.
- Distinguish stream-connection failures and historical failures from errors in the current home/device picker.
- Add an explicit reconnect button for stopped connections without changing credentials, device selection or pairing. Preserve healthy connections, in-flight attempts and scheduled retry delays, and prevent a delayed reconnect from undoing a later pause or shutdown.

## 0.4.3 — 2026-10-24

- Name the existing HomeKit night-vision control 手动夜视 and add 自动夜视, with distinct `Name` and `ConfiguredName` values and the original service identity preserved.
- Reflect manual, automatic and off policies as two mutually exclusive switches. Serialize fresh mode checks and conditional changes with other camera-control requests, so an already-off switch does not disable the other mode.
- Synchronize both controls from confirmed Xiaomi/UI/Matter mode observations and prevent an older in-flight read from overwriting a newer observed mode.

## 0.4.2 — 2026-10-24

- Publish explicit HomeKit `ConfiguredName` values for the four camera direction switches: 云台向上, 云台向下, 云台向左 and 云台向右.
- Repair default service names in place while preserving existing custom configured names, service identifiers, pairing and automation targets.

## 0.4.1 — 2026-10-24

- Accept the trusted Homebridge storage alias used by Synology Docker during GUI component import. User-selected descendants still reject symbolic links and directory escapes.
- Verify GUI imports and immutable repeat imports through an aliased root, with legal notices preserved.
- Make encrypted loopback CASE tests independent of multicast discovery and bound unreachable-peer cleanup.

## 0.4.0 — 2026-10-24

- Add 60-second selected-camera metadata polling and manual refresh for the Mi Home name, home and room. Preserve accessory identity and active media during metadata updates.
- Add guarded owner-only device rename and moves to an existing room in the same Mi Home home, through the settings page and the vendor Matter metadata interface. Enable writes only after the runtime capability is validated. Each action sends one write and independently confirms the result; shared homes remain read-only.
- Validate real Chinese device-name rename/restore and moves between two existing rooms with independent readback and unchanged credentials. Cloud name rules can remove characters; exact readback rejects an emoji-normalized result rather than reporting confirmation.
- Keep Apple Home name/room writeback deferred. Room creation, room renaming, moves across homes and moves to the home root are unsupported.
- Add asynchronous local runtime import in Homebridge UI without requiring a terminal. Keep the fixed component hashes, legal notices, storage boundary and active-owner protection.
- Declare Node.js 22.13.1+ / 24 and Homebridge 1.11.4+ / 2 compatibility, with Homebridge 2.4.0 as the current development dependency. Add a public-source CI matrix and verification preparation notes.
- Preserve Unicode metadata and the cross-language revision fingerprint even when a container configures stdout/native argument encoding as US-ASCII; use strict UTF-8 through an ASCII-only internal rename transport. Bound Matter metadata strings to 160 UTF-8 bytes without silently truncating edits.

## 0.3.0

- Add finite up/down/left/right direction steps for validated camera models, optional HomeKit direction switches and the vendor Matter direction-step interface.
- Retain HomeKit video, real camera audio, talkback, night vision and experimental Matter camera streaming.

## 0.2.x

- Add experimental Matter Camera with WebRTC media, commissioning storage and multiple viewers sharing compatible encoders.
- Improve stream cleanup, negotiation and independent talkback ownership.

## 0.1.x

- Introduce the scoped standalone Homebridge platform, official Xiaomi sign-in, home/device selection and native HomeKit camera streaming.
- Add real PCMA/Opus listening, HomeKit talkback, validated night-vision control and local runtime import.
