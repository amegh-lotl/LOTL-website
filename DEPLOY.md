# Deploy

## Cloudflare R2

Upload `public/frames/LOTL_Website_Frames` to an R2 bucket, preserving `manifest.json` and the 14 clip folders:

```sh
rclone copy public/frames/LOTL_Website_Frames r2:YOUR_BUCKET/LOTL_Website_Frames --header-upload "Cache-Control: public, max-age=31536000, immutable"
```

Apply this bucket CORS policy, replacing the origin with the deployed site:

```json
[
  {
    "AllowedOrigins": ["https://YOUR_SITE.example"],
    "AllowedMethods": ["GET", "HEAD"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["Content-Length", "ETag"],
    "MaxAgeSeconds": 86400
  }
]
```

Set the production frame URL in `.env.production`:

```sh
VITE_FRAMES_BASE_URL=https://cdn.example/LOTL_Website_Frames
```

Build and publish the Vite output:

```sh
npm ci
npm run build
```

The build cleanup hook removes `dist/frames` and `dist/Images`; only the app assets belong in the static-site deployment.

## Bunny CDN

Upload the same directory to Bunny Storage, keeping the `LOTL_Website_Frames` prefix. Set the storage zone or pull-zone response header to:

```text
Cache-Control: public, max-age=31536000, immutable
Access-Control-Allow-Origin: https://YOUR_SITE.example
Access-Control-Allow-Methods: GET, HEAD
Access-Control-Allow-Headers: *
```

Use the Bunny pull-zone URL in `.env.production`:

```sh
VITE_FRAMES_BASE_URL=https://YOUR_PULL_ZONE.b-cdn.net/LOTL_Website_Frames
```

## Verification

- `npm run build` completes successfully.
- `node tools/check-source.mjs` passes.
- The deployed `manifest.json` returns 200 from the CDN URL.
- A desktop and mobile frame return 200 with CORS and immutable cache headers.
- The browser console has no errors or warnings.
- The production output contains no `dist/frames`, `dist/Images`, or `dist/tools`.
- Run the browser checks against the deployed URL, including `production`, `functional`, `mobile`, `performance`, and `memory`.
