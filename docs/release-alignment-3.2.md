# 3.2 release alignment

App Store Connect and public Git references were read back on 31 December 2026. Store releases, source integration and direct downloads have separate states.

| Distribution | Observed version / build | Source evidence |
| --- | --- | --- |
| [Mac App Store](https://apps.apple.com/us/app/chinotto-thought-record/id6763830030) | 3.2.0 / 3.2.0, `READY_FOR_SALE`, build `VALID` | Signed local package matches its recorded SHA-256 and embedded versions. The exact 290-file source archive used by the recorded MAS build was recovered. Reconstructed source commit `921ffca382dc1a25a77f6dff903713462a8ca187`, based on `a05fdfd0ff50edcd043a0613d523dacf2cebeb6b` with one archived blank line. |
| [iPhone and Apple Watch](https://apps.apple.com/us/app/chinotto/id6761345307) | 3.2.1 / 77, `READY_FOR_SALE`, build `VALID` | Local IPA SHA-256 matches accepted upload receipt, `41ff528505d0dee5d19916001be4b13d817ffd2c8cf97c3d4c57bc36c211dc81`. The build-75 snapshot and build-77 delta recovered the 648-file source tree. Public recovered client source commit `826cf1d1115c30f29f0d8dd47e8a9b14b9d900db`, with the documented pre-archive OTA note restored. The separately operated server source is maintained privately. |
| [GitHub Mac DMG](https://github.com/probnaya-work/chinotto/releases/tag/v3.1.2) | 3.1.2 | Annotated tag dereferences to `3817c565a50eddd38d2d1dd251ff40dc74410adb`; [successful release workflow](https://github.com/probnaya-work/chinotto/actions/runs/49175279762) has the same SHA. |
| [Windows beta](https://github.com/probnaya-work/chinotto/releases/tag/windows-beta-3.1.2.1) | 3.1.2 Beta 1 | Tag and release target `28ae91973c4f5c4451a8509cc39f9b82ae774109`. |
| iPhone (previous releases) | 3.2.0 / 75; 3.1.5 / 64 | App Store Connect confirms both selected builds. Recovered build-75 client source commit `f6331833f700fa430fa0e93df20b20946b59d21d`. The earlier 3.1.5 release branch is `0eff0e85b41a2859368dc60bf9271aa093330949` with version/build 3.1.5/64. Exact 3.1.5 signed-build source remains unverified. |
| Android | Closed testing | The 20 December candidate checks identify 1.0.0 (17), with 16 then on the closed track. Current Play build and its source SHA remain unverified. |

Read-only GitHub comparison confirmed desktop main `0ab075372d73fc122986e7f6539f73c9dc7bc0cd` (3.1.2), beta `56add6a733a3c41084ad49eac17be838a202109d` (3.2.0 candidate), mobile main `0ade96246fbcf6a59d43e93b9f0336026f5f2562` (3.1.5) and website main `4ba7f5ca7d8b2595251b736ed0322e034c5fe472`. These were the public repository references before reconciliation. The local recovered commits above preserve the archived build inputs.

The 20 December desktop RC record ties the earlier direct Mac and Windows Beta 2 candidates to [workflow 50648327505](https://github.com/probnaya-work/chinotto/actions/runs/50648327505) at `881ca3e563dfe8e0a0ccd36ac22e6f856d323182`. A later [workflow](https://github.com/probnaya-work/chinotto/actions/runs/50665347038) passed at `56add6a733a3c41084ad49eac17be838a202109d`; the final local direct and Windows packages have different checksums from the earlier RC. They have not superseded the public downloads. The final store package is a separate artifact.

## Required before release alignment

- [x] Verify selected store marketing versions, build numbers and processing state with read-only App Store Connect metadata.
- [x] Recover both store build input trees using the retained source archives and historical build commands.
- [ ] Reproduce the signed binaries with the original build environment and signing context if byte-for-byte binary reproduction is required.
- [x] Reconcile client source and regression coverage into the dedicated release branches.
- [x] Prepare the client-only source trees for publication with no distribution or deployment changes.
- [x] Read-only Firestore index metadata confirms the `entries.record` single-field indexing exemption and no composite indexes.
- [ ] Verify production Firestore rules and deployed account linking and AI allowance service read-only. Use an emulator or isolated test project for writes.
- [x] Qualify recovered client source through the mobile paywall paths (`monetization/syncAccessPolicy.ts`, `paywallConfig.ts`, `sync/firestoreSyncAccessMirror.ts`) in the actual 3.2 source. Sync must not depend on RevenueCat or subscription hydration; authentication, account deletion and device removal guards still apply.

## Signed-build compatibility matrix

| Pair | Acceptance |
| --- | --- |
| Mac Store 3.2.0 + iPhone 3.2.1 | full free sync, history, sharing and AI allowance |
| iPhone 3.1.5 → 3.2.1 + Mac Store 3.2.0 | upgrade retains Record; no paywall |
| Mac DMG 3.1.2 + iPhone 3.2.1 | legacy text exchange without dropping newer fields |
| Windows 3.1.2 Beta 1 + iPhone 3.2.1 | linked Google identity and basic exchange; no promise of 3.2 features |

Use test accounts and synthetic thoughts, never real users' Records.

- [ ] Fresh free account; sign in using Apple and verify bidirectional creation without Pro.
- [ ] Link Google to an existing Apple account; same Firebase UID, no duplicate Record. Collision does not silently swap accounts.
- [ ] Pro purchase/restore, expiry and cancellation; sync and sharing continue. AI limits are 5 free or 300 Pro per month per account, not per device.
- [ ] Create, Continue, Correct, hyperlinks, multiline text, original dates and wording history round-trip.
- [ ] Offline parallel edits, reconnect and restart; neither wording lost, no duplicated entry. Pending work remains visible.
- [ ] Remove while another device is offline and has pending writes; tombstone wins, no resurrection. Confirm legacy-client deletion behavior separately.
- [ ] Revoke a device and then retry/re-sign-in; no sync until explicitly reconnected. Stop sync does not delete the cloud account.
- [ ] Export/restore both directions; no duplicate IDs, local audio retained, no audio cloud transfer.
- [ ] Send a thought, retry delivery, verify independent copy and delivery acknowledgment; account deletion tested only with a disposable account.
- [ ] Ask with AI: explicit send, only selected context, save a reply as continuation; quota enforced across devices.
- [ ] Confirm the App Store description, support page and installed experience agree. Historical builds may retain old sync paywalls.

Existing automated coverage: `src/lib/recordSyncProtocol.test.ts`, `src/lib/recordMetadataTransport.test.ts`, `src/lib/recordSyncPilot.emulator.test.ts`, `src/features/record/Sync.test.tsx` and the contact-sharing emulator test on the 3.2 candidate. Run the tests on the reconciled source; see [Record sync](record-sync.md). Signed-provider prompts and actual purchase/expiry flows require devices and sandbox accounts.

## Automated verification on 31 December 2026

Source recovery verification: recovered Mac source matches all 290 archived files. The archive had SHA-256 `633a736ee80f2c67ca589b4b313766a2d3b45bed5c0d2b929cfea983375c96ed`. The iPhone build-75 manifest verified all 630 files; applying the retained build-77 delta produced 648 files, matching the recorded local source. The build log identifies one post-archive documentation edit in `docs/ota-updates.md`; the recovered source commit restores the pre-archive sentence. The reconstructed commits were created on 31 December.

| Source or test scope | Result |
| --- | --- |
| Desktop public main `0ab0753` | Typecheck, 14 Node URL tests, 229 Vitest tests (1 emulator case skipped) and 238 Rust tests passed. |
| Recovered desktop plus Windows upgrade regression | Typecheck, 14 Node URL tests, 249 Vitest tests (2 emulator cases skipped) and 241 Rust tests passed. |
| Desktop beta, isolated Firebase emulators | Both sync/account-linking/revocation and contact-sharing tests passed against synthetic accounts. |
| Local receipt-rule candidate | All 17 isolated demo Firestore receipt authorization checks passed. |
| Mobile public main `0ade962` | Typecheck and 1,072 Jest tests passed (1 skipped). This source still contains the legacy paid sync policy. |
| Recovered iPhone build 77 plus regression coverage | Frozen installation with pinned pnpm 10.30.3 after the patch-format correction, typecheck, 173 Jest suites / 1,151 tests passed (1 skipped). Three additional entitlement-transition cases and the schema-upgrade fixture are committed. |
| Source-level 3.1.5 to 3.2.1 upgrade | Real SQLite fixture created by the public 3.1.5 source (schema 12) and checked by the recovered build-77 source (schema 13). The committed fixture preserves history, continuation, dates, links, multiline text, local audio reference, pending sync, removal and integrity. |
| iOS 27.2 simulator | Eight native linked-text-input tests passed. Both monthly and yearly standalone StoreKit cases passed purchase, restore, renewal cancellation and forced expiration. |
| Local AI allowance implementation | Eight synthetic allowance and budget tests passed, including atomic shared monthly limits and separation of sandbox and production. |
| Website public main plus copy and guard | Both typechecks, 4 sharing API tests and the local static build passed. Headless Chrome checked both changed pages at 375px and 1440px with no horizontal overflow. |

These runs on macOS establish source-level compatibility within the covered cases. The build-77 worktree has free sync and its setup goes directly to account sign-in. RevenueCat changes update the legacy mirror, which reports free access independently of entitlement. Authentication, deletion and device guards remain in the data path. The recovered archive inputs are established. Tests against the installed store binaries and byte-for-byte binary reproduction remain open. Live StoreKit and provider sessions, cross-device AI allowance, signed-client upgrades and legacy binary interoperability still require the matrix above.

## Reconciliation order

1. Preserve the recovered store input commits and review the local reconciliation branches, including the build-77 OTA runtime and the pnpm lockfile correction.
2. Rerun the signed-device matrix using isolated accounts. Review the committed transition, schema-upgrade and native subscription regression coverage.
3. Update public source by fast-forward with no desktop pull request, release tags or uploads. The website has a dedicated Vercel guard for the source-only update. Re-enabling production deployment is a separate release decision.
4. Approve direct Mac and Windows candidates separately. Verify upgrade, signing/notarization, package checksums and release provenance before creating any new release tags or publishing. Android closed testing is a separate channel.

This verification authorizes no release, deployment or store submission.
