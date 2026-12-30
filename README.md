# Ônix — Assistente Pessoal por Voz e Visão

O **Ônix** é um assistente pessoal multiplataforma (Windows, macOS e Linux) com interface em bolinha flutuante (PyQt6), reconhecimento de voz híbrido (Vosk, Whisper e Sherpa-ONNX), voz bidirecional com **Gemini Live**, automação web com **Playwright**, visão computacional de tela com **Gemini Computer Use**, cérebro local em **Node.js** e um sistema modular de **skills** com guarda-corpos de segurança.

---

## Visão Geral da Arquitetura

O Ônix é dividido em camadas bem definidas que conversam localmente:

- **Interface e Voz (`python/ui/`, `python/audio/`, `python/stt/`)**: bolinha flutuante PyQt6, captura de microfone, detecção de palavra de ativação (*wake word*), transcrição local e síntese de voz (Piper TTS).
- **Cérebro Node.js (`brain/`)**: servidor WebSocket autenticado em `127.0.0.1:8765` com banco criptografado SQLCipher (`better-sqlite3-multiple-ciphers`), validação de schema (`ajv`) e integrações opcionais (Agenda, Telegram, E-mail, Mobile PWA).
- **IA Multimodal (`python/ai/`)**:
  - `gemini_live.py`: sessão de áudio *full-duplex* com *barge-in* (você pode interromper enquanto ele fala).
  - `computer_use.py`: loop visual captura de tela → Gemini → ação (clique, digitação, rolagem, navegação) com corte automático de screenshots antigos.
- **Automação de SO e Navegador (`python/os_layer/`, `python/browser/`)**:
  - `OSAdapter` com implementações nativas para Windows (`os_windows.py`), macOS (`os_mac.py`) e Linux (`os_linux.py`).
  - `PlaywrightBrowserController`: controla abas, URLs `http://`/`https://`, pesquisas e leitura segura de páginas.
- **Skills Modulares (`python/skills/`)**: plugins independentes descobertos automaticamente pelo `SkillRegistry` e executados em sequência pelo `MultiStepRunner`.
- **Segurança e Guarda-Corpos (`python/security/guardrails.py`)**: classifica ações (`safe`, `sensitive`, `forbidden`), isola dados externos contra *prompt injection*, protege janelas críticas, audita tudo em JSONL e garante parada de emergência imediata.

---

## Instalação em 1 Comando

### Pré-requisitos
- **Python 3.11 ou 3.12** (no Windows, marque *"Add Python to PATH"* durante a instalação)
- **Node.js 20+ LTS** e `npm`

### Windows
Na pasta raiz do projeto (`ONIX`), execute:
```powershell
install.bat
```

### macOS e Linux
Na pasta raiz do projeto (`ONIX`), dê permissão (se necessário) e execute:
```bash
chmod +x install.sh
./install.sh
```

O instalador executa automaticamente os 5 passos:
1. Cria o ambiente virtual em `python/.venv`.
2. Instala as dependências Python de `requirements.txt`.
3. Baixa o navegador Chromium usado pelo Playwright.
4. Instala as dependências Node.js em `brain/`.
5. Cria `.env` a partir de `.env.example` (preservando se já existir) e roda o `doctor.py`.

---

## Configuração da Chave Gemini (`.env` ou Cofre)

1. Gere uma chave gratuita ou paga no Google AI Studio: https://aistudio.google.com/apikey
2. Se o instalador ainda não criou o `.env`, copie o modelo:
   ```powershell
   copy .env.example .env
   ```
   *(No macOS/Linux: `cp .env.example .env`)*
3. Abra o arquivo `.env` na raiz e preencha:
   ```env
   GEMINI_API_KEY=sua_chave_aqui
   ```
   > **Alternativa mais segura:** em vez de deixar a chave em texto no `.env`, você pode salvá-la no cofre do sistema operacional executando:
   > ```powershell
   > .\python\.venv\Scripts\python.exe scripts\set_secret.py gemini
   > ```
   > Nunca envie o arquivo `.env` para o Git.

---

## Permissões por Sistema Operacional

### macOS
Para que o Ônix veja a tela, controle janelas e use o atalho global, autorize o terminal (ou Python/IDE) em **Ajustes do Sistema → Privacidade e Segurança**:
- **Microfone**: para comandos de voz.
- **Gravação de Tela (*Screen Recording*)**: para o *Computer Use* enxergar a tela.
- **Acessibilidade (*Accessibility*)**: para atalhos globais e controle de janelas/mouse/teclado.

