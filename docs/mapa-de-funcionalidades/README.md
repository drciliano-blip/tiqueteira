# Mapa de funcionalidades

Um arquivo por funcionalidade, do ponto de vista de quem usa: o que é, como
chegar, como conduzir no navegador e o que conta como prova. **É a fonte de
verificação da YourTicket**: para provar que uma mudança funciona, ou que
nada quebrou, siga o arquivo da funcionalidade com a skill
`verificar-yourticket`.

Estes arquivos ensinam a **usar** a funcionalidade, não como ela foi
construída. Para entender a implementação, leia o código, que muda mais
rápido que qualquer documento.

## Pré-condições padrão

Valem para todos os arquivos, salvo quando um deles disser o contrário:

- `pnpm doutor` sem FALHA.
- Banco com o seed (`pnpm db:seed`): tenants `complexo-jussara` e
  `fabrique`, evento `baile-do-jussara-2026` à venda.
- PSP falsa (`PAYMENT_PROVIDER=fake`) e `APP_ENV=development` (ou `staging`),
  as duas escritas: só assim aparece o botão **Simular pagamento**.
- Logins do seed: `admin@yourticket.local`, `ana@complexojussara.com.br`
  (produtor A), `bruno@fabrique.com.br` (produtor B),
  `portaria@complexojussara.com.br`; senha de desenvolvimento
  `yourticket-dev-123`.

Fluxo que depende de PSP real, e-mail real, certificado de domínio ou
aparelho físico: pule e registre na prova que pulou.

## Modelo de arquivo

```
# <Nome da funcionalidade>
O que é · Quem usa · Como chegar (URL) · Dados do seed
## Roteiro         passos numerados, como o usuário faz
## Prova           o que precisa aparecer na tela
## Casos de borda  o que também deve ser conferido
## Teste E2E       arquivo em tests/e2e/ que cobre o roteiro
```

## Índice

| Funcionalidade | Arquivo | Teste E2E |
| --- | --- | --- |
| Compra Pix completa | [compra-pix.md](compra-pix.md) | `tests/e2e/compra-pix.spec.ts` |
| Estorno do evento inteiro por problema | [estorno-evento.md](estorno-evento.md) | `tests/e2e/estorno-evento.spec.ts` |
| Minha conta e senha | [senha.md](senha.md) | `tests/e2e/senha.spec.ts` |
| Prestação de contas do evento | [prestacao-contas.md](prestacao-contas.md) | `tests/e2e/prestacao-contas.spec.ts` |
| Compra com cartão parcelado | a escrever | a escrever |
| Portaria: check-in válido, duplicado e inválido | a escrever | a escrever |
| Cancelamento de evento com reembolso em massa | a escrever | a escrever |
| Produtor vê o próprio repasse e não o de outro | a escrever | a escrever |
| Equipe, fila, cupons, bilheteria, relatórios | a escrever | a escrever |

A ordem segue a seção 16 do `docs/plano.md`. As telas da última linha são
as que `docs/estado-atual.md` aponta como "nunca clicadas".
