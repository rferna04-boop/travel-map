const IMAGE_EXT = /\.(jpe?g|png|webp|gif|avif)$/i;
const AUDIO_EXT = /\.(mp3|m4a|ogg|wav|aac)$/i;
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024; // 15 MB

const ALLOWED_ORIGINS = new Set([
  "https://rferna04-boop.github.io",
]);

function getCorsOrigin(request: Request): string | null {
  const origin = request.headers.get("Origin");
  if (!origin) return "*";
  if (ALLOWED_ORIGINS.has(origin)) return origin;
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return origin;
  return null;
}

function corsHeaders(origin: string, extra: Record<string, string> = {}): HeadersInit {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Upload-Passcode, Range",
    "Access-Control-Expose-Headers": "Content-Length, Content-Type, ETag, Accept-Ranges",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
    ...extra,
  };
}

function jsonResponse(data: unknown, status: number, origin: string): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: corsHeaders(origin, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    }),
  });
}

function naturalCompare(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

async function verifyPasscode(provided: string | null, expected: string | undefined): Promise<boolean> {
  if (!provided || !expected) return false;
  const enc = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(provided.trim())),
    crypto.subtle.digest("SHA-256", enc.encode(expected.trim())),
  ]);
  const a = new Uint8Array(hashA);
  const b = new Uint8Array(hashB);
  // Cloudflare Workers supports crypto.subtle.timingSafeEqual
  return crypto.subtle.timingSafeEqual(a, b);
}

function sanitizeTripName(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 80) return null;
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..")) return null;
  return trimmed;
}

