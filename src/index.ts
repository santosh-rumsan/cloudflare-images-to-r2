/**
 * cf-images-r2 — Cloudflare Worker
 *
 * Fetches / uploads images, generates preset size variants via CF Image
 * Resizing, and stores everything in an R2 bucket.
 *
 * R2 key layout for a given UUID:
 *   UUID_original  original image (original format / content-type)
 *   UUID_thb       thumbnail variant  (WebP, cover-cropped to THUMBNAIL dims)
 *   UUID           cover variant — also the default image  (WebP, cover-cropped to COVER dims)
 *   UUID_meta      JSON metadata
 *
 * Routes
 *   POST   /transform              fetch from URL + generate all variants
 *   POST   /upload                 upload raw file  + generate all variants
 *   POST   /blog/fromurl/image   fetch image from URL + generate all variants; files under {slug}/
 *   POST   /blog/fromurl         fetch any file from URL (no transforms); files under {slug}/
 *   POST   /blog/upload/image      upload image file + generate all variants; files under {slug}/
 *   POST   /blog/upload            upload any file (no transforms); files under {slug}/
 *   GET    /image/:key             serve from R2; on-the-fly transform via ?params
 *   DELETE /image/:key             delete image + all its variants
 *   GET    /list                   paginated listing of R2 objects
 *
 * Internal (used for CF Image Resizing subrequests):
 *   GET    /raw/:key          serve raw R2 content, no transforms
 *
 * ⚠️  CF Image Resizing requires a Cloudflare Business or Enterprise plan.
 *     https://developers.cloudflare.com/images/transform-images/
 */

// ─── Types ────────────────────────────────────────────────────────────────────

export interface Env {
  R2_BUCKET: R2Bucket;
  /** e.g. "1280x720" */
  THUMBNAIL: string;
  /** e.g. "1920x1080" */
  DEFAULT: string;
  /** Public base URL for the R2 bucket, e.g. "https://pub-xxx.r2.dev" */
  R2_PUBLIC_URL: string;
}

interface Variant {
  width: number;
  height: number;
  /** Key suffix appended to the UUID  (e.g. "_thb") */
  suffix: string;
}

interface ImageOptions {
  width?: number;
  height?: number;
  fit?: string;
  format?: string;
  quality?: number;
  gravity?: string;
  sharpen?: number;
  blur?: number;
  brightness?: number;
  contrast?: number;
  gamma?: number;
  rotate?: number;
  dpr?: number;
  background?: string;
  metadata?: string;
}

