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
- **Parada de Emergência (corta tudo na hora)**:
  - **Atalho global**: `Ctrl+Alt+Shift+K`
  - **Frases de voz**: `"para tudo"`, `"pare tudo"`, `"silêncio total"`, `"cancelar tudo"`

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
