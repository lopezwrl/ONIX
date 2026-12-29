import { resolveAllowedDocumentDirs, searchLocalDocuments } from "../src/doc_search.js";

function extractDocQuery(rawTranscript) {
  return String(rawTranscript || "")
    .replace(/^(?:(?:oi|ol[aá]|ei|hey)[,\s]+)?(?:[ôo]nix|computador|assistente)[,:\s]*/i, "")
    .replace(
      /^(?:por\s+favor\s+)?(?:buscar|busca|procurar|procura|pesquisar|pesquisa|encontrar|encontra)\s+(?:nos?\s+(?:meus?\s+)?(?:documentos?|arquivos?)|documento|arquivo)\s*(?:sobre|com|chamado|por)?\s*/i,
      ""
    )
    .replace(/[?.!]+$/g, "")
    .trim();
}

export default {
  name: "document_search",
  description:
    "Busca termos localmente em documentos autorizados (.txt, .md, .csv, .json, .log) sem enviar arquivos para a nuvem.",
  phrases: [
    "buscar nos documentos",
    "procurar nos documentos",
    "pesquisar nos meus documentos",
    "procurar documento",
    "buscar documento",
    "encontrar documento",
    "buscar nos arquivos",
    "procurar nos arquivos",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      query: { type: "string", minLength: 1, maxLength: 160 },
      maxResults: { type: "number" },
    },
  },

  async execute(args, ctx) {
    const query = String(args?.query || "").trim() || extractDocQuery(ctx.rawTranscript);
    if (!query) {
      return {
        status: "error",
        reply: "Diga qual assunto ou palavra você quer procurar nos seus documentos.",
      };
    }

    const searchDirs = resolveAllowedDocumentDirs(ctx.config);
    if (!searchDirs.length) {
      return {
        status: "ok",
        matches: [],
        reply:
          "Nenhuma pasta de documentos autorizada foi encontrada. Configure allowlisted_folders ou documents.search_dirs em config/default.json.",
      };
    }

    const docCfg = ctx.config?.documents || {};
    const result = searchLocalDocuments(query, {
      searchDirs,
      maxFiles: Number(docCfg.max_files ?? 300),
      maxFileSizeBytes: Number(docCfg.max_file_size_kb ?? 2048) * 1024,
      maxDepth: Number(docCfg.max_depth ?? 4),
      maxResults: Math.min(10, Math.max(1, Number(args?.maxResults || docCfg.max_results || 5))),
    });

    if (!result.matches.length) {
      return {
        status: "ok",
        matches: [],
        scannedFiles: result.scannedFiles,
        reply: `Não encontrei nada sobre "${query}" nos ${result.scannedFiles} documento(s) analisados.`,
      };
    }

    const summary = result.matches
      .slice(0, 3)
      .map((m) => `${m.fileName}: ${m.snippet}`)
      .join("; ");

    return {
      status: "ok",
      matches: result.matches,
      scannedFiles: result.scannedFiles,
      reply: `Encontrei ${result.matches.length} documento(s) sobre "${query}": ${summary}.`,
    };
  },
};