interface StoredMetadata {
  uuid: string;
  description: string;
  originalContentType: string;
  /** Only present for /transform (URL source) */
  sourceUrl?: string;
  createdAt: string;
  /** Map of role → R2 key  (original, thumbnail, cover, meta) */
  variants: Record<string, string>;
  customOptions?: ImageOptions | null;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Parse "WxH" variant string from wrangler vars. */
function parseVariant(raw: string, suffix: string): Variant {
  const [w, h] = raw.split("x").map(Number);
  return { width: w, height: h, suffix };
}

function getVariants(env: Env): Record<string, Variant> {
  return {
    cover: parseVariant(env.DEFAULT, ""),
    thumbnail: parseVariant(env.THUMBNAIL, "_thb"),
  };
}

function getFolderPrefix(params: URLSearchParams): string {
  if (params.get("env") === "dev") return "dev/";
  // Internal use: /raw/ passes _prefix so blog originals are found in R2.
  const prefix = params.get("_prefix");
  return prefix ? decodeURIComponent(prefix) : "";
}

/** Build a public URL for an R2 key using the configured bucket base URL. */
function publicUrl(env: Env, key: string): string {
  return `${env.R2_PUBLIC_URL.replace(/\/$/, "")}/${key}`;
}

function withFolderPrefix(folderPrefix: string, key: string): string {
  return `${folderPrefix}${key}`;
}

/** Build a CF image options object from URL search params. */
function imageOptsFromParams(params: URLSearchParams): ImageOptions {
  const result: Record<string, unknown> = {};

  const n = (k: string) => {
    const v = params.get(k);
    if (v !== null) result[k] = Number(v);
  };
  const s = (k: string) => {
    const v = params.get(k);
    if (v !== null) result[k] = v;
  };

  n("width"); n("height"); n("quality"); n("sharpen"); n("blur");
  n("brightness"); n("contrast"); n("gamma"); n("rotate"); n("dpr");
  s("fit"); s("format"); s("gravity"); s("background"); s("metadata");

  return result as ImageOptions;
}

/** Tiny helpers for JSON responses. */
const json = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const err = (message: string, status: number): Response =>
  json({ error: message }, status);

// ─── Core: generate & store all variants ─────────────────────────────────────

/** Probe the source image dimensions via CF Image Resizing's metadata endpoint. */
async function fetchImageDimensions(
  sourceUrl: string,
): Promise<{ width: number; height: number } | null> {
  try {
    const res = await fetch(sourceUrl, {
      cf: { image: { format: "json" } },
    } as RequestInit);
    if (!res.ok) return null;
    const meta = await res.json() as { width?: number; height?: number };
    if (typeof meta.width === "number" && typeof meta.height === "number") {
      return { width: meta.width, height: meta.height };
    }
  } catch {
    // fall through — dimensions unknown, use configured values as-is
  }
  return null;
}

/**
 * Fetches `sourceUrl` once per variant with CF Image Resizing (fit=cover,
 * gravity=center so the middle of the frame is preserved and edges are cropped
 * equally when the aspect ratio differs).
 *
 * Orientation is detected automatically: portrait images (height > width) have
 * their variant dimensions transposed so the crop matches the image's natural
 * axis rather than always treating it as landscape.
 *
 * For uploads the Worker uses its own /raw/:uuid endpoint as `sourceUrl` so
 * that CF Image Resizing can operate on the already-stored original.
 */
async function storeAllVariants(
  env: Env,
  sourceUrl: string,
  uuid: string,
  folderPrefix: string,
  originalContentType: string,
  description: string,
  customOptions?: ImageOptions,
): Promise<StoredMetadata> {
  const variants = getVariants(env);
  const storedKeys: Record<string, string> = {
    original: withFolderPrefix(folderPrefix, `${uuid}_original`),
  };

  // Detect orientation once before processing variants.
  const dims = await fetchImageDimensions(sourceUrl);
  const isPortrait = dims !== null && dims.height > dims.width;

  for (const [name, variant] of Object.entries(variants)) {
    const variantKey = withFolderPrefix(folderPrefix, `${uuid}${variant.suffix}`);

    // Swap width/height for portrait images so the crop axis is correct.
    const vWidth  = isPortrait ? variant.height : variant.width;
    const vHeight = isPortrait ? variant.width  : variant.height;

    const res = await fetch(sourceUrl, {
      cf: {
        image: {
          width: vWidth,
          height: vHeight,
          fit: "cover",    // preserve centre, crop equally from both sides
          gravity: "center",
          format: "webp",
          quality: 85,
        },
      },
    } as RequestInit);

    if (!res.ok) {
      throw new Error(
        `Variant "${name}" transform failed — HTTP ${res.status} (source: ${sourceUrl})`,
      );
    }

    const data = await res.arrayBuffer();
    const ct = res.headers.get("content-type") ?? "image/webp";

    await env.R2_BUCKET.put(variantKey, data, {
      httpMetadata: { contentType: ct },
    });

    storedKeys[name] = variantKey;
  }

  // Write metadata
  const metadata: StoredMetadata = {
    uuid,
    description,
    originalContentType,
    sourceUrl:
      sourceUrl.startsWith("https://") || sourceUrl.startsWith("http://")
        ? sourceUrl
        : undefined,
    createdAt: new Date().toISOString(),
    variants: storedKeys,
    customOptions: customOptions ?? null,
  };

  const metaKey = withFolderPrefix(folderPrefix, `${uuid}_meta`);
  await env.R2_BUCKET.put(metaKey, JSON.stringify(metadata, null, 2), {
    httpMetadata: { contentType: "application/json" },
  });
  storedKeys.meta = metaKey;

  return { ...metadata, variants: storedKeys };
}

// ─── Route handlers ───────────────────────────────────────────────────────────

/**
 * POST /transform
 *
 * Body (JSON):
 *   imageUrl     string   required — public URL of the source image
 *   description  string   required — stored in metadata
 *   key          string   optional — base UUID/key; auto-generated if omitted
 *   options      object   optional — stored in metadata (not applied to variants)
 */
async function handleTransform(request: Request, env: Env): Promise<Response> {
  const folderPrefix = getFolderPrefix(new URL(request.url).searchParams);
  let body: { imageUrl?: unknown; description?: unknown; key?: unknown; options?: unknown };
  try {
    body = await request.json();
  } catch {
    return err("Invalid JSON body", 400);
  }

  const { imageUrl, description, key, options } = body;
  if (typeof imageUrl !== "string" || !imageUrl) {
    return err("imageUrl is required and must be a non-empty string", 400);
  }
  if (typeof description !== "string" || !description) {
    return err("description is required and must be a non-empty string", 400);
  }

  const uuid =
    typeof key === "string" && key ? key : crypto.randomUUID();

  // 1. Fetch original (no transforms) ----------------------------------------
  let originalRes: Response;
  try {
    originalRes = await fetch(imageUrl);
  } catch (e) {
    return err(`Failed to reach source image: ${String(e)}`, 502);
  }

  if (!originalRes.ok) {
    return err(`Source image returned HTTP ${originalRes.status}`, 502);
  }

  const originalData = await originalRes.arrayBuffer();
  const originalCT =
    originalRes.headers.get("content-type") ?? "image/jpeg";

  // 2. Store original ---------------------------------------------------------
  await env.R2_BUCKET.put(withFolderPrefix(folderPrefix, `${uuid}_original`), originalData, {
    httpMetadata: { contentType: originalCT },
  });

  // 3. Generate & store variants ----------------------------------------------
  try {
    const metadata = await storeAllVariants(
      env,
      imageUrl,
      uuid,
      folderPrefix,
      originalCT,
      description,
      options as ImageOptions | undefined,
    );
    return json({ uuid, keys: metadata.variants, metadata }, 201);
  } catch (e) {
    // Roll back the original on failure
    await env.R2_BUCKET.delete(withFolderPrefix(folderPrefix, `${uuid}_original`));
    return err(`Transform error: ${String(e)}`, 500);
  }
}

/**
 * POST /upload
 *
 * Multipart form fields:
 *   image        File     required
 *   description  string   required — stored in metadata
 *   key          string   optional — base UUID/key; auto-generated if omitted
 *   options      string   optional — JSON string stored in metadata only
 */
async function handleUpload(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const folderPrefix = getFolderPrefix(url.searchParams);
  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return err("Expected multipart/form-data body", 400);
  }

