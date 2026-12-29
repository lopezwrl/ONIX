export default {
  name: "notes",
  description: "Salva e consulta notas rápidas criptografadas no banco SQLCipher.",
  phrases: [
    "anotar que",
    "anota que",
    "anote que",
    "nova nota",
    "salvar nota",
    "o que eu anotei",
    "ler minhas notas",
    "minhas notas",
    "minhas anotacoes",
    "notas sobre",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      mode: { type: "string", enum: ["add", "list"] },
      content: { type: "string", maxLength: 500 },
      query: { type: "string", maxLength: 100 },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    const isList =
      args?.mode === "list" ||
      norm.includes("o que eu anotei") ||
      norm.includes("ler minhas notas") ||
      norm.includes("minhas notas") ||
      norm.includes("minhas anotacoes") ||
      norm.includes("notas sobre");
    const isAdd =
      !isList &&
      (args?.mode === "add" ||
        /\b(anotar|anota|anote)\b/.test(norm) ||
        norm.includes("nova nota") ||
        norm.includes("salvar nota"));

    if (isAdd) {
      const content =
        String(args?.content || "").trim() ||
        String(ctx.rawTranscript || "")
          .replace(/^(onix|computador|assistente)?\s*(anotar que|anota que|anote que|nova nota|salvar nota)\s*/i, "")
          .trim();
      if (!content) {
        return { status: "error", reply: "Diga o que você quer que eu anote." };
      }
      const noteId = ctx.db.addNote(content);
      return { status: "ok", noteId, content, reply: `Anotado: ${content}.` };
    }

    const query =
      String(args?.query || "").trim() ||
      norm
        .replace(/.*?(notas sobre|o que eu anotei sobre|o que eu anotei|ler minhas notas|minhas notas|minhas anotacoes)\s*/i, "")
        .trim();
    const rows = ctx.db.listNotes(query, 5);
    if (!rows.length) {
      return {
        status: "ok",
        reply: query ? `Não encontrei notas sobre ${query}.` : "Você ainda não tem notas salvas.",
      };
    }
    return {
      status: "ok",
      reply: `Suas notas: ${rows.map((r) => r.content).join("; ")}.`,
    };
  },
};
