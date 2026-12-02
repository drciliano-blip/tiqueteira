# Prestação de contas do evento

**O que é:** documento com os números do evento para entregar a órgão público,
sócio, patrocinador ou cliente: check-ins, vendas (borderô), financeiro,
meia-entrada, cortesias e ocorrências. Só totais, sem dado pessoal de
comprador. Sai em PDF (pelo navegador) e em planilha.
**Quem usa:** dono do produtor; a plataforma, quando solicitada.
**Como chegar:** Painel → título do evento → **Prestação de contas**
(`/painel/eventos/<id>/prestacao-de-contas`). Plataforma: Admin → Produtores →
produtor → Eventos → **Prestação de contas**.
**Dados do seed:** login `ana@complexojussara.com.br`, evento Baile do Jussara 2026.

## Roteiro

1. Abrir **Prestação de contas** na página do evento.
2. Conferir o cabeçalho: evento, local, razão social, CNPJ, data de emissão e
   **código de verificação**.
3. Conferir a seção **Portaria e check-ins**.
4. Tocar em **Baixar PDF / imprimir** e escolher "Salvar como PDF".
5. Tocar em **Baixar planilha** e abrir no Excel.

## Prova

- O PDF sai em A4, só com o documento (sem menus e botões).
- A planilha abre com acentos corretos e colunas separadas.
- Admin → Auditoria mostra `prestacao_contas_emitida` com o código.

## Casos de borda

- Usuário que não é dono (administrador, operador, portaria): o botão não
  aparece e o endereço responde "não encontrado".
- Evento de outro produtor: "não encontrado".
- Nenhum nome, e-mail ou CPF de comprador no PDF ou na planilha.
- Evento sem controle de saída: pico de lotação aparece como "não medido".
- Convidados de lista e cortesias ficam na coluna "Cortesias e listas", fora
  de "Vendidos" e de "pedidos pagos".
- Evento cujo título começa com `=`: na planilha aparece como texto, não como
  fórmula.

## Teste E2E

`tests/e2e/prestacao-contas.spec.ts`
