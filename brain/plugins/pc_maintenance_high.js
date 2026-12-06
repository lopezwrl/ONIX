import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export default {
  name: "pc_maintenance_high",
  description: "Esvazia a Lixeira permanentemente, otimiza/desfragmenta o disco ou atualiza programas (risco alto, exige confirmação + PIN).",
  phrases: [
    "limpar a lixeira",
    "esvaziar lixeira",
    "esvaziar a lixeira",
    "desfragmentar o computador",
    "desfragmentar disco",
    "otimizar disco",
    "atualizar programas",
    "instalar atualizacoes",
  ],
  risk: "high",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      task: { type: "string", enum: ["empty_recycle_bin", "defrag", "upgrade_apps"] },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    let task = args?.task;
    if (!task) {
      if (norm.includes("lixeira")) task = "empty_recycle_bin";
      else if (norm.includes("atualiz")) task = "upgrade_apps";
      else task = "defrag";
    }

    if (ctx.dryRun) {
      return { status: "ok", reply: `Executaria manutenção de risco alto: ${task}.` };
    }

    if (task === "empty_recycle_bin") {
      await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-WindowStyle", "Hidden", "-Command", "Clear-RecycleBin -Force -ErrorAction SilentlyContinue"],
        { shell: false, windowsHide: true }
      );
      return { status: "ok", reply: "Lixeira esvaziada permanentemente." };
    }

    if (task === "defrag") {
      await execFileAsync("defrag.exe", ["C:", "/O"], {
        shell: false,
        timeout: 120000,
        windowsHide: true,
      });
      return { status: "ok", reply: "Otimização e desfragmentação do disco C concluídas." };
    }

    await execFileAsync(
      "winget",
      ["upgrade", "--all", "--silent", "--accept-package-agreements", "--accept-source-agreements"],
      { shell: false, timeout: 180000, windowsHide: true }
    );
    return { status: "ok", reply: "Atualizações de programas instaladas via winget." };
  },
};
