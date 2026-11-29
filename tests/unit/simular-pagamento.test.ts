import { afterEach, describe, expect, it } from 'vitest';

import { simularPagamento } from '@/app/(public)/checkout/[orderId]/acoes';
import { simulacaoDePagamentoPermitida } from '@/lib/payments/provider';

/**
 * "Simular pagamento" marca o pedido como pago sem dinheiro nenhum. Só pode
 * existir com o provider falso — fail-closed (CLAUDE.md, Verificação).
 */
describe('simular pagamento', () => {
  const antes = { app: process.env.APP_ENV, psp: process.env.PAYMENT_PROVIDER };
  afterEach(() => {
    process.env.APP_ENV = antes.app;
    process.env.PAYMENT_PROVIDER = antes.psp;
    if (antes.app === undefined) delete process.env.APP_ENV;
    if (antes.psp === undefined) delete process.env.PAYMENT_PROVIDER;
  });

  it('recusa com PSP real, mesmo fora de produção', async () => {
    process.env.APP_ENV = 'staging';
    process.env.PAYMENT_PROVIDER = 'pagarme';
    expect(await simularPagamento('00000000-0000-0000-0000-000000000000')).toEqual({
      erro: 'Indisponível.',
    });
  });

  it('recusa quando as variáveis faltam (deploy mal configurado)', async () => {
    delete process.env.APP_ENV;
    delete process.env.PAYMENT_PROVIDER;
    expect(simulacaoDePagamentoPermitida()).toBe(false);
    expect(await simularPagamento('00000000-0000-0000-0000-000000000000')).toEqual({
      erro: 'Indisponível.',
    });
  });

  it('libera só com APP_ENV de teste e provider falso, ambos explícitos', () => {
    process.env.PAYMENT_PROVIDER = 'fake';
    for (const [ambiente, esperado] of [
      ['development', true],
      ['staging', true],
      ['production', false],
      ['qualquer', false],
    ] as const) {
      process.env.APP_ENV = ambiente;
      expect(simulacaoDePagamentoPermitida()).toBe(esperado);
    }
  });

  it('recusa identificador que não é de pedido', async () => {
    process.env.APP_ENV = 'development';
    process.env.PAYMENT_PROVIDER = 'fake';
    expect(await simularPagamento('nao-e-uuid')).toEqual({ erro: 'Pedido inválido.' });
  });

  it('recusa em produção', async () => {
    process.env.APP_ENV = 'production';
    process.env.PAYMENT_PROVIDER = 'fake';
    expect(await simularPagamento('00000000-0000-0000-0000-000000000000')).toEqual({
      erro: 'Indisponível.',
    });
  });
});