  // CF workers-types types FormData values as string | null; cast to access
  // the File/Blob API methods we need.
  const imageEntry = formData.get("image") as File | string | null;
  if (!imageEntry || typeof imageEntry === "string") {
    return err('Field "image" is required and must be a file', 400);
  }
  const imageFile = imageEntry as File;

  const descriptionField = formData.get("description");
  if (typeof descriptionField !== "string" || !descriptionField) {
    return err('Field "description" is required and must be a non-empty string', 400);
  }

  const keyField = formData.get("key");
  const optionsField = formData.get("options");

  let options: ImageOptions | undefined;
  if (typeof optionsField === "string") {
    try {
      options = JSON.parse(optionsField) as ImageOptions;
    } catch {
      return err('Field "options" must be a valid JSON string', 400);
    }
  }

  const uuid =
    typeof keyField === "string" && keyField
      ? keyField
      : crypto.randomUUID();

  const originalCT = imageFile.type || "image/jpeg";
  const originalData = await imageFile.arrayBuffer();

  // 1. Store original ---------------------------------------------------------
  await env.R2_BUCKET.put(withFolderPrefix(folderPrefix, `${uuid}_original`), originalData, {
    httpMetadata: { contentType: originalCT },
  });

  // 2. Generate variants using the Worker's own /raw/:uuid_original endpoint.
  //    CF Image Resizing intercepts the fetch at the edge and applies the
  //    transform before the response reaches storeAllVariants.
  const rawUrl =
    `${url.origin}/raw/${uuid}_original${url.search ? url.search : ""}`;

