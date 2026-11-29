import { defineConfig, devices } from '@playwright/test';

/**
 * Testes de ponta a ponta (E2E): abrem o sistema num navegador de verdade e
 * clicam como um usuário. Pré-requisitos e roteiro em
 * `.claude/skills/verificar-yourticket/SKILL.md`.
 *
 * Banco: rode `pnpm db:migrate && pnpm db:rls && pnpm db:seed` antes.
 * Servidor: se nada responder em BASE_URL, o Playwright sobe `pnpm dev`.
 * Navegador: `pnpm exec playwright install chromium`, ou PW_CHANNEL=chrome
 * para usar o Google Chrome já instalado na máquina.
 */
const BASE_URL = process.env.E2E_BASE_URL ?? 'http://localhost:3000';

export default defineConfig({
  testDir: 'tests/e2e',
  // Compras disputam o mesmo estoque do seed: um teste por vez.
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 60_000,
  reporter: [['list']],
  use: {
    baseURL: BASE_URL,
    locale: 'pt-BR',
    timezoneId: 'America/Sao_Paulo',
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'celular',
      use: { ...devices['Pixel 7'], channel: process.env.PW_CHANNEL },
    },
  ],
  webServer: {
    command: 'pnpm dev',
    url: BASE_URL,
    reuseExistingServer: true,
    timeout: 120_000,
  },
});
