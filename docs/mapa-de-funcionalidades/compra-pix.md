# Compra Pix completa

**O que é:** o comprador escolhe ingressos, informa os dados, paga por Pix e
recebe o ingresso com QR.
**Quem usa:** o público final, quase sempre no celular.
**Como chegar:** `/complexo-jussara/e/baile-do-jussara-2026`
**Dados do seed:** evento Baile do Jussara 2026, lotes à venda.

## Roteiro

1. Abrir a página do evento.
2. Tocar em **Adicionar um <lote>** no primeiro lote à venda.
3. Tocar em **Comprar**. Abre `/checkout/<id do pedido>` com contagem
   regressiva para concluir (Pix: `TTL_RESERVA_SEGUNDOS` em `src/domain/inventory.ts`).
4. Preencher **Nome completo**, **E-mail** e **CPF** (um CPF válido de
   teste, como `529.982.247-25`). Repetindo a compra com o mesmo CPF, ela
   esbarra no limite por CPF do lote — use outro CPF válido, como o teste
   automatizado faz.
5. Tocar em **Pagar com Pix**. Aparece o QR e "Aguardando o pagamento".
6. Tocar em **Simular pagamento** (só existe com a PSP falsa).

## Prova

- Título **Pagamento confirmado**.
- "1 ingresso emitido e enviados para <e-mail>", com o código do ingresso.
- Recarregar a página **antes** do passo 6 não muda nada: o pedido continua
  aguardando. Só o webhook muda o status.

## Casos de borda

- Sem `PAYMENT_OPERATOR_RECIPIENT_ID` no ambiente, o passo 5 mostra "Este
  produtor ainda não pode receber pagamentos". O `pnpm doutor` acusa antes.
- Reserva vencida: "A reserva expirou".
- CPF inválido: o formulário recusa.
- Resumo do pedido em centavos corretos: R$ 100,00 + R$ 10,00 de taxa =
  R$ 110,00 no 2º lote inteira do seed.

## Teste E2E

`tests/e2e/compra-pix.spec.ts` — cobre o roteiro e a prova. Os casos de
borda acima ainda não têm teste de ponta a ponta.
