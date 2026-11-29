import { expect, test } from '@playwright/test';

/**
 * Minha conta e esqueci minha senha (ADR-027).
 * Roteiro humano: docs/mapa-de-funcionalidades/senha.md
 *
 * Troca a senha do produtor B do seed e devolve a original no fim, para os
 * outros testes continuarem entrando com a senha de desenvolvimento.
 */
const EMAIL = 'bruno@fabrique.com.br';
const ORIGINAL = 'yourticket-dev-123';
const NOVA = 'senha-de-teste-e2e-1';

async function entrar(page: import('@playwright/test').Page, senha: string) {
  await page.goto('/entrar');
  await page.getByLabel('E-mail').fill(EMAIL);
  await page.getByLabel('Senha').fill(senha);
  await page.getByRole('button', { name: 'Entrar', exact: true }).click();
  await expect(page).toHaveURL(/\/painel$/);
}

async function trocar(page: import('@playwright/test').Page, de: string, para: string) {
  await page.goto('/conta');
  await page.getByLabel('Senha atual').fill(de);
  await page.getByLabel('Senha nova', { exact: true }).fill(para);
  await page.getByLabel('Repita a senha nova').fill(para);
  await page.getByRole('button', { name: 'Trocar senha' }).click();
  await expect(page.getByText(/Senha trocada/)).toBeVisible();
}

test('troca a senha em Minha conta e entra com a nova', async ({ page }) => {
  await entrar(page, ORIGINAL);
  await page.getByRole('link', { name: 'Minha conta' }).click();
  await expect(page.getByRole('heading', { name: 'Minha conta' })).toBeVisible();

  await page.getByLabel('Senha atual').fill('senha-errada-123');
  await page.getByLabel('Senha nova', { exact: true }).fill(NOVA);
  await page.getByLabel('Repita a senha nova').fill(NOVA);
  await page.getByRole('button', { name: 'Trocar senha' }).click();
  await expect(page.getByText('A senha atual não confere.')).toBeVisible();

  await trocar(page, ORIGINAL, NOVA);
  await page.context().clearCookies();
  await entrar(page, NOVA);
  await trocar(page, NOVA, ORIGINAL); // devolve a senha do seed
});

test('esqueci minha senha responde igual exista a conta ou não', async ({ page }) => {
  for (const email of [EMAIL, 'ninguem-aqui@teste.local']) {
    await page.goto('/entrar');
    await page.getByRole('link', { name: 'Esqueci minha senha' }).click();
    // Espera a troca de página: sem isso, o e-mail cai no campo do login.
    await expect(page.getByRole('heading', { name: 'Esqueci minha senha' })).toBeVisible();
    await page.getByLabel('E-mail').fill(email);
    await page.getByRole('button', { name: 'Enviar link' }).click();
    await expect(page.getByText('Confira seu e-mail')).toBeVisible();
  }
});