### Linux
- Execute o Ônix dentro de uma **sessão gráfica ativa** (`DISPLAY` no X11 ou `WAYLAND_DISPLAY` no Wayland).
- Garanta serviço de áudio ativo (**PulseAudio**, **PipeWire** ou **ALSA**) com microfone e saída configurados.
- Para controle de janelas/atalhos em X11, ferramentas como `wmctrl` ou `xdotool` facilitam o gerenciamento nativo.

---

## Diagnóstico do Ambiente (`doctor.py`)

Sempre que quiser conferir se Python, Node.js, dependências, chave Gemini, microfone, tela e Playwright estão funcionando:

**Windows:**
```powershell
.\python\.venv\Scripts\python.exe doctor.py
```

**macOS / Linux:**
```bash
./python/.venv/bin/python doctor.py
```

### Flags úteis do `doctor.py`
| Flag | Para que serve |
| :--- | :--- |
| `--quick` | Modo rápido: pula testes lentos (rede, chamada online à API e inicialização do navegador). |
| `--no-network` | Não faz testes de internet nem validação online da `GEMINI_API_KEY`. |
| `--json` | Imprime o relatório completo estruturado em JSON (ideal para automações). |

Você também pode rodar o diagnóstico direto pelo entrypoint principal com `--doctor`:
```powershell
.\python\.venv\Scripts\python.exe .\python\main.py --doctor --quick
```
O relatório detalhado fica salvo em `logs/doctor.log`.

---

## Como Rodar o Ônix

**Windows:**
```powershell
.\python\.venv\Scripts\python.exe .\python\main.py
```

**macOS / Linux:**
```bash
./python/.venv/bin/python python/main.py
```

### Interação, Comandos de Voz e Atalhos
- **Ativação por voz**: fale **"Ônix"** (ou `"computador"` / `"assistente"`).
- **Clique na bolinha**: inicia escuta manual imediata; **botão direito** abre o menu (histórico, integrações, modo contínuo, trava de voz).
- **Pedidos compostos (multi-etapa)**: o `MultiStepRunner` executa sequências em cadeia com verificação de segurança a cada passo, por exemplo:
  - *"Abre o YouTube, procura lo-fi e coloca para tocar"*
  - *"Abre o YouTube Music, pesquisa jazz e coloca para tocar"*
  - *"Abre o bloco de notas e me diga as horas"*
- **Parada de Emergência (corta tudo na hora — Fase 0)**:
  - **Atalho global**: `Ctrl+Alt+Shift+K`
  - **Frases de voz**: `"para"` / `"pare"` (isoladas ou após `"Ônix"`, sem falso-positivo em frases comuns), `"para tudo"`, `"pare tudo"`, `"silêncio total"`, `"cancelar tudo"`
  - **Registro de ações e suíte de 20 comandos**: consulte [`docs/TEST_COMMANDS_20.md`](docs/TEST_COMMANDS_20.md) para a lista de 20 comandos de teste com resultado esperado (validada por `tests/test_phase0_safety_base.py` e `brain/tests/phase0_golden_20.test.js`).

---

## Memória Pessoal Criptografada (Fase 1)

O Ônix armazena memórias pessoais localmente no banco **SQLCipher** (`data/assistant.db`, fora do Git), separadas em 4 categorias: **preferências**, **rotina**, **projetos** e **pessoas**.

### Comandos suportados (100% locais)
- **Salvar memória**:
  - *"Ônix, lembra disso: eu prefiro café sem açúcar"*
  - *"Ônix, lembra que meu projeto principal é o ONIX"*
  - Ou em dois passos: fale *"Ônix, lembra disso"* e, quando ele perguntar, diga o que quer guardar.
- **Consultar o que ele sabe**:
  - *"Ônix, o que você sabe sobre mim?"*
  - *"Ônix, o que você sabe sobre meus projetos?"* / *"sobre minha rotina?"*
- **Esquecer memória**:
  - *"Ônix, esquece isso"* (apaga a última memória salva/consultada na sessão)
  - *"Ônix, esquece que eu prefiro café sem açúcar"* (remove por assunto)
  - *"Ônix, esquece tudo sobre mim"* (pede confirmação explícita antes de apagar tudo)

