# Frameleaf NAS distribution

See [release preparation and platform submission instructions](SUBMISSION.md)
for the independent Frameleaf 1.0.0 release, the NAS packages workflow, and the
Unraid, TrueNAS and private Synology distribution paths.

The Manager installation path uses `node packaging/nas/build-manager.cjs
MANAGER_MANIFEST OUTPUT`. It authenticates the independently published Manager
component, exact successful two-architecture build, immutable image digest and
signed release predicate before writing the Unraid Manager template or TrueNAS
Custom App Compose file. Install via TrueNAS's supported **Install via YAML**
flow. Replace `POOL_NAME` in `MANAGER_DATA` with one of your pools; it is the
only value to edit. All of `/mnt` is mapped into Manager, and the folders for
photos, the database and backups are chosen and created in Manager. A pool
that doesn't exist stops Manager with a message in the app's logs, rather than
writing to the boot disk. A TrueNAS install with its own
`MANAGER_STORAGE_ROOTS` keeps those saved folders. Set `MANAGER_ORIGIN` only to
open Manager by a custom domain name. Manager has Docker socket access to
coordinate its library.
On Unraid, Manager automatically discovers Docker's actual data root and accesses
its existing `unraid-autostart` file through an isolated helper using the running
Manager image. No autostart mapping or path entry is needed. Existing manual
mappings remain supported. Manager preserves unrelated entries and refuses an
import if the host list cannot be accessed safely.

The older direct-stack catalog builder below is retained for existing release
compatibility. New NAS installations use the Manager artifacts. No Manager
digest is invented when publication is unavailable.

For private identity/backup mounts, effective NAS ACL verification and existing-install migration, follow the [private backup storage guide](../../docs/docs/administration/private-backup-storage.md). TrueNAS ML customization uses its own Machine Learning Environment Variables list; server custom variables are not inherited by ML. Template inspection alone does not qualify physical NAS permissions.

Both builders emit a complete `unraid/` catalog directory: root `LICENSE`,
`ca_profile.xml`, setup `README.md` and rendered `templates/*.xml`. Publish its
contents to the public `Frameleaf/unraid-apps` repository's `main` branch; keep
packaging source here. Manager output contains only the Manager template;
direct-stack output supplies the manual Server and ML templates. The catalog's
**Publish catalog** workflow merges both from the newest signed releases. Never publish the
`.xml.in` source files or substitute floating image tags.

Before publication, run `node --test packaging/nas/manager.test.cjs
packaging/nas/build.test.cjs` with the workspace's YAML dependency available.
Build against the actual signed release manifests, compare the generated diff,
retain those manifests with the catalog, and verify each published raw
`TemplateURL`, icon and support link. After meaningful XML changes, run Community
Apps **Validate**, then **Scan**. Record those results and moderator acceptance
separately; publication does not imply acceptance. The generated
[Unraid setup guide](unraid/README.md) covers HTTPS/WebUI matching, custom storage,
claiming the administrator, manual dependencies and recovery scope.

`node packaging/nas/build.cjs RELEASE frameleaf-vX.Y.Z OUTPUT` builds TrueNAS Community app source and Unraid XML templates from one Frameleaf release. Before writing output it verifies version 3 release and NAS manifests, SHA256SUMS, asset hashes, all application image signatures, exact release attestations using committed `cosign.pub`, and the successful source build run. Install Cosign and server workspace dependencies; use `GITHUB_TOKEN` for authenticated reads when needed. Keep both manifests with packages; templates reference `:latest` images (PostgreSQL stays pinned).

For current releases, these packages create a fresh canonical Frameleaf database on PostgreSQL 19.0 with pgvector 0.8.7 and HNSW (check the selected release manifest for the exact database image on older releases). Mount the database directory at `/var/lib/postgresql`; PostgreSQL writes its versioned data beneath it. An offline, read-only Immich 2.0 or later export is a separate one-time import source. Never reuse an older PostgreSQL volume as the canonical database.

