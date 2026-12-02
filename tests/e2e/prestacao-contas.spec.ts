import { expect, test } from '@playwright/test';

/**
 * Prestação de contas do evento (ADR-028).
 * Roteiro humano: docs/mapa-de-funcionalidades/prestacao-contas.md
 */
test('dono emite a prestação de contas com check-ins e baixa a planilha', async ({ page }) => {
  await page.goto('/entrar');
  await page.getByLabel('E-mail').fill('ana@complexojussara.com.br');
  await page.getByLabel('Senha').fill('yourticket-dev-123');
  await page.getByRole('button', { name: 'Entrar', exact: true }).click();
  await expect(page).toHaveURL(/\/painel$/);

  await page.getByRole('link', { name: 'Baile do Jussara 2026' }).first().click();
  await page.getByRole('link', { name: 'Prestação de contas' }).click();

  await expect(page.getByText('Prestação de contas do evento')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Portaria e check-ins' })).toBeVisible();
  await expect(page.getByText('Check-ins (entradas registradas)')).toBeVisible();
  await expect(page.getByText(/Código [0-9A-F]{4}-/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Baixar PDF / imprimir' })).toBeVisible();

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('link', { name: 'Baixar planilha' }).click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/^prestacao-de-contas-[0-9A-F-]+\.csv$/);
});