  try {
    const metadata = await storeAllVariants(
      env,
      rawUrl,
      uuid,
      folderPrefix,
      originalCT,
      descriptionField,
      options,
    );
    return json({ uuid, keys: metadata.variants, metadata }, 201);
  } catch (e) {
    await env.R2_BUCKET.delete(withFolderPrefix(folderPrefix, `${uuid}_original`));
    return err(`Transform error: ${String(e)}`, 500);
  }
}

/**
 * GET /raw/:key  (internal)
 *
 * Serves raw R2 content without any transforms.  Used as the subrequest
 * target when the upload handler needs CF Image Resizing to transform an
 * already-stored original.
 */
async function handleRaw(
  env: Env,
  key: string,
  searchParams: URLSearchParams,
): Promise<Response> {
  const obj = await env.R2_BUCKET.get(withFolderPrefix(getFolderPrefix(searchParams), key));
  if (!obj) return new Response("Not Found", { status: 404 });

  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  // No caching — this endpoint is for internal subrequests only
  headers.set("cache-control", "no-store");
  return new Response(obj.body, { headers });
}

/**
 * GET /image/:key[?transform params]
 *
 * Without query params: serve directly from R2; supports If-None-Match / 304.
 * With query params:    apply CF Image Resizing on-the-fly via /raw/:key.
 *
 * Transform params: width, height, fit, format, quality, gravity, sharpen,
 *   blur, brightness, contrast, gamma, rotate, dpr, background, metadata
 */
async function handleGetImage(
  request: Request,
  env: Env,
  key: string,
  searchParams: URLSearchParams,
): Promise<Response> {
  if (!key) return err("Key is required", 400);

  const TRANSFORM_PARAMS = [
    "width", "height", "fit", "format", "quality", "gravity",
    "sharpen", "blur", "brightness", "contrast", "gamma",
    "rotate", "dpr", "background", "metadata",
  ];
  const hasTransforms = TRANSFORM_PARAMS.some(p => searchParams.has(p));

  // ── No transforms: serve directly, support 304 ───────────────────────────
  if (!hasTransforms) {
    const ifNoneMatch = request.headers.get("if-none-match");
    const scopedKey = withFolderPrefix(getFolderPrefix(searchParams), key);

    if (ifNoneMatch) {
      const result = await env.R2_BUCKET.get(scopedKey, {
        onlyIf: { etagDoesNotMatch: ifNoneMatch },
      });

      if (result === null) return err("Not Found", 404);

      const headers = new Headers();
      result.writeHttpMetadata(headers);
      headers.set("etag", result.httpEtag);
      headers.set("cache-control", "public, max-age=31536000, immutable");

      // R2ObjectBody has `body`; plain R2Object means condition not met → 304
      if ("body" in result) {
        return new Response(result.body, { headers });
      }
      return new Response(null, { status: 304, headers });
    }

    const obj = await env.R2_BUCKET.get(scopedKey);
    if (!obj) return err("Not Found", 404);

    const headers = new Headers();
    obj.writeHttpMetadata(headers);
    headers.set("etag", obj.httpEtag);
    headers.set("cache-control", "public, max-age=31536000, immutable");
    return new Response(obj.body, { headers });
  }

  // ── With transforms: CF Image Resizing via /raw/:key ─────────────────────
  const url = new URL(request.url);
  const rawUrl = `${url.origin}/raw/${key}${url.search ? url.search : ""}`;
  const imageOpts = imageOptsFromParams(searchParams);

  const transformed = await fetch(rawUrl, {
    cf: { image: imageOpts },
  } as RequestInit);

  if (!transformed.ok) {
    if (transformed.status === 404) return err("Not Found", 404);
    return err(`Transform failed (HTTP ${transformed.status})`, 500);
  }

  const headers = new Headers(transformed.headers);
  headers.set("cache-control", "public, max-age=3600");
  return new Response(transformed.body, { status: 200, headers });
}

/**
 * DELETE /image/:key
 *
 * Reads UUID_meta to find all variant keys and deletes them atomically.
 * Falls back to deleting only the specified key when metadata is absent.
 */
