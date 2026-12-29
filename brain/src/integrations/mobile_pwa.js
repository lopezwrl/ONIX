import http from "node:http";
import os from "node:os";
import { timingSafeTokenEqual } from "../security.js";

const MOBILE_HTML = `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Ônix Mobile</title>
  <style>
    :root { --bg: #0b101b; --card: #131b2e; --accent: #00ffcb; --text: #f4f1ea; --muted: #94a3b8; }
    body { margin: 0; font-family: system-ui, sans-serif; background: var(--bg); color: var(--text); padding: 16px; }
    .card { max-width: 520px; margin: 0 auto; background: var(--card); border-radius: 16px; padding: 18px; border: 1px solid #1e293b; }
    h1 { margin: 0 0 6px; font-size: 1.35rem; display: flex; align-items: center; gap: 10px; }
    .dot { width: 12px; height: 12px; border-radius: 50%; background: var(--accent); box-shadow: 0 0 12px var(--accent); }
    p { color: var(--muted); margin: 0 0 14px; font-size: 0.92rem; }
    input, button { width: 100%; box-sizing: border-box; padding: 12px; border-radius: 10px; border: 1px solid #334155; font-size: 1rem; margin-bottom: 10px; }
    input { background: #0f172a; color: var(--text); }
    button { background: #0ea5e9; color: #041018; font-weight: 700; border: none; cursor: pointer; }
    .quick { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 10px; }
    .quick button { background: #1e293b; color: var(--text); font-weight: 500; font-size: 0.9rem; margin: 0; }
    #log { background: #070b14; border-radius: 10px; padding: 12px; min-height: 90px; white-space: pre-wrap; font-size: 0.9rem; border: 1px solid #1e293b; }
  </style>
</head>
<body>
  <main class="card">
    <h1><span class="dot"></span> Ônix Mobile</h1>
    <p>Controle pessoal no Wi-Fi local — Loreny (lopezwrl/ONIX)</p>
    <input id="token" type="password" placeholder="Token de pareamento do Ônix" />
    <div class="quick">
      <button onclick="sendCmd('que horas são')">Que horas são</button>
      <button onclick="sendCmd('últimas atualizações')">Últimas atualizações</button>
      <button onclick="sendCmd('tocar meu celular')">Tocar celular</button>
      <button onclick="sendCmd('minha agenda de hoje')">Agenda de hoje</button>
    </div>
    <input id="cmd" type="text" placeholder="Digite um comando para o Ônix..." />
    <button onclick="sendCmd()">Enviar comando</button>
    <div id="pendingBox" style="margin-bottom:10px;display:none;background:#1e293b;border-radius:10px;padding:10px;border:1px solid #38bdf8;">
      <strong style="display:block;margin-bottom:6px;">Aprovações pendentes no PC</strong>
      <div id="pendingList"></div>
    </div>
    <div id="log">Pronto. Cole seu token acima e envie um comando.</div>
  </main>
  <script>
    const tokEl = document.getElementById('token');
    tokEl.value = localStorage.getItem('onix_mobile_token') || new URLSearchParams(location.search).get('token') || '';
    tokEl.addEventListener('change', () => { localStorage.setItem('onix_mobile_token', tokEl.value.trim()); refreshPending(); });
    async function refreshPending() {
      const token = tokEl.value.trim();
      if (!token) return;
      try {
        const res = await fetch('/api/pending', { headers: { 'X-Mobile-Token': token } });
        if (!res.ok) return;
        const data = await res.json();
        const box = document.getElementById('pendingBox');
        const list = document.getElementById('pendingList');
        const items = Array.isArray(data.pending) ? data.pending : [];
        if (!items.length) { box.style.display = 'none'; list.innerHTML = ''; return; }
        box.style.display = 'block';
        list.innerHTML = '';
        for (const item of items) {
          const row = document.createElement('div');
          row.style.marginBottom = '8px';
          const txt = document.createElement('div');
          txt.textContent = item.actionSummary + ' (' + item.risk + ')';
          txt.style.marginBottom = '4px';
          const okBtn = document.createElement('button');
          okBtn.textContent = 'Aprovar no celular';
          okBtn.style.background = '#22c55e';
          okBtn.onclick = () => approvePending(item, true);
          const noBtn = document.createElement('button');
          noBtn.textContent = 'Recusar';
          noBtn.style.background = '#ef4444';
          noBtn.style.color = '#fff';
          noBtn.onclick = () => approvePending(item, false);
          row.append(txt, okBtn, noBtn);
          list.appendChild(row);
        }
      } catch {}
    }
    async function approvePending(item, approved) {
      const token = tokEl.value.trim();
      let challengeAnswer = '';
      if (approved && item.challengePhrase) {
        const ans = prompt('Digite exatamente a frase-desafio: ' + item.challengePhrase);
        if (ans === null) return;
        challengeAnswer = ans;
      }
      const res = await fetch('/api/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Mobile-Token': token },
        body: JSON.stringify({ requestId: item.requestId, approved, challengeAnswer })
      });
      const data = await res.json();
      document.getElementById('log').textContent = data.reply || JSON.stringify(data);
      refreshPending();
    }
    setInterval(refreshPending, 3000);
    refreshPending();
    async function sendCmd(preset) {
      const token = tokEl.value.trim();
      localStorage.setItem('onix_mobile_token', token);
      const text = preset || document.getElementById('cmd').value.trim();
      if (!text) return;
      const log = document.getElementById('log');
      log.textContent = 'Enviando...';
      try {
        const res = await fetch('/api/command', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Mobile-Token': token },
          body: JSON.stringify({ text })
        });
        const data = await res.json();
        if (data.status === 'needs_confirmation') {
          const ok = confirm(data.reply);
          const cRes = await fetch('/api/confirm', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Mobile-Token': token },
            body: JSON.stringify({ requestId: data.requestId, confirmed: ok })
          });
          const cData = await cRes.json();
          log.textContent = cData.reply || JSON.stringify(cData);
          return;
        }
        if (data.status === 'needs_pin') {
          const pin = prompt(data.actionSummary + ' — Informe seu PIN:');
          if (pin === null) return;
          let challengeAnswer = '';
          if (data.challengePhrase) {
            const ans = prompt('Digite exatamente a frase-desafio: ' + data.challengePhrase);
            if (ans === null) return;
            challengeAnswer = ans;
          }
          const pRes = await fetch('/api/pin', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Mobile-Token': token },
            body: JSON.stringify({ requestId: data.requestId, pin, challengeAnswer })
          });
          const pData = await pRes.json();
          log.textContent = pData.reply || JSON.stringify(pData);
          return;
        }
        log.textContent = data.reply || JSON.stringify(data);
      } catch (e) {
        log.textContent = 'Erro de conexão: ' + e.message;
      }
    }
  </script>
</body>
</html>`;