function sanitizeFilename(raw: string): string | null {
  const base = raw.trim().replace(/[^a-zA-Z0-9._ -]/g, "_").replace(/\s+/g, "_");
  if (!base || base.length > 140 || base.startsWith(".") || base.includes("..")) return null;
  if (!IMAGE_EXT.test(base)) return null;
  return base;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const origin = getCorsOrigin(request);

    // Handle CORS preflight
    if (request.method === "OPTIONS") {
      if (!origin) return new Response("Forbidden", { status: 403 });
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    // Public CORS-enabled media proxy for canvas video creation & audio mixing
    if (url.pathname.startsWith("/media/") && (request.method === "GET" || request.method === "HEAD")) {
      const key = decodeURIComponent(url.pathname.slice("/media/".length));
      if (!key || key.includes("..")) {
        return new Response("Bad Request", { status: 400 });
      }

      const rangeHeader = request.headers.get("Range");
      const object = await env.PHOTOS.get(key, rangeHeader ? { range: request.headers } : undefined);
      if (!object) {
        return new Response("Not Found", { status: 404, headers: { "Access-Control-Allow-Origin": "*" } });
      }

      const headers = new Headers();
      object.writeHttpMetadata(headers);
      headers.set("ETag", object.httpEtag);
      headers.set("Access-Control-Allow-Origin", "*");
      headers.set("Access-Control-Expose-Headers", "Content-Length, Content-Type, ETag, Accept-Ranges");
      headers.set("Accept-Ranges", "bytes");
      headers.set("Cache-Control", "public, max-age=86400");

      if (rangeHeader && object.range && "offset" in object.range) {
        const start = object.range.offset ?? 0;
        const length = object.range.length ?? object.size - start;
        const end = start + length - 1;
        headers.set("Content-Range", `bytes ${start}-${end}/${object.size}`);
        headers.set("Content-Length", String(length));
        return new Response(request.method === "HEAD" ? null : object.body, { status: 206, headers });
      }

      headers.set("Content-Length", String(object.size));
      return new Response(request.method === "HEAD" ? null : object.body, { status: 200, headers });
    }

    if (!origin) {
      return new Response("Origin not allowed", { status: 403 });
    }

    // Live listing of all trips, photos, and soundtracks from R2
    if (url.pathname === "/api/trips" && request.method === "GET") {
      try {
        const folders = new Map<string, string[]>();
        const audioByFolder = new Map<string, Array<{ file: string; v: string }>>();
        let cursor: string | undefined;

        while (true) {
          const list = await env.PHOTOS.list({ limit: 1000, cursor });
          for (const obj of list.objects) {
            const key = obj.key;
            if (!key || key.endsWith("/") || !key.includes("/")) continue;
            const slashIdx = key.indexOf("/");
            const folder = key.slice(0, slashIdx);
            const fileName = key.slice(slashIdx + 1);
            if (!fileName || fileName.includes("/")) continue;

            if (IMAGE_EXT.test(fileName)) {
              const arr = folders.get(folder) ?? [];
              arr.push(fileName);
              folders.set(folder, arr);
            } else if (AUDIO_EXT.test(fileName)) {
              const arr = audioByFolder.get(folder) ?? [];
              arr.push({ file: fileName, v: obj.etag.replace(/"/g, "").slice(0, 8) || "1" });
              audioByFolder.set(folder, arr);
            }
          }
          if (!list.truncated) break;
          cursor = list.cursor;
        }

        const trips: Record<string, string[]> = {};
        const audio: Record<string, { file: string; v: string }> = {};

        for (const folder of Array.from(folders.keys()).sort(naturalCompare)) {
          trips[folder] = (folders.get(folder) ?? []).sort(naturalCompare);
          const tracks = (audioByFolder.get(folder) ?? []).sort((a, b) => naturalCompare(a.file, b.file));
          if (tracks.length > 0) {
            audio[folder] = tracks.find((t) => /^soundtrack\./i.test(t.file)) ?? tracks[0];
          }
        }

        return jsonResponse({ trips, audio }, 200, origin);
      } catch (err) {
        console.error(JSON.stringify({ event: "list_trips_error", error: String(err) }));
        return jsonResponse({ error: "Failed to list trips" }, 500, origin);
      }
    }

    // Verify family upload passcode
    if (url.pathname === "/api/verify-passcode" && request.method === "POST") {
      const provided = request.headers.get("X-Upload-Passcode");
      const valid = await verifyPasscode(provided, env.UPLOAD_PASSCODE);
      if (!valid) {
        return jsonResponse({ ok: false, error: "Incorrect family passcode" }, 401, origin);
      }
      return jsonResponse({ ok: true }, 200, origin);
    }

    // Upload a photo to a trip folder in R2
    if (url.pathname === "/api/upload" && request.method === "POST") {
      const provided = request.headers.get("X-Upload-Passcode");
      const valid = await verifyPasscode(provided, env.UPLOAD_PASSCODE);
      if (!valid) {
        return jsonResponse({ error: "Incorrect family passcode" }, 401, origin);
      }

      const trip = sanitizeTripName(url.searchParams.get("trip") ?? "");
      const filename = sanitizeFilename(url.searchParams.get("filename") ?? "");
      if (!trip || !filename) {
        return jsonResponse({ error: "Invalid trip or filename" }, 400, origin);
      }

      const contentType = request.headers.get("Content-Type") || "image/jpeg";
      if (!contentType.startsWith("image/")) {
        return jsonResponse({ error: "Only image uploads are allowed" }, 415, origin);
      }

      const contentLength = Number(request.headers.get("Content-Length") || "0");
      if (contentLength > MAX_UPLOAD_BYTES) {
        return jsonResponse({ error: "Image exceeds 15 MB limit" }, 413, origin);
      }

      if (!request.body) {
        return jsonResponse({ error: "Missing request body" }, 400, origin);
      }

      try {
        const key = `${trip}/${filename}`;
        await env.PHOTOS.put(key, request.body, {
          httpMetadata: { contentType },
        });
        console.log(JSON.stringify({ event: "photo_uploaded", trip, filename, contentLength }));
        return jsonResponse({ ok: true, trip, filename, key }, 201, origin);
      } catch (err) {
        console.error(JSON.stringify({ event: "upload_error", trip, filename, error: String(err) }));
        return jsonResponse({ error: "Upload failed" }, 500, origin);
      }
    }

    return jsonResponse({ error: "Not found" }, 404, origin);
  },
} satisfies ExportedHandler<Env>;