### Privacidade: o que é enviado ao Gemini
- **Nunca salvo na memória comum:** textos com padrão de senha, PIN, chave de API, token ou cartão são recusados (use o cofre do sistema).
- **Filtro por relevância:** antes de chamar a API do Gemini, o `memory_retriever.js` seleciona **apenas** as memórias ligadas ao pedido atual (padrão: no máximo 4 itens e 420 caracteres em `config/default.json`). Perguntas neutras (ex.: *"que horas são?"* ou *"o que é fotossíntese?"*) enviam **0 memórias**.
- **Auditoria de saída:** toda chamada ao Gemini registra em `data/egress_log.jsonl` quantas memórias e de quais categorias foram enviadas (`memoriesSent=...`).
- **Limite da API (HTTP 429):** quando o Gemini retorna erro 429, o Ônix respeita o cabeçalho `Retry-After` (ou aplica espera exponencial com nova tentativa), tenta modelo alternativo e, se a cota continuar esgotada, informa claramente por voz/chat para aguardar alguns segundos ou usar comandos locais.

---

## Reconhecimento do Dono, Modo Visitante e Aprovação no Celular (Fase 2)

- **Identificação por voz (Sherpa-ONNX `2.0.3`, licença Apache-2.0):**
  - Roda 100% local em CPU (Windows, macOS e Linux) com o modelo ONNX `3dspeaker_eres2net`.
  - Guarda centróide + amostras individuais criptografados em **AES-GCM** em `data/voiceprint.enc` (fora do Git; chave no cofre do SO) e rejeita áudios curtos ou silenciosos.
  - Para cadastrar sua voz e PIN: `.\python\.venv\Scripts\python.exe scripts\enroll_voice.py` (ou `./python/.venv/bin/python scripts/enroll_voice.py` no macOS/Linux) e ative a trava de voz no menu da bolinha ou com `"enforce_verification": true` em `config/default.json`.
- **Reconhecimento facial opcional (OpenCV Zoo — YuNet + SFace, licenças MIT/Apache-2.0):**
  - Desativado por padrão (`face_id.enabled: false` em `config/default.json`). Se ativado (com `opencv-python` e os modelos `.onnx` em `models/face/`), serve como alternativa local quando a voz estiver alterada/com ruído.
  - Embeddings faciais ficam apenas em `data/faceprint.enc` (AES-GCM, fora do Git). Nenhuma foto ou embedding de voz/rosto é enviada ao Gemini.
- **Modo Visitante (`guest_mode_on_unrecognized: true`):**
  - Quando a trava está ativa e quem fala não é reconhecido, o Ônix entra em **modo visitante**: responde perguntas gerais, horas, cálculos, clima e curiosidades, mas **bloqueia** memória pessoal, e-mail, agenda, arquivos, pastas, apps e ações do sistema.
  - **O que vai ao Gemini no modo visitante:** apenas a pergunta atual e plugins públicos — **0 memórias**, **0 eventos da agenda** e **0 histórico do dono** (`role=guest, memoriesSent=0` em `data/egress_log.jsonl`).
- **Ações sensíveis — PIN ou confirmação no celular:**
  - Ações de risco alto exigem confirmação por voz seguida de **PIN local** ou **aprovação no celular** via Ônix Mobile (`GET /api/pending` e `POST /api/approve` protegidos por `X-Mobile-Token`). Se você aprovar pelo celular, o PC reconhece a aprovação automaticamente.

---

## Proatividade Controlada (Fase 3)

Configurada na seção `"proactivity"` de `config/default.json` e controlável por voz (apenas pelo dono):

- **Perguntar quando faltar informação:** comandos incompletos como *"marcar timer"*, *"marcar compromisso"*, *"enviar e-mail"*, *"mandar mensagem"* ou *"anotar"* fazem o Ônix perguntar o que falta (`status: "needs_info"`) e manter a escuta aberta; dizer *"cancelar"* aborta sem executar nada.
- **Avisos de compromissos:** verifica compromissos locais (SQLCipher) e da Google Agenda (se conectada) e avisa automaticamente com antecedência configurável (`event_reminder_lead_minutes: 15`), uma única vez por evento.
- **Resumo diário automático:** dispara 1x por dia na janela de `daily_summary_time` (padrão `08:30`), reaproveitando o resumo de agenda, notas locais e e-mails.
- **Horário de silêncio e limite de interrupções:** nenhuma interrupção proativa dispara dentro do `quiet_hours` (padrão `22:00` às `07:30`), durante o cooldown (`min_cooldown_minutes: 15`) ou acima dos limites (`max_interruptions_per_hour: 2`, `max_interruptions_per_day: 6`).
- **Opção de desligar e comandos locais:**
  - *"Ônix, desligar proatividade"* / *"ligar proatividade"*
  - *"Ônix, horário de silêncio das 22 às 7"*
  - *"Ônix, resumo diário às 9 horas"* / *"desligar resumo diário"*
  - *"Ônix, limite de 4 interrupções por dia"*
  - *"Ônix, status da proatividade"*