async function handleDeleteImage(
  env: Env,
  key: string,
  searchParams: URLSearchParams,
): Promise<Response> {
  if (!key) return err("Key is required", 400);

  const folderPrefix = getFolderPrefix(searchParams);
  const scopedKey = withFolderPrefix(folderPrefix, key);
  const scopedMetaKey = withFolderPrefix(folderPrefix, `${key}_meta`);
  const metaObj = await env.R2_BUCKET.get(scopedMetaKey);
  let keysToDelete: string[];

  if (metaObj) {
    try {
      const meta = await metaObj.json<StoredMetadata>();
      keysToDelete = [
        ...new Set([...Object.values(meta.variants), scopedMetaKey]),
      ];
    } catch {
      keysToDelete = [scopedKey, scopedMetaKey];
    }
  } else {
    keysToDelete = [scopedKey];
  }

  await Promise.all(keysToDelete.map(k => env.R2_BUCKET.delete(k)));

  return json({ deleted: keysToDelete });
}

/**
 * POST /blog/fromurl/image
 *
 * Body (JSON):
 *   imageUrl     string   required — public URL of the source image
 *   description  string   required — stored in metadata
 *   slug         string   required — blog slug; files land under {slug}/
 *   key          string   optional — base UUID/key; auto-generated if omitted
 *   options      object   optional — stored in metadata only
 */
async function handleBlogImageTransform(request: Request, env: Env): Promise<Response> {
  let body: { imageUrl?: unknown; description?: unknown; slug?: unknown; key?: unknown; options?: unknown };
  try {
    body = await request.json();
  } catch {
    return err("Invalid JSON body", 400);
  }

  const { imageUrl, description, slug, key, options } = body;
  if (typeof imageUrl !== "string" || !imageUrl) {
    return err("imageUrl is required and must be a non-empty string", 400);
  }
  if (typeof description !== "string" || !description) {
    return err("description is required and must be a non-empty string", 400);
  }
  if (typeof slug !== "string" || !slug) {
    return err('"slug" is required and must be a non-empty string', 400);
  }

  const uuid = typeof key === "string" && key ? key : crypto.randomUUID();
  const folderPrefix = `${slug}/`;

  let originalRes: Response;
  try {
    originalRes = await fetch(imageUrl);
  } catch (e) {
    return err(`Failed to reach source image: ${String(e)}`, 502);
  }
  if (!originalRes.ok) {
    return err(`Source image returned HTTP ${originalRes.status}`, 502);
  }

  const originalData = await originalRes.arrayBuffer();
  const originalCT = originalRes.headers.get("content-type") ?? "image/jpeg";

  await env.R2_BUCKET.put(`${folderPrefix}${uuid}_original`, originalData, {
    httpMetadata: { contentType: originalCT },
  });

  try {
    const metadata = await storeAllVariants(
      env,
      imageUrl,
      uuid,
      folderPrefix,
      originalCT,
      description,
      options as ImageOptions | undefined,
    );
    const urls = Object.fromEntries(
      Object.entries(metadata.variants).map(([role, k]) => [role, publicUrl(env, k)]),
    );
    return json({ uuid, keys: metadata.variants, urls, metadata }, 201);
  } catch (e) {
    await env.R2_BUCKET.delete(`${folderPrefix}${uuid}_original`);
    return err(`Transform error: ${String(e)}`, 500);
  }
}

/**
 * POST /blog/fromurl
 *
 * Fetches any file from a URL and stores it under {slug}/ without image transforms.
 *
 * Body (JSON):
 *   fileUrl      string   required — public URL of the source file
 *   description  string   required — stored in metadata
 *   slug         string   required — blog slug; file lands under {slug}/
 *   key          string   optional — filename override; auto-generated if omitted
 */
