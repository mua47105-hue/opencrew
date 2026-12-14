import { execFileSync } from "child_process"
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { extname, join, relative, sep } from "path"
import type { PreviewAsset } from "./protocol"

const MAX_PREVIEW_TOTAL_BYTES = 15 * 1024 * 1024 // 15 MB
const MAX_PREVIEW_FILES = 250

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".cjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
}

export function guessMimeType(filePath: string, fallback = "application/octet-stream"): string {
  const ext = extname(filePath).toLowerCase()
  return MIME_BY_EXT[ext] ?? fallback
}

export function normalizeAssetPath(rawPath: string): string | null {
  const cleaned = rawPath
    .replace(/\\/g, "/")
    .replace(/^(\.\/)+/, "")
    .replace(/^\/+/, "")
    .trim()
  if (!cleaned || cleaned.includes("..") || cleaned.includes("\0")) return null
  return cleaned
}

function walkDir(root: string, current: string, out: string[]): void {
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue
    const full = join(current, entry.name)
    if (entry.isDirectory()) {
      walkDir(root, full, out)
    } else if (entry.isFile()) {
      out.push(full)
    }
  }
}

export function extractTarGzBundle(
  archiveBuf: Buffer,
): Array<Omit<PreviewAsset, "sessionSlug" | "updatedAt">> {
  if (archiveBuf.byteLength > MAX_PREVIEW_TOTAL_BYTES) {
    throw new Error(`Preview bundle exceeds ${MAX_PREVIEW_TOTAL_BYTES / (1024 * 1024)} MB limit`)
  }
  const dir = mkdtempSync(join(tmpdir(), "opencrew-preview-"))
  try {
    const tarPath = join(dir, "bundle.tar.gz")
    const outDir = join(dir, "extracted")
    writeFileSync(tarPath, archiveBuf)
    execFileSync("mkdir", ["-p", outDir])
    execFileSync("tar", ["-xzf", tarPath, "-C", outDir, "--no-same-owner"], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15_000,
    })

    const files: string[] = []
    walkDir(outDir, outDir, files)
    if (files.length === 0) throw new Error("Preview archive contains no files")
    if (files.length > MAX_PREVIEW_FILES) {
      throw new Error(`Preview archive has ${files.length} files (max ${MAX_PREVIEW_FILES})`)
    }

    // Detect if all files share a single top-level wrapper folder (e.g. dist/index.html)
    const relPaths = files.map((f) => relative(outDir, f).split(sep).join("/"))
    let stripPrefix = ""
    const firstSegments = new Set(relPaths.map((p) => (p.includes("/") ? p.split("/")[0] : "")))
    if (firstSegments.size === 1) {
      const only = Array.from(firstSegments)[0]
      if (only && !relPaths.includes("index.html")) {
        stripPrefix = `${only}/`
      }
    }

    const assets: Array<Omit<PreviewAsset, "sessionSlug" | "updatedAt">> = []
    let totalBytes = 0

    for (let i = 0; i < files.length; i++) {
      const full = files[i]
      let rel = relPaths[i]
      if (stripPrefix && rel.startsWith(stripPrefix)) {
        rel = rel.slice(stripPrefix.length)
      }
      const norm = normalizeAssetPath(rel)
      if (!norm) continue

      const st = statSync(full)
      totalBytes += st.size
      if (totalBytes > MAX_PREVIEW_TOTAL_BYTES) {
        throw new Error(`Extracted preview exceeds ${MAX_PREVIEW_TOTAL_BYTES / (1024 * 1024)} MB limit`)
      }
      const buf = readFileSync(full)
      assets.push({
        path: norm,
        mimeType: guessMimeType(norm),
        sizeBytes: buf.byteLength,
        dataBase64: buf.toString("base64"),
      })
    }

    if (assets.length === 0) throw new Error("No valid files found in preview bundle")
    return assets
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
}
