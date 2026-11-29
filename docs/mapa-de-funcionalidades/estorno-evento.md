# Estorno do evento inteiro por problema

**O que é:** a festa teve problema e a casa devolve a todos os compradores de
uma vez — um percentual (abatimento, ingressos continuam valendo) ou tudo
(integral, ingressos cancelados). Cada comprador recebe e-mail com o relato.
**Quem usa:** dono ou administrador do produtor.
**Como chegar:** Painel → título do evento → **Estornar compradores**
(`/painel/eventos/<id>/estorno`).
**Dados do seed:** login `ana@complexojussara.com.br`, evento Baile do Jussara 2026.

## Roteiro

1. Escolher **O que aconteceu**.
2. Escolher **Uma parte do valor** e informar o percentual, ou **Tudo**.
3. Conferir a prévia: quantidade de pedidos e valor total.
4. Escrever o **Relato aos compradores** (vai no e-mail de cada um).
5. Marcar a confirmação e tocar em **Estornar compradores**.
6. As devoluções saem em lotes pela fila (job `estorno-evento`, a cada minuto).

## Prova

- "Estorno iniciado" depois de confirmar.
- No histórico, a execução passa de **Devolvendo…** a **Concluído**, com o
  número de pedidos e o valor devolvido.
- Nenhum "pedidos não foram devolvidos".

## Casos de borda

- Duas execuções ao mesmo tempo no mesmo evento: a segunda é recusada.
- Evento cancelado: a tela explica que a devolução integral já foi feita.
- Reprocessar a fila não devolve duas vezes.
- Operador e portaria não veem o formulário.

## Teste E2E

`tests/e2e/estorno-evento.spec.ts`
