import { expect, test } from '@playwright/test';
import { config } from 'dotenv';

/**
 * Estorno do evento inteiro por problema na festa (ADR-026).
 * Roteiro humano: docs/mapa-de-funcionalidades/estorno-evento.md
 *
 * O produtor pede o estorno pela tela; o processamento sai pela fila, como em
 * produção. O teste aciona o worker da fila pelo mesmo endereço que o
 * agendador da Vercel chama, com o JOB_SECRET do .env.local.
 */
config({ path: '.env.local', quiet: true });

test('produtor estorna 10% a todos os compradores do evento', async ({ page, request }) => {
  await page.goto('/entrar');
  await page.getByLabel('E-mail').fill('ana@complexojussara.com.br');
  await page.getByLabel('Senha').fill('yourticket-dev-123');
  await page.getByRole('button', { name: 'Entrar', exact: true }).click();
  await expect(page).toHaveURL(/\/painel$/);

  await page.getByRole('link', { name: 'Baile do Jussara 2026' }).first().click();
  await page.getByRole('link', { name: 'Estornar compradores' }).click();
  await expect(page.getByRole('heading', { name: /Estornar compradores/ })).toBeVisible();

  await page.getByLabel('O evento foi diferente do anunciado').check();
  await page.getByLabel('Percentual a devolver').fill('10');
  // A prévia mostra quantos pedidos e quanto sai antes de confirmar.
  await expect(page.getByText(/pedidos? · cerca de R\$/)).toBeVisible();
  await page
    .getByLabel('Relato aos compradores')
    .fill('A atração principal não se apresentou. A casa devolve 10% a cada comprador.');
  await page.getByLabel(/Entendo que a devolução não pode ser desfeita/).check();
  await page.getByRole('button', { name: 'Estornar compradores' }).click();
  await expect(page.getByText(/Estorno (iniciado|em andamento)/)).toBeVisible();

  // Worker da fila, até concluir.
  const segredo = process.env.JOB_SECRET!;
  await expect(async () => {
    await request.post('/api/jobs/estorno-evento', { headers: { authorization: `Bearer ${segredo}` } });
    await page.reload();
    await expect(page.getByText(/^Concluído$/).first()).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 45_000 });

  // Prova: devolveu a pelo menos um pedido, sem falha.
  await expect(page.getByText(/[1-9]\d* pedidos · R\$/).first()).toBeVisible();
  await expect(page.getByText(/pedidos não foram devolvidos/)).toHaveCount(0);
});
