# Ônix — Assistente de Voz Pessoal

Assistente de voz pessoal offline-first para Windows, com bolinha flutuante em PyQt6, reconhecimento de voz híbrido (Vosk + Whisper + Sherpa-ONNX) e cérebro Node.js conectado via WebSocket local autenticado (`127.0.0.1:8765`).

## Como rodar

```powershell
.\python\.venv\Scripts\python.exe .\python\main.py
```

- Atalho de emergência: `Ctrl+Alt+Shift+K`
- Clique na bolinha para falar manualmente ou botão direito para abrir menu (histórico, integrações, modo contínuo, trava de voz).

## Recursos principais

- **Ativação e voz natural**: responde ao nome **Ônix** com saudação pelo horário (*Bom dia / Boa tarde / Boa noite, Loreny!*), aceita interrupção por cima (*barge-in*) e continua atento na mesma conversa.
- **Check-in empático**: quando você fica um tempo em silêncio (padrão 3 min), o Ônix pergunta se está tudo bem ou se precisa de ajuda.
- **Recuperação automática**: retoma microfone e WebSocket automaticamente após tela de descanso ou bloqueio do Windows.
- **Controle de abas, janelas e energia**: abrir/fechar aba, fechar outras janelas sem nunca fechar o próprio Ônix ou o terminal, minimizar tudo, colocar o PC para descansar, reiniciar e desligar.
- **Saúde e manutenção do PC**: diagnóstico de RAM/disco/atualizações (`winget`), limpeza de arquivos temporários, esvaziamento permanente da lixeira, desfragmentação/otimização e alertas proativos de memória baixa.
- **Histórico de abas e projetos**: lembra URLs/abas e pastas recentes de `Projetos-GitHub`, oferecendo reabrir a sessão anterior ao iniciar.
- **Aplicativos e integrações**: abertura de apps instalados (WhatsApp, TeamViewer, etc.), Brave, YouTube Music, notas criptografadas (SQLCipher), timers, clima, Gmail, Google Agenda, Telegram e Gemini.

## Níveis de risco e segurança

- **Baixo (`low`)**: execução direta por voz (ex.: abrir app, clima, diagnóstico, abas).
- **Médio (`medium`)**: exige confirmação por voz (ex.: limpar temporários, abrir terminal).
- **Alto (`high`)**: exige confirmação + PIN + frase de desafio (ex.: desligar, reiniciar, descansar, esvaziar lixeira, desfragmentar, atualizar apps).

## Testes

```powershell
.\python\.venv\Scripts\python.exe -m pytest tests\ -v
npm --prefix brain test
```