async function handleBlogFileTransform(request: Request, env: Env): Promise<Response> {
  let body: { fileUrl?: unknown; description?: unknown; slug?: unknown; key?: unknown };
  try {
    body = await request.json();
  } catch {
    return err("Invalid JSON body", 400);
  }

  const { fileUrl, description, slug, key } = body;
  if (typeof fileUrl !== "string" || !fileUrl) {
    return err("fileUrl is required and must be a non-empty string", 400);
  }
  if (typeof description !== "string" || !description) {
    return err("description is required and must be a non-empty string", 400);
  }
  if (typeof slug !== "string" || !slug) {
    return err('"slug" is required and must be a non-empty string', 400);
  }

  let fileRes: Response;
  try {
    fileRes = await fetch(fileUrl);
  } catch (e) {
    return err(`Failed to reach source file: ${String(e)}`, 502);
  }
  if (!fileRes.ok) {
    return err(`Source file returned HTTP ${fileRes.status}`, 502);
  }

  const filename =
    typeof key === "string" && key
      ? key
      : fileUrl.split("/").pop()?.split("?")[0] || crypto.randomUUID();

  const r2Key = `${slug}/${filename}`;
  const contentType = fileRes.headers.get("content-type") ?? "application/octet-stream";
  const data = await fileRes.arrayBuffer();

  await env.R2_BUCKET.put(r2Key, data, {
    httpMetadata: { contentType },
  });

  const metaKey = `${slug}/${filename}_meta`;
  const fileMeta = {
    key: r2Key,
    description,
    contentType,
    sourceUrl: fileUrl,
    size: data.byteLength,
    createdAt: new Date().toISOString(),
  };
  await env.R2_BUCKET.put(metaKey, JSON.stringify(fileMeta, null, 2), {
    httpMetadata: { contentType: "application/json" },
  });

  return json({ key: r2Key, url: publicUrl(env, r2Key), size: data.byteLength, contentType, meta: fileMeta }, 201);
}

/**
 * POST /blog/upload/image
 *
 * Multipart form fields:
 *   image        File     required
 *   description  string   required — stored in metadata
 *   slug         string   required — blog slug; files land under {slug}/
 *   key          string   optional — base UUID/key; auto-generated if omitted
 *   options      string   optional — JSON string stored in metadata only
 */
async function handleBlogImageUpload(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return err("Expected multipart/form-data body", 400);
  }

  const slugField = formData.get("slug");
  if (typeof slugField !== "string" || !slugField) {
    return err('"slug" is required and must be a non-empty string', 400);
  }

  const imageEntry = formData.get("image") as File | string | null;
  if (!imageEntry || typeof imageEntry === "string") {
    return err('Field "image" is required and must be a file', 400);
  }
  const imageFile = imageEntry as File;

  const descriptionField = formData.get("description");
  if (typeof descriptionField !== "string" || !descriptionField) {
    return err('Field "description" is required and must be a non-empty string', 400);
  }

  const keyField = formData.get("key");
  const optionsField = formData.get("options");

  let options: ImageOptions | undefined;
  if (typeof optionsField === "string") {
    try {
      options = JSON.parse(optionsField) as ImageOptions;
    } catch {
      return err('Field "options" must be a valid JSON string', 400);
    }
  }

  const uuid = typeof keyField === "string" && keyField ? keyField : crypto.randomUUID();
  const folderPrefix = `${slugField}/`;
  const originalCT = imageFile.type || "image/jpeg";
  const originalData = await imageFile.arrayBuffer();

  await env.R2_BUCKET.put(`${folderPrefix}${uuid}_original`, originalData, {
    httpMetadata: { contentType: originalCT },
  });

  // Pass the folder prefix via _prefix so /raw/ finds the stored original.
  const rawUrl = `${url.origin}/raw/${uuid}_original?_prefix=${encodeURIComponent(folderPrefix)}`;

  try {
    const metadata = await storeAllVariants(env, rawUrl, uuid, folderPrefix, originalCT, descriptionField, options);
    const urls = Object.fromEntries(
      Object.entries(metadata.variants).map(([role, key]) => [role, publicUrl(env, key)]),
    );
    return json({ uuid, keys: metadata.variants, urls, metadata }, 201);
  } catch (e) {
    await env.R2_BUCKET.delete(`${folderPrefix}${uuid}_original`);
    return err(`Transform error: ${String(e)}`, 500);
  }
}

/**
 * POST /blog/upload
 *
 * Uploads any file type (audio, video, document, etc.) without transformation.
 *
 * Multipart form fields:
 *   file         File     required
 *   description  string   required — stored in metadata
 *   slug         string   required — blog slug; file lands under {slug}/
 *   key          string   optional — filename override; defaults to file.name or UUID
 */