Follow the [offline import procedure](../../docs/docs/administration/import-immich.md) for source-version and read-only-role preflight, independent media copies, interruption/resume and verification before activation. Retain the stopped source database and media as the import recovery point. For an existing canonical Frameleaf installation, preserve a matched database, media, configuration and encryption-key backup before upgrading; [restore that recovery point with its matching release](../../docs/docs/administration/backup-and-restore.md) if recovery is needed. Downgrading an image against an upgraded schema is not rollback. Rehearse imports and recovery only on disposable copies.

All DSM/Synology package source, SPK builds, native UI and package releases now
belong in the private `Frameleaf/frameleaf-synology` repository. The approved
interactive prototype lives there. This public repository must not produce DSM
packages. Historical direct-stack packaging was moved with its original license;
the original native DSM application is a separate commercial product. See
[AGENTS.md](../../AGENTS.md) for the standing ownership rule.

Copy the rendered `truenas/ix-dev/community/frameleaf` directory into the TrueNAS apps catalog and use its matching pinned `base_v2_3_18` library. The app maintains independent media and PostgreSQL datasets, an internal network and optional ML. The renderer checks the library's committed hash before import, rejects symlinks and disables bytecode writes. `requirements-render.lock` pins the hosted Linux CPython 3.11.17 renderer dependencies with hashes. Run the real library render in hosted CI in both ML modes.

Unraid templates use an external PostgreSQL container with the digest in `nas-manifest.json`; configure it on the same network as the server. Configure media storage, database credentials and optional ML according to the templates. Database backups and media originals must be retained before upgrades.

Hosted validation: `node --test --test-concurrency=1 .github/frameleaf-release.test.cjs .github/verify-release-bundle.test.cjs packaging/nas/build.test.cjs`. `TRUENAS_LIBRARY` enables actual catalog rendering. Tests retain negative signature, attestation, source-run, checksum, TrueNAS and Unraid rendering cases; Synology installer/lifecycle tests moved with their source to the private repository. Fixture trust responses exercise release authentication; physical NAS and store submission behavior require separate evidence.

## Qualification and listing status

The [FL-199 record](https://heroit.atlassian.net/browse/FL-199), reviewed on 2026-10-06, contains no verified platform submission or published-listing receipt. Source completion and fixture validation do not establish platform certification or publication.

| Platform | Reviewable source                                                   | Listing evidence recorded in FL-199                                     |
| -------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Synology | Source and releases owned by private `Frameleaf/frameleaf-synology` | Package Center submission and accepted listing unverified               |
| TrueNAS  | Community-train app source with pinned catalog-library renderer     | External catalog PR and accepted listing unverified                     |
| Unraid   | Manager, Server and optional ML Community Apps XML templates        | Community Apps Validate/Scan submission and accepted listing unverified |
| HexOS    | Manager Custom Install script and catalog copy                      | hexos-app-catalog pull request and accepted listing unverified          |

Before submission, retain exact release/image digests and platform versions with receipts for fresh install, restart, upgrade, failed-upgrade recovery, uninstall with data retained, and backup restore. Qualify the supported offline import and recovery on sanitized production-shaped copies, including interrupted import/resume and content/access verification. Record the submission URL or ID and final listing URL separately for each platform after those gates pass.

Manager component releases include `frameleaf-manager.xml`, `frameleaf-manager.compose.yaml` and the HexOS
Custom Install script `frameleaf-manager.hexos.json`; see [HexOS](SUBMISSION.md#hexos).
Their exact SHA256 digests, image, tag and source commit are part of the signed Manager predicate.
After downloading the manifest and all three installers into a directory, verify the authenticated bytes
with `node .github/verify-manager-installers.cjs manager-manifest.json <directory>` before installation.
`SHA256SUMS` alone does not authenticate an installer. The catalog builder also refuses templates
that differ from the authenticated binding, before creating its output directory.
Older signed Manager manifests remain usable for image-based packaging, but lack authenticated
installer-byte qualification; the downloaded-installer checker refuses those manifests.
