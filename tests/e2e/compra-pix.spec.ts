import { expect, test } from '@playwright/test';

/**
 * Compra Pix completa, do evento ao ingresso emitido (plano, seção 16, E2E).
 * Roteiro humano do mesmo fluxo: docs/mapa-de-funcionalidades/compra-pix.md
 *
 * Usa o evento do seed. O pagamento passa pelo botão "Simular pagamento",
 * que dispara o mesmo webhook assinado que a PSP enviaria: o pedido só vira
 * pago por esse caminho, nunca pela tela (regra inviolável nº 2).
 */
const EVENTO = '/complexo-jussara/e/baile-do-jussara-2026';

/**
 * CPF válido e novo a cada teste. Com CPF fixo, cada rodada somava ingressos
 * ao mesmo comprador e, a partir da segunda, a compra esbarrava no limite por
 * CPF do lote — o teste só passava logo depois do seed.
 */
function cpfNovo(): string {
  const base = Array.from({ length: 9 }, () => Math.floor(Math.random() * 10));
  if (base.every((d) => d === base[0])) base[0] = (base[0]! + 1) % 10;
  const dv = (nums: number[]) => {
    const soma = nums.reduce((a, n, i) => a + n * (nums.length + 1 - i), 0);
    const resto = (soma * 10) % 11;
    return resto === 10 ? 0 : resto;
  };
  const d1 = dv(base);
  const d2 = dv([...base, d1]);
  return [...base, d1, d2].join('');
}

test('compra Pix completa: escolhe, paga e recebe o ingresso', async ({ page }) => {
  await page.goto(EVENTO);

  // 1. Escolhe um ingresso do primeiro lote à venda.
  await page.getByRole('button', { name: /^Adicionar um / }).first().click();
  await page.getByRole('button', { name: 'Comprar' }).click();

  // 2. Reserva criada: o checkout pede os dados do comprador.
  await expect(page).toHaveURL(/\/checkout\/[0-9a-f-]{36}/);
  await page.getByLabel('Nome').fill('Teste Automatizado');
  await page.getByLabel(/e-?mail/i).fill('e2e@teste.local');
  await page.getByLabel('CPF').fill(cpfNovo());
  await page.getByRole('button', { name: 'Pagar com Pix' }).click();

  // 3. Cobrança Pix gerada, aguardando pagamento.
  await expect(page.getByText('Aguardando o pagamento')).toBeVisible();

  // 4. Webhook simulado confirma o pagamento.
  await page.getByRole('button', { name: 'Simular pagamento' }).click();

  // 5. Prova: pedido pago e ingresso emitido para o comprador.
  await expect(page.getByRole('heading', { name: 'Pagamento confirmado' })).toBeVisible();
  await expect(page.getByText(/1 ingresso emitido/)).toBeVisible();
  await expect(page.getByText('e2e@teste.local')).toBeVisible();
});

test('o pedido não vira pago sem o webhook', async ({ page }) => {
  await page.goto(EVENTO);
  await page.getByRole('button', { name: /^Adicionar um / }).first().click();
  await page.getByRole('button', { name: 'Comprar' }).click();
  await page.getByLabel('Nome').fill('Sem Pagamento');
  await page.getByLabel(/e-?mail/i).fill('sem-pagamento@teste.local');
  await page.getByLabel('CPF').fill(cpfNovo());
  await page.getByRole('button', { name: 'Pagar com Pix' }).click();
  await expect(page.getByText('Aguardando o pagamento')).toBeVisible();

  // Recarregar a tela não muda nada: só o webhook muda o status.
  await page.reload();
  await expect(page.getByText('Aguardando o pagamento')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Pagamento confirmado' })).toHaveCount(0);
});
