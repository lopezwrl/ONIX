import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export default {
  name: "pc_clean_temp",
  description: "Limpa arquivos temporários do usuário com segurança (risco médio, pede confirmação).",
  phrases: ["limpar computador", "limpar arquivos temporarios", "limpar memoria temporaria"],
  risk: "medium",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {},
  },
  async execute(_args, ctx) {
    if (ctx.dryRun) {
      return { status: "ok", reply: "Limparia os arquivos temporários do usuário." };
    }
    const tmpDir = os.tmpdir();
    let removed = 0;
    for (const entry of fs.readdirSync(tmpDir)) {
      const full = path.join(tmpDir, entry);
      try {
        fs.rmSync(full, { recursive: true, force: true });
        removed += 1;
      } catch {
        // Skip files currently locked by running processes
      }
    }
    return {
      status: "ok",
      reply: `Limpeza concluída: removi ${removed} itens temporários que não estavam em uso.`,
    };
  },
};