- **Privacidade:** lembretes de eventos locais rodam 100% offline. Se o resumo diário automático usar o Gemini para polir a fala, apenas o resumo do dia (agenda, notas e até 5 assuntos de e-mail) é enviado e registrado em `data/egress_log.jsonl`.

---

## Autonomia, Desfazer e Registro de Ações (Fase 4)

Integrado ao `python/security/guardrails.py` (Python) e espelhado no cérebro Node.js (`brain/src/autonomy_policy.js`, `brain/src/undo_manager.js` e tabela `action_journal` no SQLCipher):

- **4 níveis de autonomia** configuráveis em `config/default.json` (seção `"autonomy"`):
  - **`livre`**: executa diretamente e registra no diário de ações.
  - **`avisa`**: executa, emite aviso transparente (`on_notify` / `autonomyNotice`) e registra no diário.
  - **`confirma`**: exige confirmação explícita antes de executar (e PIN/celular nas ações de alto risco).
  - **`nunca`**: bloqueia sempre e registra como `blocked`.
- **Proteção inalterável:** você pode endurecer qualquer ação segura (ex.: colocar `open_app` em `confirma` ou `weather` em `nunca`), mas **nunca** enfraquecer ações proibidas (sempre `nunca`) nem rebaixar ações sensíveis abaixo de `confirma`.
- **Desfazer e registro de ações (100% locais; bloqueados no modo visitante):**
  - *"Ônix, desfaz isso"* / *"desfazer"*: desfaz a última ação reversível (memória salva/esquecida, nota criada, timer, alternância de proatividade, evento local ou arquivo `.txt` criado).
  - *"Ônix, o que você fez?"* / *"registro de ações"*: lista as últimas ações com nível de autonomia e status (`ok`, `blocked`, `desfeita`).
  - *"Ônix, nível de autonomia"* / *"autonomia de notes em confirma"*: consulta ou endurece o nível de autonomia por voz.
- **Privacidade:** o diário de ações (`action_journal` em SQLCipher e `logs/actions_audit.jsonl` com redação de segredos) permanece 100% local e fora do Git — nada desse registro é enviado ao Gemini.

---

## Extras: Modo Offline, Histórico, Backup Criptografado e Telegram (Fase 6)

- **Modo offline explícito (`privacy.offline_only` em `config/default.json`):**
  - Comandos locais do dono: *"Ônix, ativar modo offline"*, *"desativar modo offline"*, *"status do modo offline"*.
  - Quando ativo, zera chamadas ao Gemini (tanto para dono quanto visitante), mantendo comandos básicos locais (horas, calculadora, memória, notas, documentos, timers) + Vosk/Whisper/Piper funcionando 100% offline.
- **Tela de histórico aprimorada (`python/ui/history_dialog.py`):**
  - Acessível no menu da bolinha (*Gestão → Ver histórico*), com duas abas (**Comandos** e **Registro de Ações**), campo de busca/filtro em tempo real e botão **"Desfazer última ação"**.
- **Backup criptografado da memória (`brain/src/memory_backup.js`):**
  - Exporta e restaura memórias pessoais e eventos em arquivo `.onixbak` criptografado com **AES-256-GCM + scrypt** salvo em `data/backups/` (fora do Git).
  - Comandos do dono (bloqueados no modo visitante): *"Ônix, fazer backup da memória"*, *"listar backups"*.
- **Telegram travado no ID do dono (`brain/src/integrations/telegram_bot.js`):**
  - Aceita e responde **apenas** ao `TELEGRAM_ALLOWED_CHAT_ID` configurado (bloqueia entrada e saída para qualquer outro chat, registra tentativa na auditoria e aplica limite de taxa por minuto).
