---
name: verificar-yourticket
description: Prova que uma mudança na YourTicket funciona, abrindo o sistema num navegador de verdade e seguindo o mapa de funcionalidades. Use antes de dizer que qualquer tela, fluxo de compra, portaria, painel do produtor ou área administrativa está pronta, e sempre que o usuário pedir para testar, verificar ou conferir algo na interface.
---

# Verificar a YourTicket

Tipos, lint e testes de biblioteca não provam que a tela funciona. Uma
mudança só está pronta quando foi **usada**: aberta no navegador, clicada
como um usuário faria, com o resultado conferido. Esta skill diz como.

## 1. Check-up antes de tudo

```
pnpm doutor
```

Só leitura. Confere Node, `.env.local`, banco, fuso do banco, migrations,
RLS, seed e servidor. **Qualquer FALHA: corrija antes de seguir.** Teste em
ambiente quebrado não prova nada. O doutor imprime o comando de conserto.

Ambiente do zero, na ordem:

```
pnpm install
pnpm db:migrate && pnpm db:rls && pnpm db:seed
pnpm exec playwright install chromium   # ou PW_CHANNEL=chrome nos comandos
```

Rodou `pnpm db:seed` com o `pnpm dev` ligado? **Reinicie o servidor.** As
páginas públicas ficam em cache e continuam mostrando os lotes antigos; a
compra falha com "Um dos lotes escolhidos não existe mais" ou "Tenant … não
existe". O cache também fica gravado em disco (`.next/dev/cache/fetch-cache`)
e sobrevive ao reinício: o seed apaga essa pasta sozinho, mas se o erro
aparecer sem ter rodado o seed, apague-a à mão e reinicie.

## 2. Leia o arquivo da funcionalidade

Antes de tocar numa tela, leia o arquivo dela em
`docs/mapa-de-funcionalidades/`. Ele diz o que é, como chegar, quais dados
do seed usar e o que conta como prova. Se o arquivo não existir, **crie-o**
seguindo o modelo `compra-pix.md` e as convenções do `README.md` da pasta.

## 3. Rode os testes de ponta a ponta

```
pnpm test:e2e
```

Ficam em `tests/e2e/`. Rodam na viewport de celular, porque é onde o
comprador está. Mudou um fluxo coberto? Rode. Criou um fluxo novo? Escreva o
teste dele junto, no mesmo PR.

## 4. Convenções de condução

- Seletores por papel e texto visível (`getByRole`, `getByLabel`,
  `getByText`), como o usuário enxerga. Classe CSS só como último recurso.
- Pagamento só pelo botão **Simular pagamento**: ele dispara o webhook
  assinado. Nunca altere status de pedido direto no banco para "ajudar" o
  teste — isso apaga exatamente o que a regra inviolável nº 2 protege.
- Não mexa em dados de outro tenant para provar isolamento pela tela: o
  isolamento já tem teste de integração (`tests/integration/rls.test.ts`).
- Streaming e redirecionamentos não são instantâneos: espere o estado final
  visível (`expect(...).toBeVisible()`), nunca um `sleep` fixo.

## 5. Entregue a prova

Ao final, diga ao usuário, em português:

1. o que foi verificado e como (comando, fluxo, viewport);
2. o resultado, com o nome de cada teste que passou;
3. o que **não** foi verificado e por quê (PSP real, e-mail real, domínio
   customizado, aparelho físico de portaria). Pular é permitido;
   omitir não é.

Se um teste falhar, mostre o print (`test-results/`) e a causa antes de
propor a correção. Bug de dinheiro: teste de regressão antes da correção.
