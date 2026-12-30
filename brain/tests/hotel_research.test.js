import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { compareHotelOptions, parseHotelQuery } from "../plugins/hotel_research.js";
import { EncryptedDatabase } from "../src/db.js";
import { EgressLogger } from "../src/egress_log.js";
import { loadPlugins } from "../src/plugins_loader.js";
import { CommandRouter } from "../src/router.js";
import { SecurityGuard } from "../src/security.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..", "..");
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "config", "default.json"), "utf8"));

function makeTempDir(name) {
  const dir = path.join(ROOT_DIR, "data", `test_hotel_${name}_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test("Hotel Research: extrai cidade/datas/noites e ordena pelo preço REAL com impostos/taxas", () => {
  const parsed = parseHotelQuery(
    "pesquise hotéis em Fortaleza de 10/01/2027 a 14/01/2027 para 2 pessoas e marcar na agenda"
  );
  assert.equal(parsed.city, "Fortaleza");
  assert.equal(parsed.checkIn, "2027-01-10");
  assert.equal(parsed.checkOut, "2027-01-14");
  assert.equal(parsed.nights, 4);
  assert.equal(parsed.guests, 2);
  assert.equal(parsed.wantsCalendar, true);

  // Hotel A tem diária mais barata mas imposto/taxa enorme -> Hotel B vence no total real!
  const ranked = compareHotelOptions(
    [
      { name: "Hotel A (taxa escondida)", nightlyPrice: 200, taxesTotal: 400 }, // 800 + 400 = 1200
      { name: "Hotel B (transparente)", nightlyPrice: 230, taxPercent: 10 }, // 920 + 92 = 1012
    ],
    4
  );
  assert.equal(ranked[0].name, "Hotel B (transparente)");
  assert.equal(ranked[0].grandTotal, 1012);
  assert.equal(ranked[1].grandTotal, 1200);
});

test("Hotel Research Router: detecta conflito na agenda, agenda estadia com desfazer e bloqueia visitante", async () => {
  const dir = makeTempDir("router");
  const db = new EncryptedDatabase(path.join(dir, "h.db"), "hotel-research-secret-key-32chars");
  const egress = new EgressLogger(path.join(dir, "egress.jsonl"));
  const registry = await loadPlugins(path.join(ROOT_DIR, "brain", "plugins"));
  const security = new SecurityGuard();
  const cfg = structuredClone(CONFIG);
  cfg.integrations.gemini.enabled = false;

  const router = new CommandRouter({
    config: cfg,
    rootDir: dir,
    db,
    security,
    pluginRegistry: registry,
    egressLogger: egress,
    dryRun: true,
  });

  try {
    // Seed a conflicting event in SQLCipher
    db.addScheduledEvent({
      summary: "Reunião de Sprint",
      startIso: "2027-01-12T10:00:00",
      endIso: "2027-01-12T11:00:00",
      whenLabel: "12/01/2027",
    });

    const plugin = registry.get("hotel_research");
    const res = await router._executePlugin({
      id: "h-1",
      commandId: null,
      plugin,
      args: {
        city: "Fortaleza",
        checkIn: "2027-01-10",
        checkOut: "2027-01-14",
        guests: 2,
        addToCalendar: true,
        options: [
          { name: "Hotel Beira Mar", nightlyPrice: 250, taxPercent: 15 },
          { name: "Pousada Sol", nightlyPrice: 210, taxesTotal: 80 },
        ],
      },
      matchedPhrase: "pesquisar hoteis",
      rawTranscript: "pesquisar hotéis em Fortaleza de 10/01/2027 a 14/01/2027 e marcar na agenda",
    });
    assert.equal(res.status, "ok");
    assert.match(res.reply, /Pousada Sol/);
    assert.match(res.reply, /Reunião de Sprint/);
    assert.match(res.reply, /Marquei/);

    // Undo removes the newly added hotel calendar event (leaving Reunião de Sprint intact)
    const undoRes = await router.handleMessage({
      id: "h-undo",
      type: "command",
      text: "desfaz isso",
      confidence: 0.96,
      speakerVerified: true,
      actorRole: "owner",
    });
    assert.equal(undoRes.status, "ok");
    assert.equal(db.listScheduledEvents("", 20).length, 1);

    // Guest mode blocked
    const gRes = await router.handleMessage({
      id: "h-guest",
      type: "command",
      text: "pesquisar hotéis em Fortaleza de 10/01/2027 a 14/01/2027",
      confidence: 0.96,
      speakerVerified: false,
      actorRole: "guest",
    });
    assert.equal(gRes.status, "denied");
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
