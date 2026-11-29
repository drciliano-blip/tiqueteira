# Minha conta, troca e redefinição de senha

**O que é:** quem entra com senha (produtor, equipe, portaria, administração)
troca a senha em **Minha conta** ou pede um link por e-mail em **Esqueci
minha senha**. Comprador não tem senha: entra por link em Meus ingressos.
**Como chegar:** `/conta` (link **Minha conta** no cabeçalho do painel e da
administração) e `/esqueci-senha` (link no login).
**Dados do seed:** `bruno@fabrique.com.br` / `yourticket-dev-123`.

## Roteiro

1. Entrar, abrir **Minha conta**.
2. Preencher **Senha atual**, **Senha nova** e **Repita a senha nova**.
3. Tocar em **Trocar senha**.
4. Sair e entrar com a senha nova.

## Prova

- "Senha trocada. Os outros aparelhos foram desconectados."
- Senha atual errada: "A senha atual não confere."
- Esqueci minha senha: "Confira seu e-mail" para qualquer e-mail, exista a
  conta ou não.

## Casos de borda

- O link de redefinição vale 1 hora e uma vez; usado ou vencido, a tela
  oferece pedir outro.
- Redefinir pelo link desconecta todos os aparelhos.
- O e-mail só chega de verdade com `RESEND_API_KEY` configurada; sem ela, o
  envio é simulado (registrado no log do servidor).

## Teste E2E

`tests/e2e/senha.spec.ts` — o link do e-mail não é seguido (e-mail
simulado); a redefinição pelo link é coberta por
`tests/integration/senha.test.ts`.