- **Autonomia multi-etapa nativa (Camada A):**
  - `web_research` (`brain/plugins/web_research.js`): abre aba no Brave/navegador padrão (`shell: false`) e retorna o resumo sanitizado no chat/voz assim que terminar (ex.: *"Ônix, abra uma aba no Brave, pesquise sobre fotossíntese e me mostre o resultado"*).
  - `media_collector` (`brain/plugins/media_collector.js`): cria pasta em diretório seguro do usuário (`Desktop`, `Imagens`, `Downloads`, `Documentos`) e baixa imagens `https://` validando estritamente `Content-Type: image/*` (nunca executáveis), com autonomia `avisa` e suporte completo a `"desfaz isso"` (ex.: *"Ônix, faça uma pasta chamada paisagens e baixe 4 fotos"*).
  - `background_jobs` (`brain/plugins/background_jobs.js` + `brain/src/background_tasks.js`): executa pesquisas, downloads e análises **em segundo plano** sem roubar foco do navegador/mouse (*"em segundo plano pesquise sobre X"*, *"o que você está fazendo?"*, *"cancelar tarefas"*) e notifica ao concluir.
  - `project_analyst` (`brain/plugins/project_analyst.js`): analisa projetos locais (stack, `git status`, últimos commits e sugestões técnicas, somente leitura e ignorando `.env`/segredos).

---

## Como Adicionar Novas Skills (`python/skills/`)

As skills ficam em `python/skills/`. O `SkillRegistry` descobre automaticamente qualquer arquivo `*.py` novo na pasta (ignorando `__init__.py`, `base.py` e `runner.py`) — **você não precisa editar nenhum arquivo central**.

Crie, por exemplo, `python/skills/minha_skill.py` (15 linhas):

```python
from python.skills.base import Skill, SkillContext, SkillResult


class SaudacaoSkill(Skill):
    name = "saudacao"
    description = "Responde com uma saudação personalizada."
    phrases = ("dizer ola", "cumprimentar")
    risk = "safe"

    def execute(self, args: dict, ctx: SkillContext) -> SkillResult:
        nome = args.get("nome", "visitante")
        return SkillResult(ok=True, message=f"Olá, {nome}! Tudo pronto por aqui.")
```

### Skills incluídas de fábrica
- `app_control.py`: abre/fecha aplicativos e pastas via `OSAdapter`.
- `window_management.py`: minimiza, maximiza, restaura, alterna, mostra área de trabalho, lista e fecha janelas.
- `browser_nav.py`: abre URLs, faz buscas, lista/troca/abre/fecha abas e lê páginas via Playwright.
- `media_youtube.py`: abre YouTube/YouTube Music, pesquisa e inicia reprodução.
- `screen_vision.py`: delega tarefas visuais na tela ao `ComputerUseAgent`.
- `system_info.py`: informa data/hora atual e resumo do sistema via `OSAdapter`.
- `calendar_skill.py` (**Fase 5A — Agenda**): consulta, cria e cancela compromissos na Google Agenda ou na agenda local criptografada (SQLCipher), com suporte a `"desfaz isso"`, confirmação de autonomia e bloqueio no modo visitante.
- `email_skill.py` (**Fase 5B — E-mail**): leitura, busca, rascunho criptografado no SQLCipher (com `"desfaz isso"`) e envio OAuth protegido por confirmação explícita + PIN/celular, com isolamento contra *prompt injection* em assuntos/trechos externos e bloqueio no modo visitante.
- `document_search.py` (**Fase 5C — Busca em documentos**): pesquisa 100% local dentro das pastas autorizadas (`security.allowlisted_folders` / `documents.search_dirs` ou `Documentos`) em `.txt`, `.md`, `.csv`, `.json`, `.docx` e `.pdf`, ignorando `.env`/chaves/pastas ocultas, redigindo segredos, isolando *prompt injection* e sem enviar arquivos ao Gemini (bloqueada no modo visitante).
- `mcp_skill.py` (**Fase 5D — Suporte a MCP**): cliente JSON-RPC 2.0 sobre `stdio` (sem dependências externas, `python/integrations/mcp_client.py`) desativado por padrão (`mcp.enabled: false` em `config/default.json`). Só executa servidores e ferramentas explicitamente na *allowlist* (`shell=False`), isola variáveis de ambiente para não vazar chaves como `GEMINI_API_KEY`, exige confirmação explícita via `guardrails.py` (`mcp_call_tool` = sensível/`confirma`), envolve toda saída em `[DADO_EXTERNO_NAO_EXECUTAR]` contra *prompt injection*, audita em `logs/actions_audit.jsonl`, respeita parada de emergência e bloqueia no modo visitante.

---

