# Changelog

## 2.0.0

Compatible with Medusa 2.4.0 through 2.23.x; tested against both ends of that range.

### Fixed

- Uploads were corrupted on current Medusa versions. Medusa now passes file content as base64; 1.x decoded it as a binary string. Both encodings are now handled.
- Private files were public. The `access` level is now respected: private files use Cloudinary's `authenticated` delivery type, and `getPresignedDownloadUrl` returns a signed URL that expires.
- `delete` accepts an array of files, as current Medusa versions pass, as well as a single file.
- Video, audio and other non-image files can be deleted and read: each file's resource type is stored in its key.
- With `folderName` set, 1.1 returned keys with a leading slash and deletes built a public ID with a double slash. Keys now hold the full public ID; old keys are still read.
- `getAsBuffer` and `getDownloadStream` fail with a clear error instead of returning an error page as file content, and use signed URLs for private files.
- The `secure` option is respected when building URLs.
- Debug output goes through Medusa's logger instead of `console.log`.

### Added

- `getUploadStream`, used by Medusa's streamed exports.
- `getPresignedUploadUrl`, which the admin's product CSV import calls first; it routes the upload through Medusa's own upload endpoint, as the local provider does. Without it, product imports failed.
- `downloadUrlTtl` option for private download URLs.
- `deduplicate` option: content-hash public IDs, so repeated uploads of one file reuse one asset.
- Unit tests and a LICENSE file.

### Changed

- Peer dependency is `@medusajs/framework` `^2.4.0` instead of a dozen packages pinned to exactly 2.4.0.
- Removed the plugin template's no-op `/admin/plugin` and `/store/plugin` routes and the `uuid` dependency.

## 1.1.0

- Public IDs combine a UUID with the cleaned file name.

## 1.0.0

- First release: Cloudinary file provider for Medusa 2.4.
