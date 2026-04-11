# cf-images-r2

A Cloudflare Worker that fetches or uploads images, generates preset size variants via Cloudflare Image Resizing, and stores everything in an R2 bucket. Supports both generic image transformation and blog-specific file management with slug-based folder organization.

> **Note:** Cloudflare Image Resizing requires a **Business or Enterprise** plan.  
> See [Cloudflare Image Transform docs](https://developers.cloudflare.com/images/transform-images/).

---

## Table of Contents

- [R2 Key Layout](#r2-key-layout)
- [Image Variants](#image-variants)
- [Endpoints](#endpoints)
  - [POST /transform](#post-transform)
  - [POST /upload](#post-upload)
  - [GET /image/:key](#get-imagekey)
  - [DELETE /image/:key](#delete-imagekey)
  - [GET /list](#get-list)
  - [POST /blog/fromurl/image](#post-blogfromurlimage)
  - [POST /blog/fromurl](#post-blogfromurl)
  - [POST /blog/upload/image](#post-bloguploadimage)
  - [POST /blog/upload](#post-blogupload)
  - [GET /raw/:key (internal)](#get-rawkey-internal)
- [Environment Variables](#environment-variables)
- [Error Responses](#error-responses)

---

## R2 Key Layout

For every image processed, four R2 objects are created using a UUID as the base key:

| Key            | Description                                      |
|----------------|--------------------------------------------------|
| `UUID_original`| Original image (original format / content-type) |
| `UUID_thb`     | Thumbnail variant (WebP, cover-cropped)          |
| `UUID`         | Cover / default variant (WebP, cover-cropped)    |
| `UUID_meta`    | JSON metadata for the image set                  |

For blog endpoints, all keys are prefixed with the slug: `{slug}/UUID_original`, etc.

---

## Image Variants

Variants are defined in `wrangler.toml` and applied automatically to every image upload:

| Variant   | Dimensions  | Format | Fit   | Gravity |
|-----------|-------------|--------|-------|---------|
| Thumbnail | 1280 × 720  | WebP   | cover | center  |
| Cover     | 1920 × 1080 | WebP   | cover | center  |

---

## Endpoints

### POST /transform

Fetch an image from a public URL, generate all variants, and store them in R2.

**Request**

```http
POST /transform
Content-Type: application/json
```

| Field         | Type   | Required | Description                            |
|---------------|--------|----------|----------------------------------------|
| `imageUrl`    | string | Yes      | Public URL of the source image         |
| `description` | string | Yes      | Stored in metadata                     |
| `key`         | string | No       | Base UUID; auto-generated if omitted   |
| `options`     | object | No       | Arbitrary data stored in metadata only |

Query params:

| Param | Value | Description                        |
|-------|-------|------------------------------------|
| `env` | `dev` | Stores objects under a `dev/` prefix |

**Example Request**

```bash
curl -X POST https://your-worker.workers.dev/transform \
  -H "Content-Type: application/json" \
  -d '{
    "imageUrl": "https://example.com/photo.jpg",
    "description": "A beautiful landscape photo",
    "options": { "category": "nature" }
  }'
```

**Example Response** `201 Created`

```json
{
  "uuid": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
  "keys": {
    "original": "a1b2c3d4-e5f6-7890-abcd-ef1234567890_original",
    "thumbnail": "a1b2c3d4-e5f6-7890-abcd-ef1234567890_thb",
    "cover": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
    "meta": "a1b2c3d4-e5f6-7890-abcd-ef1234567890_meta"
  },
  "metadata": {
    "uuid": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
    "description": "A beautiful landscape photo",
    "originalContentType": "image/jpeg",
    "sourceUrl": "https://example.com/photo.jpg",
    "createdAt": "2026-04-11T10:00:00.000Z",
    "variants": {
      "original": "a1b2c3d4-e5f6-7890-abcd-ef1234567890_original",
      "thumbnail": "a1b2c3d4-e5f6-7890-abcd-ef1234567890_thb",
      "cover": "a1b2c3d4-e5f6-7890-abcd-ef1234567890"
    },
    "customOptions": { "category": "nature" }
  }
}
```

**Error Responses**

| Status | Cause                                |
|--------|--------------------------------------|
| `400`  | Invalid JSON or missing required fields |
| `502`  | Source URL unreachable               |
| `500`  | Transform or storage error           |

---

### POST /upload

Upload an image file directly (multipart form), generate all variants, and store them in R2.

**Request**

```http
POST /upload
Content-Type: multipart/form-data
```

| Field         | Type   | Required | Description                                     |
|---------------|--------|----------|-------------------------------------------------|
| `image`       | File   | Yes      | Image file to upload                            |
| `description` | string | Yes      | Stored in metadata                              |
| `key`         | string | No       | Base UUID; auto-generated if omitted            |
| `options`     | string | No       | JSON string stored in metadata only             |

Query params: same as `/transform`.

**Example Request**

```bash
curl -X POST https://your-worker.workers.dev/upload \
  -F "image=@/path/to/photo.jpg" \
  -F "description=Profile picture" \
  -F 'options={"tag":"profile"}'
```

**Example Response** `201 Created`

```json
{
  "uuid": "b2c3d4e5-f6a7-8901-bcde-f12345678901",
  "keys": {
    "original": "b2c3d4e5-f6a7-8901-bcde-f12345678901_original",
    "thumbnail": "b2c3d4e5-f6a7-8901-bcde-f12345678901_thb",
    "cover": "b2c3d4e5-f6a7-8901-bcde-f12345678901",
    "meta": "b2c3d4e5-f6a7-8901-bcde-f12345678901_meta"
  },
  "metadata": {
    "uuid": "b2c3d4e5-f6a7-8901-bcde-f12345678901",
    "description": "Profile picture",
    "originalContentType": "image/jpeg",
    "createdAt": "2026-04-11T10:05:00.000Z",
    "variants": {
      "original": "b2c3d4e5-f6a7-8901-bcde-f12345678901_original",
      "thumbnail": "b2c3d4e5-f6a7-8901-bcde-f12345678901_thb",
      "cover": "b2c3d4e5-f6a7-8901-bcde-f12345678901"
    },
    "customOptions": { "tag": "profile" }
  }
}
```

**Error Responses**

| Status | Cause                                    |
|--------|------------------------------------------|
| `400`  | Invalid form data or missing required fields |
| `500`  | Transform or storage error               |

---

### GET /image/:key

Serve an image from R2. Supports on-the-fly transformations via query parameters.

**Request**

```http
GET /image/:key
```

| Param   | Description                              |
|---------|------------------------------------------|
| `:key`  | R2 object key (e.g. `uuid_thb`)          |

**Transform query parameters** (all optional):

| Param        | Example         | Description                            |
|--------------|-----------------|----------------------------------------|
| `width`      | `800`           | Output width in pixels                 |
| `height`     | `600`           | Output height in pixels                |
| `fit`        | `cover`         | Resizing behavior (`cover`, `contain`, `scale-down`, `crop`, `pad`) |
| `format`     | `webp`          | Output format (`webp`, `avif`, `jpeg`, `png`) |
| `quality`    | `85`            | Compression quality (1–100)            |
| `gravity`    | `center`        | Crop anchor (`center`, `top`, `bottom`, `left`, `right`, `auto`) |
| `sharpen`    | `1`             | Sharpen strength                       |
| `blur`       | `5`             | Blur radius                            |
| `brightness` | `1.2`           | Brightness multiplier                  |
| `contrast`   | `1.1`           | Contrast multiplier                    |
| `gamma`      | `1.0`           | Gamma correction                       |
| `rotate`     | `90`            | Rotation degrees                       |
| `dpr`        | `2`             | Device pixel ratio                     |
| `background` | `#ffffff`       | Background color for `pad` fit         |
| `metadata`   | `none`          | Metadata handling (`keep`, `copyright`, `none`) |
| `env`        | `dev`           | Use `dev/` prefix                      |

**Conditional request**: send `If-None-Match` with a previously returned ETag to get a `304 Not Modified` if unchanged.

**Example Requests**

Serve original as stored:
```bash
curl https://your-worker.workers.dev/image/a1b2c3d4-e5f6-7890-abcd-ef1234567890_original
```

Serve resized on-the-fly:
```bash
curl "https://your-worker.workers.dev/image/a1b2c3d4-e5f6-7890-abcd-ef1234567890_original?width=400&format=webp&quality=80"
```

**Response Headers**

| Scenario             | `Cache-Control`                          | ETag |
|----------------------|------------------------------------------|------|
| No transform params  | `public, max-age=31536000, immutable`    | Yes  |
| With transform params| `public, max-age=3600`                   | No   |
| ETag match           | `304 Not Modified`                       | —    |

**Error Responses**

| Status | Cause                        |
|--------|------------------------------|
| `400`  | Missing key                  |
| `404`  | Object not found in R2       |
| `500`  | Transform failed             |

---

### DELETE /image/:key

Delete an image and all its variants. The worker reads the `_meta` object to discover all associated keys, then deletes them all.

**Request**

```http
DELETE /image/:key
```

| Param  | Description                                       |
|--------|---------------------------------------------------|
| `:key` | R2 object key or base UUID (with or without suffix) |

Query params:

| Param | Value | Description              |
|-------|-------|--------------------------|
| `env` | `dev` | Use `dev/` prefix        |

**Example Request**

```bash
curl -X DELETE https://your-worker.workers.dev/image/a1b2c3d4-e5f6-7890-abcd-ef1234567890
```

**Example Response** `200 OK`

```json
{
  "deleted": [
    "a1b2c3d4-e5f6-7890-abcd-ef1234567890_original",
    "a1b2c3d4-e5f6-7890-abcd-ef1234567890_thb",
    "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
    "a1b2c3d4-e5f6-7890-abcd-ef1234567890_meta"
  ]
}
```

**Error Responses**

| Status | Cause       |
|--------|-------------|
| `400`  | Missing key |

---

### GET /list

Paginated listing of all R2 objects.

**Request**

```http
GET /list
```

**Query parameters** (all optional):

| Param    | Default | Description                              |
|----------|---------|------------------------------------------|
| `prefix` | —       | Filter objects whose key starts with this string |
| `limit`  | `50`    | Max results per page (1–1000)            |
| `cursor` | —       | Pagination cursor from a previous response |
| `env`    | —       | `dev` to scope to the `dev/` prefix       |

**Example Request**

```bash
# First page
curl "https://your-worker.workers.dev/list?limit=10"

# Next page
curl "https://your-worker.workers.dev/list?limit=10&cursor=TOKEN_FROM_PREVIOUS_RESPONSE"

# Filter by prefix
curl "https://your-worker.workers.dev/list?prefix=my-blog-post"
```

**Example Response** `200 OK`

```json
{
  "objects": [
    {
      "key": "a1b2c3d4-e5f6-7890-abcd-ef1234567890_original",
      "size": 204800,
      "uploaded": "2026-04-11T10:00:00.000Z",
      "etag": "abc123def456",
      "contentType": "image/jpeg"
    },
    {
      "key": "a1b2c3d4-e5f6-7890-abcd-ef1234567890_thb",
      "size": 45312,
      "uploaded": "2026-04-11T10:00:01.000Z",
      "etag": "def456abc123",
      "contentType": "image/webp"
    }
  ],
  "truncated": true,
  "cursor": "eyJrZXkiOiJhMWIyYzNkNC0...NEXT_PAGE_TOKEN",
  "count": 2
}
```

When `truncated` is `false`, there are no more pages and `cursor` will be absent.

---

### POST /blog/fromurl/image

Fetch an image from a public URL, generate all variants, and store them under `{slug}/` in R2. Returns public URLs for each variant.

**Request**

```http
POST /blog/fromurl/image
Content-Type: application/json
```

| Field         | Type   | Required | Description                                    |
|---------------|--------|----------|------------------------------------------------|
| `imageUrl`    | string | Yes      | Public URL of the source image                 |
| `description` | string | Yes      | Stored in metadata                             |
| `slug`        | string | Yes      | Blog post slug; used as the folder prefix      |
| `key`         | string | No       | Base UUID; auto-generated if omitted           |
| `options`     | object | No       | Arbitrary data stored in metadata only         |

**Example Request**

```bash
curl -X POST https://your-worker.workers.dev/blog/fromurl/image \
  -H "Content-Type: application/json" \
  -d '{
    "imageUrl": "https://example.com/hero.jpg",
    "description": "Hero image for my post",
    "slug": "my-first-blog-post"
  }'
```

**Example Response** `201 Created`

```json
{
  "uuid": "c3d4e5f6-a7b8-9012-cdef-123456789012",
  "keys": {
    "original": "my-first-blog-post/c3d4e5f6-a7b8-9012-cdef-123456789012_original",
    "thumbnail": "my-first-blog-post/c3d4e5f6-a7b8-9012-cdef-123456789012_thb",
    "cover": "my-first-blog-post/c3d4e5f6-a7b8-9012-cdef-123456789012",
    "meta": "my-first-blog-post/c3d4e5f6-a7b8-9012-cdef-123456789012_meta"
  },
  "urls": {
    "original": "https://blog-assets.patiyala.com/my-first-blog-post/c3d4e5f6-a7b8-9012-cdef-123456789012_original",
    "thumbnail": "https://blog-assets.patiyala.com/my-first-blog-post/c3d4e5f6-a7b8-9012-cdef-123456789012_thb",
    "cover": "https://blog-assets.patiyala.com/my-first-blog-post/c3d4e5f6-a7b8-9012-cdef-123456789012",
    "meta": "https://blog-assets.patiyala.com/my-first-blog-post/c3d4e5f6-a7b8-9012-cdef-123456789012_meta"
  },
  "metadata": {
    "uuid": "c3d4e5f6-a7b8-9012-cdef-123456789012",
    "description": "Hero image for my post",
    "originalContentType": "image/jpeg",
    "sourceUrl": "https://example.com/hero.jpg",
    "createdAt": "2026-04-11T10:10:00.000Z",
    "variants": {
      "original": "my-first-blog-post/c3d4e5f6-a7b8-9012-cdef-123456789012_original",
      "thumbnail": "my-first-blog-post/c3d4e5f6-a7b8-9012-cdef-123456789012_thb",
      "cover": "my-first-blog-post/c3d4e5f6-a7b8-9012-cdef-123456789012"
    },
    "customOptions": null
  }
}
```

**Error Responses**

| Status | Cause                                      |
|--------|--------------------------------------------|
| `400`  | Invalid JSON or missing `imageUrl`, `description`, or `slug` |
| `502`  | Source URL unreachable                     |
| `500`  | Transform or storage error                 |

---

### POST /blog/fromurl

Fetch **any file** (not just images) from a public URL and store it as-is under `{slug}/` in R2. No image transformations are applied.

**Request**

```http
POST /blog/fromurl
Content-Type: application/json
```

| Field         | Type   | Required | Description                                  |
|---------------|--------|----------|----------------------------------------------|
| `fileUrl`     | string | Yes      | Public URL of the source file                |
| `description` | string | Yes      | Stored in metadata                           |
| `slug`        | string | Yes      | Blog post slug; used as the folder prefix    |
| `key`         | string | No       | Filename override; auto-generated if omitted |

**Example Request**

```bash
curl -X POST https://your-worker.workers.dev/blog/fromurl \
  -H "Content-Type: application/json" \
  -d '{
    "fileUrl": "https://example.com/podcast-episode-1.mp3",
    "description": "Podcast episode audio",
    "slug": "my-first-blog-post",
    "key": "episode-1.mp3"
  }'
```

**Example Response** `201 Created`

```json
{
  "key": "my-first-blog-post/episode-1.mp3",
  "url": "https://blog-assets.patiyala.com/my-first-blog-post/episode-1.mp3",
  "size": 14745600,
  "contentType": "audio/mpeg",
  "meta": {
    "key": "my-first-blog-post/episode-1.mp3",
    "description": "Podcast episode audio",
    "contentType": "audio/mpeg",
    "sourceUrl": "https://example.com/podcast-episode-1.mp3",
    "size": 14745600,
    "createdAt": "2026-04-11T10:15:00.000Z"
  }
}
```

**Error Responses**

| Status | Cause                                         |
|--------|-----------------------------------------------|
| `400`  | Invalid JSON or missing `fileUrl`, `description`, or `slug` |
| `502`  | Source URL unreachable                        |
| `500`  | Storage error                                 |

---

### POST /blog/upload/image

Upload an image file and generate all variants; store everything under `{slug}/` in R2.

**Request**

```http
POST /blog/upload/image
Content-Type: multipart/form-data
```

| Field         | Type   | Required | Description                                  |
|---------------|--------|----------|----------------------------------------------|
| `image`       | File   | Yes      | Image file to upload                         |
| `description` | string | Yes      | Stored in metadata                           |
| `slug`        | string | Yes      | Blog post slug; used as the folder prefix    |
| `key`         | string | No       | Base UUID; auto-generated if omitted         |
| `options`     | string | No       | JSON string stored in metadata only          |

**Example Request**

```bash
curl -X POST https://your-worker.workers.dev/blog/upload/image \
  -F "image=@/path/to/hero.jpg" \
  -F "description=Hero banner" \
  -F "slug=my-first-blog-post"
```

**Example Response** `201 Created`

```json
{
  "uuid": "d4e5f6a7-b8c9-0123-defa-234567890123",
  "keys": {
    "original": "my-first-blog-post/d4e5f6a7-b8c9-0123-defa-234567890123_original",
    "thumbnail": "my-first-blog-post/d4e5f6a7-b8c9-0123-defa-234567890123_thb",
    "cover": "my-first-blog-post/d4e5f6a7-b8c9-0123-defa-234567890123",
    "meta": "my-first-blog-post/d4e5f6a7-b8c9-0123-defa-234567890123_meta"
  },
  "urls": {
    "original": "https://blog-assets.patiyala.com/my-first-blog-post/d4e5f6a7-b8c9-0123-defa-234567890123_original",
    "thumbnail": "https://blog-assets.patiyala.com/my-first-blog-post/d4e5f6a7-b8c9-0123-defa-234567890123_thb",
    "cover": "https://blog-assets.patiyala.com/my-first-blog-post/d4e5f6a7-b8c9-0123-defa-234567890123",
    "meta": "https://blog-assets.patiyala.com/my-first-blog-post/d4e5f6a7-b8c9-0123-defa-234567890123_meta"
  },
  "metadata": {
    "uuid": "d4e5f6a7-b8c9-0123-defa-234567890123",
    "description": "Hero banner",
    "originalContentType": "image/jpeg",
    "createdAt": "2026-04-11T10:20:00.000Z",
    "variants": {
      "original": "my-first-blog-post/d4e5f6a7-b8c9-0123-defa-234567890123_original",
      "thumbnail": "my-first-blog-post/d4e5f6a7-b8c9-0123-defa-234567890123_thb",
      "cover": "my-first-blog-post/d4e5f6a7-b8c9-0123-defa-234567890123"
    },
    "customOptions": null
  }
}
```

**Error Responses**

| Status | Cause                                        |
|--------|----------------------------------------------|
| `400`  | Invalid form data or missing `image`, `description`, or `slug` |
| `500`  | Transform or storage error                   |

---

### POST /blog/upload

Upload **any file** (audio, PDF, video, etc.) and store it as-is under `{slug}/` in R2. No image transformations are applied.

**Request**

```http
POST /blog/upload
Content-Type: multipart/form-data
```

| Field         | Type   | Required | Description                                           |
|---------------|--------|----------|-------------------------------------------------------|
| `file`        | File   | Yes      | File to upload                                        |
| `description` | string | Yes      | Stored in metadata                                    |
| `slug`        | string | Yes      | Blog post slug; used as the folder prefix             |
| `key`         | string | No       | Filename override; defaults to original filename or UUID |

**Example Request**

```bash
curl -X POST https://your-worker.workers.dev/blog/upload \
  -F "file=@/path/to/document.pdf" \
  -F "description=Full article PDF download" \
  -F "slug=my-first-blog-post"
```

**Example Response** `201 Created`

```json
{
  "key": "my-first-blog-post/document.pdf",
  "url": "https://blog-assets.patiyala.com/my-first-blog-post/document.pdf",
  "size": 512000,
  "contentType": "application/pdf",
  "meta": {
    "key": "my-first-blog-post/document.pdf",
    "description": "Full article PDF download",
    "contentType": "application/pdf",
    "size": 512000,
    "createdAt": "2026-04-11T10:25:00.000Z"
  }
}
```

**Error Responses**

| Status | Cause                                      |
|--------|--------------------------------------------|
| `400`  | Invalid form data or missing `file`, `description`, or `slug` |
| `500`  | Storage error                              |

---

### GET /raw/:key (internal)

Serve raw R2 content without any transformations. This endpoint is used **internally** by the Cloudflare Image Resizing service as a subrequest source. You generally should not call this directly.

**Request**

```http
GET /raw/:key
```

| Param  | Description             |
|--------|-------------------------|
| `:key` | R2 object key           |

**Response** `200 OK`
- Raw binary content with the appropriate `Content-Type` header.
- `Cache-Control: no-store`

**Error Responses**

| Status | Cause                  |
|--------|------------------------|
| `404`  | Object not found in R2 |

---

## Environment Variables

Configured in `wrangler.toml`:

| Variable       | Example                           | Description                                           |
|----------------|-----------------------------------|-------------------------------------------------------|
| `THUMBNAIL`    | `1280x720`                        | Width × height for the thumbnail variant              |
| `DEFAULT`      | `1920x1080`                       | Width × height for the cover/default variant          |
| `R2_PUBLIC_URL`| `https://blog-assets.patiyala.com`| Public base URL of the R2 bucket (used in `urls` responses) |
| `R2_BUCKET`    | binding: `santosh-blog`           | R2 bucket binding                                     |

---

## Error Responses

All error responses return JSON:

```json
{
  "error": "Human-readable error message"
}
```

Common HTTP status codes:

| Status | Meaning                                |
|--------|----------------------------------------|
| `400`  | Bad request — missing or invalid input |
| `404`  | Resource not found in R2               |
| `500`  | Internal server error                  |
| `502`  | Failed to fetch the provided source URL |
