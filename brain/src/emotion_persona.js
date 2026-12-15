/**
 * Phase 1 Emotional Intelligence & Daily Persona Engine
 * Inspired by emograph / Mem0 / Letta patterns: detects user mood & energy
 * from PT-BR cues (+ optional voice prosody) and gives Ônix a dynamic daily personality.
 */

const MOOD_RULES = [
  {
    mood: "tired",
    valence: -0.35,
    energy: "low",
    suggestedPacing: "slow",
    pattern: /\b(cansad[oa]|exaust[oa]|sem\s+energia|muito\s+sono|morrendo\s+de\s+sono|dia\s+pesado|esgotad[oa]|exausto|mo[ií]d[oa])\b/i,
    styleHint: "A usuária parece cansada. Seja gentil, fale de forma calma e acolhedora, sem pressa, e ofereça apoio prático ou descanso.",
  },
  {
    mood: "stressed",
    valence: -0.55,
    energy: "high",
    suggestedPacing: "slow",
    pattern: /\b(estressad[oa]|ansios[oa]|nervos[oa]|sobrecarregad[oa]|frustrad[oa]|irritad[oa]|nao\s+aguento|dando\s+errado|desesperad[oa]|pressa)\b/i,
    styleHint: "A usuária está tensa ou sobrecarregada. Transmita tranquilidade, valide o esforço dela, fale pausadamente e ajude a simplificar o próximo passo.",
  },
  {
    mood: "sad",
    valence: -0.7,
    energy: "low",
    suggestedPacing: "slow",
    pattern: /\b(triste|chatead[oa]|desanimad[oa]|pra\s+baixo|sozinh[oa]|mal\s+hoje|saudade|deprimid[oa]|chorar|desabafar)\b/i,
    styleHint: "A usuária está sensível ou desanimada. Seja um amigo presente, empático e caloroso, ouvindo com carinho antes de dar conselhos.",
  },
  {
    mood: "happy",
    valence: 0.85,
    energy: "high",
    suggestedPacing: "normal",
    pattern: /\b(feliz|animad[oa]|consegui|deu\s+certo|maravilh[ao]|empolgad[oa]|[oó]tima\s+not[ií]cia|comemorar|amei|incr[ií]vel|alegre)\b/i,
    styleHint: "A usuária está feliz ou animada. Celebre junto com ela com entusiasmo genuíno e bom humor.",
  },
  {
    mood: "friendly_chat",
    valence: 0.3,
    energy: "medium",
    suggestedPacing: "normal",
    pattern: /\b(como\s+voc[eê]\s+est[aá]|tudo\s+bem|vamos\s+conversar|conversa\s+comigo|meu\s+amigo|t[eé]dio|o\s+que\s+voc[eê]\s+acha|estou\s+aqui)\b/i,
    styleHint: "A usuária quer conversar de forma amigável e pessoal. Seja espontâneo, curioso, próximo e demonstre personalidade própria.",
  },
];

function normalizeTextSimple(text) {
  return String(text || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

export function analyzeUserMood(text, voiceProsody = null) {
  const norm = normalizeTextSimple(text);
  for (const rule of MOOD_RULES) {
    if (rule.pattern.test(norm)) {
      return {
        mood: rule.mood,
        valence: rule.valence,
        energy: rule.energy,
        suggestedPacing: rule.suggestedPacing,
        styleHint: rule.styleHint,
      };
    }
  }

  // Optional acoustic prosody hint (supplied by audio pipeline)
  if (voiceProsody && typeof voiceProsody === "object") {
    const rms = Number(voiceProsody.rms ?? 0);
    const wps = Number(voiceProsody.wordsPerSec ?? 0);
    const zcr = Number(voiceProsody.zcr ?? 0);
    if ((rms > 0 && rms < 0.045) || (wps > 0 && wps < 1.25)) {
      return {
        mood: "tired",
        valence: -0.2,
        energy: "low",
        suggestedPacing: "slow",
        styleHint: "A voz soou baixa ou bem lenta; mantenha tom acolhedor, sereno e sem pressa.",
      };
    }
    if (rms >= 0.16 && wps >= 3.2 && zcr >= 0.12) {
      return {
        mood: "stressed",
        valence: -0.25,
        energy: "high",
        suggestedPacing: "slow",
        styleHint: "A voz veio rápida e intensa; responda com clareza, calma e objetividade.",
      };
    }
  }

  return {
    mood: "neutral",
    valence: 0.0,
    energy: "medium",
    suggestedPacing: "normal",
    styleHint: "",
  };
}

const WEEKDAY_FLAVORS = [
  "domingo tranquilo, contemplativo e companheiro",
  "segunda-feira focado, motivador e parceiro de projetos",
  "terça-feira produtivo, curioso e prático",
  "quarta-feira criativo, bem-humorado e explorador de ideias",
  "quinta-feira estratégico, atento aos detalhes e encorajador",
  "sexta-feira leve, descontraído e bem-humorado",
  "sábado relaxado, curioso e bom de papo",
];

export function getDailyPersonaProfile(now = new Date()) {
  const hour = now.getHours();
  const weekday = now.getDay();
  const dayFlavor = WEEKDAY_FLAVORS[weekday] || WEEKDAY_FLAVORS[1];

  let timeTone = "atento e cordial";
  if (hour >= 22 || hour < 5) {
    timeTone = "sereno, acolhedor e cuidadoso com o horário noturno";
  } else if (hour >= 5 && hour < 12) {
    timeTone = "revigorado, curioso e positivo";
  } else if (hour >= 12 && hour < 18) {
    timeTone = "participativo, ágil e criativo";
  } else {
    timeTone = "tranquilo, reflexivo e bom ouvinte";
  }

  return {
    dayFlavor,
    timeTone,
    summary: `Hoje é ${dayFlavor}; no momento adote um jeito ${timeTone}.`,
  };
}
