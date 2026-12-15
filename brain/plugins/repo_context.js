import { buildRepoMap } from "../src/repo_context.js";

export default {
  name: "repo_context",
  description: "Mapeia a estrutura técnica, arquivos e símbolos (funções/classes) do projeto atual para responder dúvidas de código.",
  phrases: [
    "estrutura do projeto",
    "mapa do projeto",
    "arquivos do projeto",
    "onde fica no codigo",
    "resumo tecnico do projeto",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      query: { type: "string", maxLength: 100 },
    },
  },
  async execute(args, ctx) {
    const targetDir = ctx.rootDir || process.cwd();
    const q = String(args?.query || "").trim();
    const map = buildRepoMap(targetDir, { query: q, maxEntries: 6 });
    if (!map.entries.length) {
      return {
        status: "ok",
        reply: q
          ? `Não encontrei módulos ou funções sobre "${q}" no mapa rápido do projeto ${map.projectName}.`
          : `Não encontrei arquivos de código mapeados em ${map.projectName}.`,
      };
    }
    const preview = map.entries
      .slice(0, 4)
      .map((e) => (e.symbols.length ? `${e.file} com ${e.symbols.slice(0, 3).join(", ")}` : e.file))
      .join("; ");
    return {
      status: "ok",
      map,
      reply: q
        ? `Para "${q}" no projeto ${map.projectName}, os principais arquivos são: ${preview}.`
        : `No projeto ${map.projectName} (${map.totalFiles} arquivos de código analisados), os principais módulos são: ${preview}.`,
    };
  },
};
