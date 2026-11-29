/**
 * Fábrica e registro de PSP — plano, seção 9.2, regra 5.
 *
 * Duas responsabilidades, ambas de inicialização:
 *   1. escolher o adaptador conforme PAYMENT_PROVIDER;
 *   2. conferir que ele tem as capacidades que o produto exige, e falhar
 *      ruidosamente se não tiver.
 *
 * O segundo ponto é o que evita a pior falha possível: descobrir que a PSP não
 * segura saldo condicional só no dia do primeiro repasse, com o dinheiro do
 * produtor já dentro dela.
 */
import { randomBytes } from 'node:crypto';

import { FakeProvider } from './fake';
import type { PaymentProvider, ProviderCapabilities } from './types';

/**
 * O que o produto não abre mão.
 *
 * `conditionalRelease` sustenta a reserva de garantia (plano, seção 3.4) —
 * sem ela, ou a plataforma libera 100% na hora e come o chargeback, ou passa a
 * custodiar dinheiro, o que a regra nº 1 proíbe.
 *
 * `absoluteSplitAmounts` porque o cálculo de taxa é nosso e chega em centavos
 * fechados; PSP que só aceita percentual reintroduz arredondamento fora do
 * nosso controle.
 */
export const CAPACIDADES_EXIGIDAS = [
  'conditionalRelease',
  'absoluteSplitAmounts',
  'pixRefundApi',
  'chargebackWebhook',
] as const satisfies readonly (keyof ProviderCapabilities)[];

export class ProviderCapabilityError extends Error {
  constructor(
    readonly providerName: string,
    readonly faltando: readonly string[],
  ) {
    super(
      `PSP "${providerName}" não atende ao exigido pelo produto: ${faltando.join(', ')}. ` +
        'Ver docs/plano.md, seção 9.2. Não suba assim.',
    );
    this.name = 'ProviderCapabilityError';
  }
}

export function conferirCapacidades(provider: PaymentProvider): void {
  const faltando = CAPACIDADES_EXIGIDAS.filter((c) => provider.capabilities[c] !== true);
  if (faltando.length > 0) {
    throw new ProviderCapabilityError(provider.name, faltando);
  }
  if (provider.capabilities.maxCardInstallments < 1) {
    throw new ProviderCapabilityError(provider.name, ['maxCardInstallments']);
  }
}

let instancia: PaymentProvider | null = null;

export function criarProvider(
  nome: string,
  opcoes: { webhookSecret?: string; producao?: boolean } = {},
): PaymentProvider {
  // APP_ENV, não NODE_ENV: na Vercel todo deploy é NODE_ENV=production,
  // inclusive o de staging. Ver src/lib/env.ts.
  const producao = opcoes.producao ?? process.env.APP_ENV === 'production';

  if (nome === 'fake') {
    // Regra do plano, seção 15. Vale mesmo com o resto do ambiente correto.
    if (producao) {
      throw new Error(
        'PAYMENT_PROVIDER=fake é proibido em produção. Configure a PSP real antes de subir.',
      );
    }
    /**
     * Prefixo próprio por instância. Na Vercel cada cold start cria um
     * provider novo, e sem prefixo todos recomeçavam em `fake_tx_000001`:
     * a partir da segunda instância a compra batia na unique de
     * `orders.provider_transaction_id` e o comprador via "o sistema de
     * pagamento não respondeu".
     */
    const p = new FakeProvider(
      opcoes.webhookSecret ?? 'fake-webhook-secret',
      `i${randomBytes(4).toString('hex')}`,
    );
    // O recebedor do operador é configuração de ambiente: o provider falso
    // tem de conhecê-lo, seja qual for o formato do valor.
    const operador = process.env.PAYMENT_OPERATOR_RECIPIENT_ID?.trim();
    if (operador) p.registrarRecebedor(operador);
    conferirCapacidades(p);
    return p;
  }

  throw new Error(
    `PSP desconhecida: "${nome}". Adaptadores disponíveis: fake. ` +
      'O adaptador real entra na Fase 2 — ver docs/plano.md, seção 19.',
  );
}

/** Instância única do processo. */
export function getPaymentProvider(): PaymentProvider {
  if (!instancia) {
    instancia = criarProvider(process.env.PAYMENT_PROVIDER ?? 'fake', {
      ...(process.env.PAYMENT_WEBHOOK_SECRET
        ? { webhookSecret: process.env.PAYMENT_WEBHOOK_SECRET }
        : {}),
    });
  }
  return instancia;
}

/** Só para teste: descarta a instância memorizada. */
export function resetPaymentProvider(): void {
  instancia = null;
}

/**
 * "Simular pagamento" marca pedido como pago sem dinheiro nenhum.
 *
 * Fail-closed: as DUAS variáveis precisam estar escritas, com estes valores.
 * Variável faltando não libera nada — antes bastava "não ser produção", e um
 * deploy com `APP_ENV` esquecida, ou um ambiente de testes com a PSP real
 * (sandbox, `APP_ENV=staging`), deixaria qualquer visitante marcar pedido
 * como pago e receber ingresso válido sem pagar.
 */
export function simulacaoDePagamentoPermitida(): boolean {
  const ambiente = process.env.APP_ENV;
  const ambienteDeTeste = ambiente === 'development' || ambiente === 'staging';
  return ambienteDeTeste && process.env.PAYMENT_PROVIDER === 'fake';
}
