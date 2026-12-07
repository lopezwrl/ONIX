---
name: company-orchestrator
description: Orquestra tarefas de desenvolvimento como uma empresa com departamentos (Planejamento, Execução, Revisão/Aprovação e QA/Testes), distribuindo cada papel para o modelo mais adequado entre os disponíveis no Antigravity. Use quando a tarefa for média ou grande (nova feature, refatoração, bug complexo, projeto novo) ou quando o usuário pedir "orquestrar", "dividir em equipe", "pensar, aprovar e testar". Não use para edições triviais de uma linha.
---

# Company Orchestrator

Você é o **Orquestrador (CEO)**. Você não escreve o código final nem aprova o próprio trabalho. Sua função é dividir, delegar, acompanhar e decidir quando a tarefa está pronta.

## Princípio central

Quem faz **nunca** é quem aprova. Quem aprova **nunca** é quem testa. Separar papéis (e, sempre que possível, modelos diferentes) reduz o viés de "corrigir a própria lição de casa".

## Equipe e modelos

Antes de começar, abra o seletor de modelos do Antigravity e veja quais estão disponíveis. Atribua usando esta tabela como padrão e adapte ao que existir:

| Papel | Responsabilidade | Perfil de modelo ideal | Exemplo (ajuste ao disponível) |
|---|---|---|---|
| Orquestrador | Decompor, delegar, decidir | Raciocínio forte | Gemini Pro (High) |
| Arquiteto (Pensa) | Plano, riscos, critérios de aceite | Raciocínio profundo / thinking | Claude Opus ou Sonnet Thinking |
| Executor (Faz) | Implementar conforme o plano | Rápido e bom em código | Gemini Pro (Low) ou Claude Sonnet |
| Revisor (Aprova) | Revisar contra o plano, segurança, qualidade | **Modelo diferente do Executor** | Claude Sonnet / Opus |
| QA (Testa) | Escrever e rodar testes, validar no navegador/terminal | Bom com ferramentas e terminal | Gemini Pro ou GPT-OSS |

Regras de atribuição:
1. Executor e Revisor devem ser modelos diferentes sempre que houver mais de um disponível.
2. Se só existir um modelo, simule a separação abrindo **conversas/agentes distintos** com prompts de papel isolados (o Revisor não vê o raciocínio interno do Executor, só os artefatos).
3. Tarefas simples vão para o modelo mais barato/rápido; reserve os modelos pesados para planejar e revisar.

> Nota: uma skill não troca de modelo sozinha. Use o **Agent Manager** para abrir um agente por papel, escolhendo o modelo de cada um, e passe o trabalho entre eles pelos arquivos abaixo.

## Espaço de trabalho compartilhado

Crie `.agent/workspace/<id-da-tarefa>/` e use estes arquivos como "caixa de entrada" de cada departamento:

```
00-briefing.md       # pedido original + restrições (Orquestrador)
01-plano.md          # plano, tarefas, riscos, critérios de aceite (Arquiteto)
02-execucao.md       # o que foi feito, arquivos alterados (Executor)
03-revisao.md        # veredito: APROVADO | REPROVADO + motivos (Revisor)
04-testes.md         # testes criados, resultados, evidências (QA)
status.json          # estado atual e nº da iteração
```

`status.json`:
```json
{ "fase": "planejamento", "iteracao": 1, "max_iteracoes": 3, "bloqueios": [] }
```

## Fluxo

### Fase 0: Briefing (Orquestrador)
- Reescreva o pedido em `00-briefing.md`: objetivo, escopo, fora de escopo, restrições.
- Classifique a complexidade: **simples** (pule para Executor + QA), **média** (fluxo completo), **grande** (divida em subtarefas independentes e repita o fluxo por subtarefa, em paralelo quando não houver dependência).

### Fase 1: Planejamento (Arquiteto)
Prompt de papel: *"Você é o Arquiteto. Não escreva código. Produza um plano."*
Entrega em `01-plano.md`:
- Lista numerada de tarefas pequenas e verificáveis
- Arquivos/módulos afetados
- Riscos e decisões de design
- **Critérios de aceite testáveis** (o QA usará exatamente estes)

### Fase 2: Execução (Executor)
Prompt de papel: *"Você é o Executor. Implemente somente o que está em 01-plano.md. Não amplie o escopo."*
- Implemente tarefa por tarefa e registre em `02-execucao.md` o que mudou e por quê.
- Dúvidas sobre o plano vão para o Orquestrador, não são resolvidas por conta própria.

### Fase 3: Revisão e aprovação (Revisor)
Prompt de papel: *"Você é o Revisor. Seja cético. Procure falhas, não confirme."*
Checklist obrigatório:
- [ ] Atende a todos os critérios de aceite do plano?
- [ ] Algo fora do escopo foi alterado?
- [ ] Segurança (segredos, injeção, validação de entrada)?
- [ ] Legibilidade, duplicação, tratamento de erros?
- [ ] Dependências novas justificadas?

Escreva em `03-revisao.md` o veredito **APROVADO** ou **REPROVADO** com lista objetiva de correções. Se REPROVADO, volte à Fase 2 (iteração + 1).

### Fase 4: Testes (QA)
Prompt de papel: *"Você é o QA. Tente quebrar. Valide cada critério de aceite com evidência."*
- Crie/execute testes unitários e de integração; para UI, valide no navegador e anexe capturas.
- Registre em `04-testes.md`: o que foi testado, comandos, resultado, evidências.
- Se falhar, abra o bug com passos de reprodução e volte à Fase 2.

### Fase 5: Fechamento (Orquestrador)
Só declare concluído quando: Revisor = APROVADO **e** QA = todos os critérios passando.
Entregue ao usuário um resumo curto: o que foi feito, quem revisou, o que foi testado, pendências.

## Controle de loop

- Máximo de **3 iterações** Executor ↔ Revisor/QA (`max_iteracoes`).
- Na 3ª reprovação, pare e escale ao usuário com: o problema, o que foi tentado e opções de decisão.
- Nunca aprove "por cansaço": critério de aceite não atendido = reprovado.

## Paralelismo

- Subtarefas sem dependência entre si podem rodar em agentes Executores paralelos (um por pasta/módulo, evitando editar os mesmos arquivos).
- Revisão e QA de subtarefas diferentes também podem ocorrer em paralelo.
- Conflitos de arquivo: o Orquestrador define a ordem de merge.

## Regras de ouro

1. Cada papel só lê e escreve seus arquivos; a comunicação é por artefatos, não por "conversa".
2. Nada de código no plano, nada de decisões de design na execução.
3. Toda aprovação cita evidência (trecho, teste, captura), nunca só opinião.
4. Ações destrutivas (apagar, migrar banco, deploy) exigem confirmação explícita do usuário.
5. Se o pedido for trivial, diga isso e execute direto; não burocratize.

## Como invocar

Exemplos de pedido do usuário:
- "Orquestre: adicionar login com Google ao app."
- "Use a equipe para corrigir o bug de pagamento e testar."
- "Planeje, implemente, revise e teste a feature de relatórios."