export function getLanAddresses() {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const list of Object.values(nets)) {
    for (const iface of list || []) {
      if (iface.family === "IPv4" && !iface.internal) ips.push(iface.address);
    }
  }
  return ips;
}

/**
 * Optional local Wi-Fi PWA HTTP bridge protected by X-Mobile-Token.
 */
export class MobilePwaServer {
  constructor({ host = "127.0.0.1", port = 8788, token, router }) {
    this.host = host;
    this.port = port;
    this.token = token;
    this.router = router;
    this._server = null;
  }

  async start() {
    if (!this.token || this.token.length < 12) {
      throw new Error("MOBILE_PWA_TOKEN ausente ou muito curto.");
    }
    this._server = http.createServer((req, res) => this._handleHttp(req, res));
    const tryListen = (targetPort) =>
      new Promise((resolve, reject) => {
        const onErr = (err) => {
          this._server?.off("listening", onOk);
          reject(err);
        };
        const onOk = () => {
          this._server?.off("error", onErr);
          resolve();
        };
        this._server.once("error", onErr);
        this._server.once("listening", onOk);
        this._server.listen(targetPort, this.host);
      });

    try {
      await tryListen(this.port);
    } catch (err) {
      if (err?.code === "EADDRINUSE" && this.port !== 0) {
        await tryListen(0);
      } else {
        throw err;
      }
    }
    this.port = this._server.address().port;
    return { host: this.host, port: this.port, lanIps: getLanAddresses() };
  }

  async close() {
    if (!this._server) return;
    await new Promise((resolve) => this._server.close(resolve));
    this._server = null;
  }

  async _readJson(req) {
    const chunks = [];
    let total = 0;
    for await (const c of req) {
      total += c.length;
      if (total > 32768) throw new Error("Payload muito grande");
      chunks.push(c);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  }

  async _handleHttp(req, res) {
    const urlPath = (req.url || "/").split("?")[0];
    if (req.method === "GET" && urlPath === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(MOBILE_HTML);
      return;
    }

    const token = req.headers["x-mobile-token"];
    if (!timingSafeTokenEqual(token, this.token)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "denied", reply: "Token mobile inválido." }));
      return;
    }

    if (req.method === "GET" && urlPath === "/api/pending") {
      const resp = await this.router.handleMessage({
        id: `pwa-pending-${Date.now()}`,
        type: "pending_list",
      });
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(resp));
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "error", reply: "Rota não encontrada." }));
      return;
    }

    try {
      const body = await this._readJson(req);
      let resp;
      if (urlPath === "/api/command") {
        resp = await this.router.handleMessage({
          id: `pwa-${Date.now()}`,
          type: "command",
          text: String(body.text || ""),
          confidence: 1.0,
          speakerVerified: true,
          speakerScore: 1.0,
        });
      } else if (urlPath === "/api/confirm") {
        resp = await this.router.handleMessage({
          id: `pwa-${Date.now()}`,
          type: "confirm",
          requestId: body.requestId,
          confirmed: Boolean(body.confirmed),
        });
      } else if (urlPath === "/api/approve") {
        const hasPin = body.pin !== undefined && body.pin !== null && String(body.pin).trim() !== "";
        const pinOk = hasPin
          ? typeof this.router.verifyRemotePin === "function"
            ? this.router.verifyRemotePin(String(body.pin))
            : false
          : undefined;
        resp = await this.router.handleMessage({
          id: `pwa-${Date.now()}`,
          type: "mobile_approve",
          requestId: body.requestId,
          approved: Boolean(body.approved),
          via: "mobile_pwa",
          pinOk,
          challengeAnswer: String(body.challengeAnswer || ""),
        });
      } else if (urlPath === "/api/pin") {
        const pinOk =
          typeof this.router.verifyRemotePin === "function"
            ? this.router.verifyRemotePin(String(body.pin || ""))
            : false;
        resp = await this.router.handleMessage({
          id: `pwa-${Date.now()}`,
          type: "pin_verify",
          requestId: body.requestId,
          confirmed: true,
          pinOk,
          challengeAnswer: String(body.challengeAnswer || ""),
        });
      } else {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "error", reply: "Rota desconhecida." }));
        return;
      }

      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(resp));
    } catch (err) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "error", reply: err.message }));
    }
  }
}
