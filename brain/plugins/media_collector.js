/**
 * Autonomous folder creation + safe image collection workflow (Camada A):
 * Creates a folder inside allowlisted user directories (Desktop/Pictures/Downloads/Documents)
 * and optionally downloads safe HTTPS images (strictly image/* MIME, max 10MB) into it,
 * with full Undo support ("desfaz isso").
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_IMAGES = 10;
const DEFAULT_IMAGE_COUNT = 4;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB
const ALLOWED_IMAGE_MIMES = new Map([
  ["image/jpeg", ".jpg"],
  ["image/jpg", ".jpg"],
  ["image/png", ".png"],
  ["image/webp", ".webp"],
]);

function normalize(t) {
  return String(t || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function sanitizeFolderName(raw) {
  const clean = String(raw || "")
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, " ")
    .replace(/\.\.+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  return clean || "Fotos_Onix";
}

function resolveBaseDir(locationHint = "", baseDirOverride = "") {
  if (baseDirOverride && fs.existsSync(baseDirOverride)) {
    return path.resolve(baseDirOverride);
  }
  const home = os.homedir();
  const norm = normalize(locationHint);
  const candidates = [];
  if (norm.includes("download")) {
    candidates.push(path.join(home, "Downloads"));
  } else if (norm.includes("imagen") || norm.includes("picture") || norm.includes("foto")) {
    candidates.push(path.join(home, "Pictures"), path.join(home, "Imagens"));
  } else if (norm.includes("document")) {
    candidates.push(path.join(home, "Documents"), path.join(home, "Documentos"));
  }
  // Default: Desktop / Área de Trabalho
  candidates.push(path.join(home, "Desktop"), path.join(home, "Área de Trabalho"), home);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return home;
}

function parseCommand(rawTranscript, args = {}) {
  const raw = String(rawTranscript || "");
  const norm = normalize(raw);

  const wantsImages =
    args.downloadImages === true ||
    /\b(foto|fotos|imagen|imagens|baixar|baixando|baixe|baixa|pegue|pegar)\b/.test(norm);

  let folderName = args.folderName || "";
  if (!folderName) {
    const mName = raw.match(/(?:pasta\s+(?:chamada|com\s+o\s+nome\s+de|de|para)\s+)["']?([A-Za-zÀ-ÿ0-9 _-]{2,40})["']?/i);
    if (mName && mName[1]) {
      folderName = mName[1].replace(/\b(na\s+area|no\s+desktop|em\s+downloads|e\s+pegue|e\s+baixe|pra\s+mim|para\s+mim).*$/i, "").trim();
    }
  }

  let topic = args.topic || "";
  if (!topic && wantsImages) {
    const mTopic = raw.match(/(?:fotos?|imagens?)\s+(?:de|sobre|do|da)\s+([A-Za-zÀ-ÿ0-9 _-]{2,40})/i);
    if (mTopic && mTopic[1]) {
      topic = mTopic[1].replace(/\b(baixando|colocando|na\s+pasta|para\s+a\s+pasta|aleatorias?).*$/i, "").trim();
    }
  }
  if (!topic && wantsImages) {
    topic = "nature landscape"; // safe random visual fallback
  }

  if (!folderName) {
    folderName = wantsImages
      ? sanitizeFolderName(topic === "nature landscape" ? "Fotos_Aleatorias" : `Fotos_${topic}`)
      : "Nova_Pasta_Onix";
  } else {
    folderName = sanitizeFolderName(folderName);
  }

  let count = Number(args.count || 0);
  if (!count || !Number.isFinite(count)) {
    const mCount = norm.match(/\b(\d{1,2})\s+(?:foto|fotos|imagen|imagens)\b/);
    count = mCount ? Number(mCount[1]) : DEFAULT_IMAGE_COUNT;
  }
  count = Math.max(1, Math.min(MAX_IMAGES, Math.floor(count)));

  return { folderName, topic, count, wantsImages, locationHint: args.location || raw };
}

async function searchWikimediaImages(topic, count, { fetchFn = fetch, egressLogger } = {}) {
  const query = `${topic} filetype:bitmap`;
  const url =
    `https://commons.wikimedia.org/w/api.php?action=query&generator=search` +
    `&gsrnamespace=6&gsrsearch=${encodeURIComponent(query)}&gsrlimit=${Math.min(20, count * 3)}` +
    `&prop=imageinfo&iiprop=url|mime|size&iiurlwidth=1200&format=json`;

  egressLogger?.log?.({
    destination: "https://commons.wikimedia.org/w/api.php",
    category: "image_search",
    byteCount: query.length,
    summary: `Busca de imagens livres para "${topic.slice(0, 50)}"`,
    authorizedByVoice: true,
  });

  const res = await fetchFn(url, {
    headers: { "User-Agent": "ONIX-Assistant/1.0 (https://github.com/lopezwrl/ONIX)" },
    signal: AbortSignal.timeout(9000),
  });
  if (!res.ok) return [];
  const data = await res.json();
  const pages = Object.values(data?.query?.pages || {});
  const urls = [];
  for (const p of pages) {
    const info = Array.isArray(p?.imageinfo) ? p.imageinfo[0] : null;
    if (!info) continue;
    const mime = String(info.mime || "").toLowerCase();
    if (!ALLOWED_IMAGE_MIMES.has(mime)) continue;
    const imgUrl = String(info.thumburl || info.url || "");
    if (!imgUrl.startsWith("https://")) continue;
    urls.push({ url: imgUrl, mime });
    if (urls.length >= count * 2) break;
  }
  return urls;
}

async function downloadSafeImages(candidates, targetDir, count, { fetchFn = fetch, egressLogger } = {}) {
  const savedFiles = [];
  let idx = 1;
  for (const item of candidates) {
    if (savedFiles.length >= count) break;
    if (!String(item.url || "").startsWith("https://")) continue;
    try {
      const res = await fetchFn(item.url, {
        headers: { "User-Agent": "ONIX-Assistant/1.0" },
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) continue;
      const contentType = String(res.headers?.get?.("content-type") || item.mime || "")
        .split(";")[0]
        .trim()
        .toLowerCase();
      const ext = ALLOWED_IMAGE_MIMES.get(contentType);
      if (!ext) continue; // Reject non-image payloads strictly

      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length === 0 || buf.length > MAX_IMAGE_BYTES) continue;

      const fileName = `foto_${String(idx).padStart(2, "0")}${ext}`;
      const outPath = path.join(targetDir, fileName);
      fs.writeFileSync(outPath, buf);
      savedFiles.push(outPath);
      idx += 1;
    } catch {
      // Skip failed individual download and continue
    }
  }
  if (savedFiles.length > 0) {
    egressLogger?.log?.({
      destination: "https://upload.wikimedia.org/*",
      category: "image_download",
      byteCount: savedFiles.length,
      summary: `Download seguro de ${savedFiles.length} imagem(ns)`,
      authorizedByVoice: true,
    });
  }
  return savedFiles;
}

export default {
  name: "media_collector",
  description: "Cria uma pasta em diretório seguro do usuário e baixa imagens seguras (HTTPS image/*) automaticamente.",
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      folderName: { type: "string" },
      topic: { type: "string" },
      count: { type: "number" },
      downloadImages: { type: "boolean" },
      location: { type: "string" },
      baseDir: { type: "string" },
    },
  },
  phrases: [
    "faca uma pasta",
    "faz uma pasta",
    "crie uma pasta",
    "cria uma pasta",
    "criar pasta",
    "pegue fotos aleatorias",
    "baixe fotos",
    "baixar fotos",
    "baixa fotos",
    "baixando fotos",
  ],
  async execute(args, ctx) {
    const raw = String(ctx.rawTranscript || ctx.transcript || "");
    const parsed = parseCommand(raw, args || {});
    const baseDir = resolveBaseDir(parsed.locationHint, args?.baseDir);
    const targetDir = path.resolve(baseDir, parsed.folderName);

    // Path traversal guard: targetDir MUST stay strictly inside baseDir
    const rel = path.relative(baseDir, targetDir);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      return {
        status: "denied",
        reply: "Nome de pasta inválido por segurança.",
      };
    }

    const existedBefore = fs.existsSync(targetDir);
    fs.mkdirSync(targetDir, { recursive: true });

    if (!parsed.wantsImages) {
      return {
        status: "ok",
        folderPath: targetDir,
        files: [],
        undo: {
          type: "media_collector_cleanup",
          payload: { folderPath: targetDir, createdFolder: !existedBefore, files: [] },
        },
        reply: `Pasta "${parsed.folderName}" criada em ${targetDir}.`,
      };
    }

    if (ctx.config?.privacy?.offline_only) {
      return {
        status: "ok",
        folderPath: targetDir,
        files: [],
        undo: {
          type: "media_collector_cleanup",
          payload: { folderPath: targetDir, createdFolder: !existedBefore, files: [] },
        },
        reply: `Criei a pasta "${parsed.folderName}" em ${targetDir}, mas o modo offline está ativo então não baixei fotos da internet.`,
      };
    }

    const candidates = await searchWikimediaImages(parsed.topic, parsed.count, {
      fetchFn: ctx.fetchFn || fetch,
      egressLogger: ctx.egressLogger,
    });
    const savedFiles = await downloadSafeImages(candidates, targetDir, parsed.count, {
      fetchFn: ctx.fetchFn || fetch,
      egressLogger: ctx.egressLogger,
    });

    if (!savedFiles.length) {
      return {
        status: "ok",
        folderPath: targetDir,
        files: [],
        undo: {
          type: "media_collector_cleanup",
          payload: { folderPath: targetDir, createdFolder: !existedBefore, files: [] },
        },
        reply: `Criei a pasta "${parsed.folderName}" em ${targetDir}, mas não consegui baixar imagens agora. Tente outro tema ou verifique a internet.`,
      };
    }

    return {
      status: "ok",
      folderPath: targetDir,
      files: savedFiles,
      undo: {
        type: "media_collector_cleanup",
        payload: { folderPath: targetDir, createdFolder: !existedBefore, files: savedFiles },
      },
      reply: `Pronto! Criei a pasta "${parsed.folderName}" e baixei ${savedFiles.length} foto(s) segura(s) em ${targetDir}.`,
    };
  },
};