async function handleBlogFileUpload(request: Request, env: Env): Promise<Response> {
  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return err("Expected multipart/form-data body", 400);
  }

  const slugField = formData.get("slug");
  if (typeof slugField !== "string" || !slugField) {
    return err('"slug" is required and must be a non-empty string', 400);
  }

  const fileEntry = formData.get("file") as File | string | null;
  if (!fileEntry || typeof fileEntry === "string") {
    return err('Field "file" is required and must be a file', 400);
  }
  const file = fileEntry as File;

  const descriptionField = formData.get("description");
  if (typeof descriptionField !== "string" || !descriptionField) {
    return err('Field "description" is required and must be a non-empty string', 400);
  }

  const keyField = formData.get("key");
  const filename =
    typeof keyField === "string" && keyField
      ? keyField
      : file.name || crypto.randomUUID();

  const r2Key = `${slugField}/${filename}`;
  const contentType = file.type || "application/octet-stream";
  const data = await file.arrayBuffer();

  await env.R2_BUCKET.put(r2Key, data, {
    httpMetadata: { contentType },
  });

  const metaKey = `${slugField}/${filename}_meta`;
  const fileMeta = {
    key: r2Key,
    description: descriptionField,
    contentType,
    size: data.byteLength,
    createdAt: new Date().toISOString(),
  };
  await env.R2_BUCKET.put(metaKey, JSON.stringify(fileMeta, null, 2), {
    httpMetadata: { contentType: "application/json" },
  });

  return json({ key: r2Key, url: publicUrl(env, r2Key), size: data.byteLength, contentType, meta: fileMeta }, 201);
}

/**
 * GET /list[?prefix=&limit=50&cursor=]
 *
 * Lists R2 objects.  Max 1000 per page; default 50.
 */
async function handleList(
  env: Env,
  searchParams: URLSearchParams,
): Promise<Response> {
  const folderPrefix = getFolderPrefix(searchParams);
  const prefixParam = searchParams.get("prefix");
  const prefix = folderPrefix
    ? withFolderPrefix(folderPrefix, prefixParam ?? "")
    : prefixParam ?? undefined;
  const rawLimit = searchParams.get("limit");
  const limit = rawLimit
    ? Math.min(Math.max(1, parseInt(rawLimit, 10)), 1000)
    : 50;
  const cursor = searchParams.get("cursor") ?? undefined;

  const result = await env.R2_BUCKET.list({
    prefix,
    limit,
    cursor,
  });

  return json({
    objects: result.objects.map(obj => ({
      key: obj.key,
      size: obj.size,
      uploaded: obj.uploaded,
      etag: obj.etag,
      contentType: obj.httpMetadata?.contentType,
    })),
    truncated: result.truncated,
    cursor: result.truncated ? result.cursor : undefined,
    count: result.objects.length,
  });
}

// ─── Main fetch handler ───────────────────────────────────────────────────────

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const { pathname, searchParams } = url;
    const method = request.method;

    try {
      if (method === "POST" && pathname === "/transform") {
        return handleTransform(request, env);
      }

      if (method === "POST" && pathname === "/blog/fromurl/image") {
        return handleBlogImageTransform(request, env);
      }

      if (method === "POST" && pathname === "/blog/fromurl") {
        return handleBlogFileTransform(request, env);
      }

      if (method === "POST" && pathname === "/blog/upload/image") {
        return handleBlogImageUpload(request, env);
      }

      if (method === "POST" && pathname === "/blog/upload") {
        return handleBlogFileUpload(request, env);
      }

      if (method === "POST" && pathname === "/upload") {
        return handleUpload(request, env);
      }

      if (method === "GET" && pathname.startsWith("/raw/")) {
        return handleRaw(env, pathname.slice("/raw/".length), searchParams);
      }

      if (method === "GET" && pathname.startsWith("/image/")) {
        return handleGetImage(
          request, env,
          pathname.slice("/image/".length),
          searchParams,
        );
      }

      if (method === "DELETE" && pathname.startsWith("/image/")) {
        return handleDeleteImage(env, pathname.slice("/image/".length), searchParams);
      }

      if (method === "GET" && pathname === "/list") {
        return handleList(env, searchParams);
      }

      return new Response("Not Found", { status: 404 });
    } catch (e) {
      console.error("Unhandled error:", e);
      return err(`Internal server error: ${String(e)}`, 500);
    }
  },
} satisfies ExportedHandler<Env>;
