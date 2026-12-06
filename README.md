# @jaykanjia/medusa-file-cloudinary

A [Cloudinary](https://cloudinary.com/) file provider for [Medusa](https://medusajs.com) v2. Product images, exports and anything else Medusa's File Module stores go to Cloudinary and are served from its CDN.

- Public files are served from Cloudinary's CDN; private files use Cloudinary's authenticated delivery type and are only reachable through expiring signed URLs.
- Images, video, audio and other files are each stored as the right Cloudinary resource type, so they can be read and deleted again.
- Supports streamed uploads (used by Medusa's exports), bulk deletes and the admin's product CSV import.
- Optional deduplication: identical files can share one asset.

## Compatibility

| Medusa | Package |
|---|---|
| 2.23.2 and later 2.x releases (tested against 2.23.2) | 2.x |
| 2.4.0 only | 1.x |

Node.js 20 or later.

## Installation

```bash
npm install @jaykanjia/medusa-file-cloudinary
# or
yarn add @jaykanjia/medusa-file-cloudinary
```

## Configuration

Register the provider with Medusa's File Module in `medusa-config.ts`. A project uses one file provider at a time.

```ts
import { defineConfig, Modules } from "@medusajs/framework/utils";

export default defineConfig({
  // ...
  modules: [
    {
      resolve: "@medusajs/medusa/file",
      options: {
        providers: [
          {
            resolve: "@jaykanjia/medusa-file-cloudinary/providers/file-cloudinary",
            id: "cloudinary",
            options: {
              apiKey: process.env.CLOUDINARY_API_KEY,
              apiSecret: process.env.CLOUDINARY_API_SECRET,
              cloudName: process.env.CLOUDINARY_CLOUD_NAME,
              folderName: "medusa",
            },
          },
        ],
      },
    },
  ],
});
```

```env
CLOUDINARY_API_KEY=...
CLOUDINARY_API_SECRET=...
CLOUDINARY_CLOUD_NAME=...
```

The API key needs permission to create and delete assets. A read-only key is accepted at startup but every upload fails with `missing permissions (actions=["create"])`.

### Options

| Option | Default | Description |
|---|---|---|
| `apiKey`, `apiSecret`, `cloudName` | required | Cloudinary credentials, from the Cloudinary console. |
| `folderName` | none | Folder that every upload goes into. |
| `secure` | `true` | Serve files over HTTPS. |
| `downloadUrlTtl` | `3600` | How long a download URL for a private file stays valid, in seconds. |
| `deduplicate` | `false` | Name files after a hash of their content, so uploading the same file twice reuses one asset. See the note below. |

## How files are stored

**Access.** Medusa passes each file's access level. `public` files use Cloudinary's `upload` delivery type and their URL works directly. Anything else, including a missing access level (which Medusa treats as private), uses the `authenticated` type: the stored URL does not work on its own, and `getPresignedDownloadUrl` returns a signed URL that expires after `downloadUrlTtl` seconds.

**File keys.** The key Medusa stores is `<resource type>/<delivery type>/<public id>`, plus the format for images and video, for example `image/upload/medusa/3f2…_shoe.jpg` or `raw/authenticated/medusa/9a1…_products.csv`. Keys written by 1.x are still read: they are treated as public images in `folderName`.

**Deduplication.** With `deduplicate: true`, a file's public ID comes from a hash of its content, so a retried or repeated upload of the same file lands on the existing asset instead of creating another. Identical files then share one asset: deleting it for one product deletes it for every product that uses it. Streamed uploads are never deduplicated, because their content is not known up front.

**Deletes.** A file that is already gone is not an error. Other failures are logged rather than thrown, as in Medusa's S3 provider, so a Cloudinary outage never blocks deleting a product.

## Limitations

- **No direct browser uploads.** Medusa's `getPresignedUploadUrl` expects a URL the browser can `PUT` a file to, and Cloudinary has none. Like Medusa's local provider, this one returns Medusa's own `/admin/uploads` route instead, so the admin (for example, product CSV import) posts the file to your Medusa server, which uploads it.
- **No transformations.** The provider stores and returns original files. Use Cloudinary URL transformations in your storefront for resizing and format conversion.

## Upgrading from 1.x

- Requires Medusa 2.23.2 or later. The only peer dependency is `@medusajs/framework` `^2.23.2`, instead of a dozen packages pinned to exactly 2.4.0. Upgrade Medusa first if you are on an older 2.x release.
- Files uploaded without `access: "public"` are now private. In 1.x every file was public, whatever Medusa asked for.
- New keys include the resource and delivery type. Existing 1.x keys keep working.
- The no-op `/admin/plugin` and `/store/plugin` routes from the plugin template are gone.

See [CHANGELOG.md](CHANGELOG.md) for the full list.

## Development

```bash
yarn install
yarn test        # unit tests (Vitest), Cloudinary calls mocked
yarn typecheck
yarn build       # medusa plugin:build
```

## License

MIT