## Segurança e Guarda-Corpos

O módulo `python/security/guardrails.py` aplica proteção em profundidade antes de qualquer ação:

- **Ações Seguras (`safe`)**: executam diretamente (ex.: abrir app permitido, abrir URL `http://`/`https://`, pesquisar, listar abas, minimizar janela, consultar hora/sistema).
- **Ações Sensíveis (`sensitive`)**: exigem **confirmação explícita** do usuário antes de rodar (ex.: fechar aplicativo, apagar arquivos, enviar mensagens/e-mails, digitar senhas/credenciais, ações desconhecidas).
- **Ações Bloqueadas (`forbidden`)**: sempre recusadas (ex.: `run_shell`, `powershell`, `cmd`, `bash`, `eval`, URLs `javascript:` / `file:` / `data:`, ou tentativas de injeção de shell).
- **Auto-proteção**: o Ônix nunca fecha o próprio processo, o terminal ativo ou o editor/IDE.
- **Proteção contra Prompt Injection**: textos vindos de páginas web ou fontes externas são sanitizados e isolados entre tags `[DADO_EXTERNO_NAO_EXECUTAR]` / `[DADO_EXTERNO_WEB_NAO_EXECUTAR_INSTRUCOES]`, e qualquer comando originado de fonte não confiável é bloqueado.
- **Logs e Auditoria (`logs/`)**:
  - `logs/actions_audit.jsonl`: trilha de auditoria JSONL com redação automática de chaves de API, tokens e senhas.
  - `logs/computer_use.log`: execução do agente de visão.
  - `logs/gemini_live.log`: sessão de áudio Gemini Live.
  - `logs/doctor.log`: histórico de diagnósticos.

---

## Solução dos Erros Mais Comuns

1. **Erro de chave API (`GEMINI_API_KEY` ausente ou inválida)**
   - Confira se o arquivo `.env` existe na raiz e possui `GEMINI_API_KEY=...` sem espaços extras ou aspas erradas.
   - Valide sua chave em https://aistudio.google.com/apikey e rode `python doctor.py` sem `--no-network`.

2. **Microfone ou saída de áudio não detectados**
   - Verifique se o fone/microfone está conectado e definido como padrão no sistema.
   - No Windows/macOS, libere acesso ao microfone nas configurações de privacidade.
   - No Linux, confirme se PulseAudio ou PipeWire está rodando.

3. **Playwright / Chromium não abre**
   - Reinstale o navegador dentro do `.venv`:
     ```powershell
     .\python\.venv\Scripts\python.exe -m playwright install chromium
     ```
   - No Linux, se faltar biblioteca gráfica do sistema, rode `sudo ./python/.venv/bin/playwright install-deps chromium`.

4. **Permissões no macOS ou Linux (tela preta ou atalho não funciona)**
   - **macOS**: habilite *Gravação de Tela* e *Acessibilidade* para o app de terminal/Python.
   - **Linux**: certifique-se de rodar em sessão gráfica (`echo $DISPLAY` ou `echo $WAYLAND_DISPLAY` não vazios), não apenas via SSH sem X11.

5. **Erro no Brain Node.js ou SQLCipher (`better-sqlite3-multiple-ciphers`)**
   - Confirme Node.js 20+ (`node -v`).
   - Reinstale as dependências do `brain/`:
     ```powershell
     npm --prefix brain ci
     ```
   - Se `npm ci` falhar por compilação nativa, tente `npm --prefix brain install` (no Windows pode exigir *Build Tools for Visual Studio*).

6. **Áudio cortando no viva-voz ou troca de voz**
   - Mantenha `integrations.gemini_live.enabled: false` em `config/default.json` para usar o pipeline local (Silero VAD + Whisper + voz masculina Piper) com anti-eco de 300 ms.
   - Se ativar o `gemini_live`, `voice_name` padrão é `"Charon"` (masculina) e `mic_tail_delay_sec: 0.35`.

7. **Erro ao criar repositório GitHub via voz (`gh` CLI)**
   - Instale o GitHub CLI (`cli/cli`) e autentique uma vez com `gh auth login`.

---

## Como Rodar os Testes

**Testes Python (`pytest`):**
```powershell
.\python\.venv\Scripts\python.exe -m pytest tests\ -v
```
*(No macOS/Linux: `./python/.venv/bin/python -m pytest tests/ -v`)*

**Testes do Cérebro Node.js:**
```powershell
npm --prefix brain test
```
