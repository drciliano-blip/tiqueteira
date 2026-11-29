/**
 * Estorno em massa por problema no evento — ADR-026.
 *
 * Caminho inteiro: PSP falsa, banco, ingressos, fila e auditoria. O que não
 * pode falhar: valor certo por pedido, nunca devolver duas vezes (mesmo
 * reprocessando), uma execução por vez, e o comprador avisado.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

import * as schema from '@/db/schema';
import { iniciarEstornoEmMassa, previaDoEstorno, processarEstornoEmMassa } from '@/lib/estornos-evento';
import type { FakeProvider } from '@/lib/payments/fake';
import { getPaymentProvider } from '@/lib/payments/provider';

const DIRECT_URL = process.env.DIRECT_URL;
if (!DIRECT_URL) throw new Error('DIRECT_URL é obrigatória');
const conexao = postgres(DIRECT_URL, { max: 3, prepare: false });
const db = drizzle(conexao, { schema }) as unknown as PostgresJsDatabase<typeof schema>;
type Linha = Record<string, unknown>;
const linhas = async (q: ReturnType<typeof sql>) => (await db.execute(q)) as unknown as Linha[];

const psp = getPaymentProvider() as FakeProvider;
const sufixo = Date.now().toString(36);
const RELATO = 'A atração principal não se apresentou e o show terminou duas horas antes.';
let tenantId: string;
let venueId: string;
let operador: string;
let produtor: string;
let numero = 0;

beforeAll(async () => {
  operador = psp.criarRecebedorAtivo('op');
  produtor = psp.criarRecebedorAtivo('prod');
  const [t] = await linhas(sql`
    insert into tenants (slug, nome, email, provider_recipient_id)
    values (${`est-${sufixo}`}, 'Casa Estorno', 'est@t.local', ${produtor}) returning id
  `);
  tenantId = t!.id as string;
  const [v] = await linhas(sql`insert into venues (tenant_id, nome, capacidade_maxima) values (${tenantId}, 'Casa', 500) returning id`);
  venueId = v!.id as string;
});

afterAll(async () => {
  await conexao.end();
});

async function eventoComVendas(pedidos: number): Promise<{ eventId: string; orderIds: string[] }> {
  const [e] = await linhas(sql`
    insert into events (tenant_id, venue_id, slug, titulo, data_inicio, data_fim, capacidade, status)
    values (${tenantId}, ${venueId}, ${`ev-est-${sufixo}-${numero}`}, 'Festa com problema',
            now() - interval '1 day', now() - interval '1 day' + interval '5 hours', 500, 'encerrado')
    returning id
  `);
  const eventId = e!.id as string;
  const [tt] = await linhas(sql`
    insert into ticket_types (tenant_id, event_id, nome, preco_centavos, quantidade_total, vendas_inicio, vendas_fim)
    values (${tenantId}, ${eventId}, 'Pista', 10000, 100, now() - interval '10 days', now() - interval '2 days')
    returning id
  `);
  const orderIds: string[] = [];
  for (let i = 0; i < pedidos; i++) {
    numero += 1;
    const tx = await psp.createTransaction({
      idempotencyKey: `est_${sufixo}_${numero}`,
      orderId: `est_${sufixo}_${numero}`,
      method: 'pix',
      amount: 22_000,
      customer: { name: 'C', email: 'c@t.local', document: '52998224725', documentType: 'cpf' },
      splits: [
        { providerRecipientId: operador, amount: 2_000, liableForChargeback: false, absorbsProcessingFee: false },
        { providerRecipientId: produtor, amount: 20_000, liableForChargeback: true, absorbsProcessingFee: true },
      ],
    });
    psp.simulatePayment(tx.providerTransactionId);
    const [o] = await linhas(sql`
      insert into orders (tenant_id, event_id, numero, comprador_nome, comprador_email, comprador_cpf,
                          subtotal_centavos, conveniencia_centavos, total_centavos,
                          valor_produtor_centavos, valor_operador_centavos,
                          taxa_conveniencia_bps_snapshot, comissao_bps_snapshot,
                          status, idempotency_key, metodo, provider_transaction_id, pago_em)
      values (${tenantId}, ${eventId}, ${numero}, 'Comprador', ${`c${numero}@t.local`}, '52998224725',
              20000, 2000, 22000, 20000, 2000, 1000, 0, 'paid', ${`est_${sufixo}_${numero}`}, 'pix',
              ${tx.providerTransactionId}, now())
      returning id
    `);
    const orderId = o!.id as string;
    orderIds.push(orderId);
    for (let k = 0; k < 2; k++) {
      await db.execute(sql`
        insert into tickets (tenant_id, event_id, order_id, ticket_type_id, codigo, token_hash, titular_nome, status)
        values (${tenantId}, ${eventId}, ${orderId}, ${tt!.id as string},
                ${`ES${sufixo}${numero}${k}`.toUpperCase()}, ${`h_est_${sufixo}_${numero}_${k}`}, 'Titular', 'valido')
      `);
    }
  }
  return { eventId, orderIds };
}

async function processarAteAcabar(estornoId: string) {
  for (let i = 0; i < 20; i++) {
    const r = await processarEstornoEmMassa({ estornoId });
    if (r.includes('concluído')) return r;
  }
  throw new Error('estorno não terminou');
}

describe('estorno em massa por problema no evento', () => {
  it('abatimento de 30%: devolve 30% de cada pedido e mantém os ingressos', async () => {
    const { eventId, orderIds } = await eventoComVendas(3);

    expect(await previaDoEstorno(tenantId, eventId, 'abatimento', 3_000)).toEqual({
      pedidos: 3,
      totalCentavos: 3 * 6_600,
    });

    const r = await iniciarEstornoEmMassa({
      tenantId, eventId, problema: 'servico_diferente_do_ofertado', modalidade: 'abatimento',
      percentualBps: 3_000, justificativa: RELATO, solicitadoPor: null,
    });
    expect(r.ok).toBe(true);
    const estornoId = (r as { id: string }).id;
    await processarAteAcabar(estornoId);

    const devolucoes = await linhas(sql`
      select valor_centavos, tipo, inclui_conveniencia from refunds where estorno_evento_id = ${estornoId}
    `);
    expect(devolucoes).toHaveLength(3);
    expect(devolucoes.every((d) => d.valor_centavos === 6_600 && d.inclui_conveniencia === false)).toBe(true);

    const [e] = await linhas(sql`select status, pedidos_devolvidos, valor_devolvido_centavos from estornos_evento where id = ${estornoId}`);
    expect(e).toMatchObject({ status: 'concluido', pedidos_devolvidos: 3, valor_devolvido_centavos: 19_800 });

    const validos = await linhas(sql`select count(*)::int as n from tickets where order_id in ${orderIds} and status = 'valido'`);
    expect(validos[0]!.n).toBe(6);

    const avisos = await linhas(sql`
      select count(*)::int as n from jobs where nome = 'avisar-devolucao'
         and payload->>'refundId' in (select id::text from refunds where estorno_evento_id = ${estornoId})
    `);
    expect(avisos[0]!.n).toBe(3);
  });

  it('reprocessar não devolve duas vezes', async () => {
    const { eventId } = await eventoComVendas(2);
    const r = (await iniciarEstornoEmMassa({
      tenantId, eventId, problema: 'evento_nao_realizado', modalidade: 'abatimento',
      percentualBps: 5_000, justificativa: RELATO, solicitadoPor: null,
    })) as { id: string };
    await processarAteAcabar(r.id);
    // Uma reentrega da fila depois de concluído não faz nada.
    expect(await processarEstornoEmMassa({ estornoId: r.id })).toBe('estorno já concluído');
    const [n] = await linhas(sql`select count(*)::int as n from refunds where estorno_evento_id = ${r.id}`);
    expect(n!.n).toBe(2);
  });

  it('integral: devolve tudo, taxa incluída, e cancela os ingressos', async () => {
    const { eventId, orderIds } = await eventoComVendas(2);
    const r = (await iniciarEstornoEmMassa({
      tenantId, eventId, problema: 'evento_nao_realizado', modalidade: 'integral',
      justificativa: RELATO, solicitadoPor: null,
    })) as { id: string };
    await processarAteAcabar(r.id);

    const pedidos = await linhas(sql`select status from orders where id in ${orderIds}`);
    expect(pedidos.every((p) => p.status === 'refunded')).toBe(true);
    const [t] = await linhas(sql`select count(*)::int as n from tickets where order_id in ${orderIds} and status = 'cancelado'`);
    expect(t!.n).toBe(4);
    const [soma] = await linhas(sql`select sum(valor_centavos)::int as s from refunds where estorno_evento_id = ${r.id}`);
    expect(soma!.s).toBe(44_000);
  });

  it('uma execução por vez no mesmo evento', async () => {
    const { eventId } = await eventoComVendas(1);
    const base = {
      tenantId, eventId, problema: 'reclamacao_procedente' as const, modalidade: 'abatimento' as const,
      percentualBps: 1_000, justificativa: RELATO, solicitadoPor: null,
    };
    expect((await iniciarEstornoEmMassa(base)).ok).toBe(true);
    expect(await iniciarEstornoEmMassa(base)).toMatchObject({ ok: false });
  });

  it('recusa relato curto, percentual inválido e evento cancelado', async () => {
    const { eventId } = await eventoComVendas(1);
    const base = { tenantId, eventId, problema: 'reclamacao_procedente' as const, solicitadoPor: null };
    expect((await iniciarEstornoEmMassa({ ...base, modalidade: 'integral', justificativa: 'curto' })).ok).toBe(false);
    expect((await iniciarEstornoEmMassa({ ...base, modalidade: 'abatimento', percentualBps: 10_000, justificativa: RELATO })).ok).toBe(false);
    await db.execute(sql`update events set status = 'cancelado' where id = ${eventId}`);
    expect((await iniciarEstornoEmMassa({ ...base, modalidade: 'integral', justificativa: RELATO })).ok).toBe(false);
  });

  it('outro produtor não inicia estorno em evento que não é dele', async () => {
    const { eventId } = await eventoComVendas(1);
    const [o] = await linhas(sql`insert into tenants (slug, nome, email) values (${`est2-${sufixo}`}, 'Outro', 'o@t.local') returning id`);
    const r = await iniciarEstornoEmMassa({
      tenantId: o!.id as string, eventId, problema: 'reclamacao_procedente', modalidade: 'integral',
      justificativa: RELATO, solicitadoPor: null,
    });
    expect(r).toEqual({ ok: false, erro: 'Evento não encontrado.' });
  });
});

describe('aviso de devolução ao comprador', () => {
  it('monta e envia o e-mail da devolução por problema no evento', async () => {
    const { avisarDevolucao } = await import('@/jobs/avisar-devolucao');
    const { eventId } = await eventoComVendas(1);
    const r = (await iniciarEstornoEmMassa({
      tenantId, eventId, problema: 'servico_diferente_do_ofertado', modalidade: 'abatimento',
      percentualBps: 2_000, justificativa: RELATO, solicitadoPor: null,
    })) as { id: string };
    await processarAteAcabar(r.id);
    const [rf] = await linhas(sql`select id from refunds where estorno_evento_id = ${r.id}`);
    expect(await avisarDevolucao({ refundId: rf!.id as string }, 'http://x')).toMatch(/aviso de devolução enviado/);
  });
});

describe('pedido sem nada a devolver', () => {
  it('pedido sem ingresso fica de fora e não marca a execução como com falhas', async () => {
    const { eventId, orderIds } = await eventoComVendas(2);
    // Um dos pedidos pagos não tem ingresso (Pix pago depois de a reserva expirar).
    await db.execute(sql`delete from tickets where order_id = ${orderIds[0]!}`);
    const r = (await iniciarEstornoEmMassa({
      tenantId, eventId, problema: 'servico_diferente_do_ofertado', modalidade: 'abatimento',
      percentualBps: 1_000, justificativa: RELATO, solicitadoPor: null,
    })) as { id: string };
    await processarAteAcabar(r.id);
    const [e] = await linhas(sql`select status, pedidos_devolvidos, falhas from estornos_evento where id = ${r.id}`);
    expect(e).toMatchObject({ status: 'concluido', pedidos_devolvidos: 1 });
    // Não entra: a devolução dele é a automática do Pix atrasado.
    expect(e!.falhas).toEqual([]);
    const [semIngresso] = await linhas(sql`select count(*)::int as n from refunds where order_id = ${orderIds[0]!}`);
    expect(semIngresso).toMatchObject({ n: 0 });
  });
});

describe('regressões da revisão (revisor-dinheiro)', () => {
  it('dois processamentos ao mesmo tempo não devolvem duas vezes o abatimento', async () => {
    const { eventId, orderIds } = await eventoComVendas(4);
    const r = (await iniciarEstornoEmMassa({
      tenantId, eventId, problema: 'servico_diferente_do_ofertado', modalidade: 'abatimento',
      percentualBps: 3_000, justificativa: RELATO, solicitadoPor: null,
    })) as { id: string };

    // Duas cadeias do mesmo lote, juntas (cron sobreposto, job retentado).
    for (let i = 0; i < 6; i++) {
      await Promise.all([processarEstornoEmMassa({ estornoId: r.id }), processarEstornoEmMassa({ estornoId: r.id })]);
    }

    const porPedido = await linhas(sql`
      select order_id, sum(valor_centavos)::int as total, count(*)::int as n
        from refunds where order_id in ${orderIds} group by order_id
    `);
    expect(porPedido).toHaveLength(4);
    for (const p of porPedido) expect(p).toMatchObject({ total: 6_600, n: 1 });
  });

  it('devolução ainda em processamento conta: a soma nunca passa do total do pedido', async () => {
    const { eventId, orderIds } = await eventoComVendas(1);
    // Um abatimento anterior ainda não confirmado pela operadora.
    await db.execute(sql`
      insert into refunds (tenant_id, order_id, motivo, valor_centavos, status, idempotency_key)
      values (${tenantId}, ${orderIds[0]!}, 'other', 3300, 'processing', ${`rf-proc-${sufixo}-${numero}`})
    `);
    const r = (await iniciarEstornoEmMassa({
      tenantId, eventId, problema: 'evento_nao_realizado', modalidade: 'integral',
      justificativa: RELATO, solicitadoPor: null,
    })) as { id: string };
    await processarAteAcabar(r.id);
    const [s] = await linhas(sql`
      select sum(valor_centavos)::int as total from refunds
       where order_id = ${orderIds[0]!} and status in ('processing', 'succeeded')
    `);
    expect(s!.total).toBeLessThanOrEqual(22_000);
  });

  it('venda de balcão não entra no estorno em massa', async () => {
    const { eventId } = await eventoComVendas(1);
    numero += 1;
    const [o] = await linhas(sql`
      insert into orders (tenant_id, event_id, numero, comprador_nome, comprador_email, subtotal_centavos,
                          total_centavos, valor_produtor_centavos, valor_operador_centavos,
                          taxa_conveniencia_bps_snapshot, comissao_bps_snapshot, status, idempotency_key,
                          canal, metodo_externo, pago_em)
      values (${tenantId}, ${eventId}, ${numero}, 'Balcão', 'b@t.local', 8000, 8000, 8000, 0, 0, 0, 'paid',
              ${`est_pdv_${sufixo}_${numero}`}, 'pdv', 'dinheiro', now())
      returning id
    `);
    expect(await previaDoEstorno(tenantId, eventId, 'integral')).toMatchObject({ pedidos: 1 });
    const r = (await iniciarEstornoEmMassa({
      tenantId, eventId, problema: 'evento_nao_realizado', modalidade: 'integral',
      justificativa: RELATO, solicitadoPor: null,
    })) as { id: string };
    await processarAteAcabar(r.id);
    const [n] = await linhas(sql`select count(*)::int as n from refunds where order_id = ${o!.id as string}`);
    expect(n!.n).toBe(0);
  });

  it('prévia não conta pedido sem ingresso, igual à execução', async () => {
    const { eventId, orderIds } = await eventoComVendas(2);
    await db.execute(sql`delete from tickets where order_id = ${orderIds[0]!}`);
    expect(await previaDoEstorno(tenantId, eventId, 'integral')).toEqual({ pedidos: 1, totalCentavos: 22_000 });
  });
});

describe('fila: tarefa abandonada no meio', () => {
  it('tarefa em execução há mais de 5 minutos volta para a fila', async () => {
    const { reservarJobs } = await import('@/lib/jobs');
    const [j] = await linhas(sql`
      insert into jobs (nome, payload, status, tentativas, proxima_tentativa_em, dedupe_key)
      values ('estorno-evento', '{"estornoId":"00000000-0000-0000-0000-000000000000"}'::jsonb, 'running', 1,
              now() - interval '10 minutes', ${`abandonada-${sufixo}`})
      returning id
    `);
    const pegas = await reservarJobs('estorno-evento', 50);
    expect(pegas.map((p) => p.id)).toContain(j!.id);
  });
});

describe('processo que morre no meio da devolução (segunda revisão)', () => {
  it('sem resposta da operadora: fica pendente, conta no saldo e o lote seguinte termina', async () => {
    const { eventId, orderIds } = await eventoComVendas(1);
    const r = (await iniciarEstornoEmMassa({
      tenantId, eventId, problema: 'evento_nao_realizado', modalidade: 'integral',
      justificativa: RELATO, solicitadoPor: null,
    })) as { id: string };

    // Primeira chamada à PSP: tempo esgotado, sem resposta.
    const espiao = vi.spyOn(psp, 'refund').mockRejectedValueOnce(new Error('timeout'));
    await processarEstornoEmMassa({ estornoId: r.id });
    const [meio] = await linhas(sql`select status, efetivado_em from refunds where order_id = ${orderIds[0]!}`);
    expect(meio).toMatchObject({ status: 'processing', efetivado_em: null });

    await processarAteAcabar(r.id);
    espiao.mockRestore();

    const devolucoes = await linhas(sql`select status, valor_centavos from refunds where order_id = ${orderIds[0]!}`);
    expect(devolucoes).toEqual([{ status: 'succeeded', valor_centavos: 22_000 }]);
    const [pedido] = await linhas(sql`select status from orders where id = ${orderIds[0]!}`);
    expect(pedido!.status).toBe('refunded');
    const [validos] = await linhas(sql`select count(*)::int as n from tickets where order_id = ${orderIds[0]!} and status = 'valido'`);
    expect(validos!.n).toBe(0);
    const [e] = await linhas(sql`select status, pedidos_devolvidos from estornos_evento where id = ${r.id}`);
    expect(e).toMatchObject({ status: 'concluido', pedidos_devolvidos: 1 });
  });

  it('PSP devolveu mas a resposta se perdeu: a retomada não devolve de novo e cancela o ingresso', async () => {
    const { eventId, orderIds } = await eventoComVendas(1);
    const r = (await iniciarEstornoEmMassa({
      tenantId, eventId, problema: 'servico_diferente_do_ofertado', modalidade: 'abatimento',
      percentualBps: 2_000, justificativa: RELATO, solicitadoPor: null,
    })) as { id: string };

    const original = psp.refund.bind(psp);
    const chamadas: string[] = [];
    const espiao = vi.spyOn(psp, 'refund').mockImplementation(async (input) => {
      chamadas.push(input.idempotencyKey);
      const res = await original(input);
      if (chamadas.length === 1) throw new Error('conexão caiu depois de a PSP executar');
      return res;
    });
    await processarAteAcabar(r.id);
    espiao.mockRestore();

    // Mesma chave nas duas chamadas: a PSP executou uma vez só.
    expect(new Set(chamadas).size).toBe(1);
    const devolucoes = await linhas(sql`select status, valor_centavos from refunds where order_id = ${orderIds[0]!}`);
    expect(devolucoes).toEqual([{ status: 'succeeded', valor_centavos: 4_400 }]);
    const [pedido] = await linhas(sql`select status from orders where id = ${orderIds[0]!}`);
    expect(pedido!.status).toBe('partially_refunded');
  });

  it('duas devoluções do mesmo pedido terminando juntas deixam o pedido como devolvido por inteiro', async () => {
    const { executarReembolso } = await import('@/lib/refunds');
    const { orderIds } = await eventoComVendas(1);
    const base = { tenantId, orderId: orderIds[0]!, motivo: 'other' as const, manual: true };
    await Promise.all([
      executarReembolso({ ...base, quantidade: 2, problema: { problema: 'servico_diferente_do_ofertado', modalidade: 'abatimento', abatimentoCentavos: 2_000, justificativa: RELATO } }),
      executarReembolso({ ...base, quantidade: 2, problema: { problema: 'evento_nao_realizado', modalidade: 'integral', justificativa: RELATO } }),
    ]);
    const [soma] = await linhas(sql`select coalesce(sum(valor_centavos),0)::int as t from refunds where order_id = ${orderIds[0]!} and status = 'succeeded'`);
    const [pedido] = await linhas(sql`select status from orders where id = ${orderIds[0]!}`);
    expect(soma!.t).toBe(22_000);
    expect(pedido!.status).toBe('refunded');
  });
});

describe('fila: tarefa sem tentativas sobrando', () => {
  it('travada em execução com as tentativas esgotadas vira morta, não fica invisível', async () => {
    const { reservarJobs } = await import('@/lib/jobs');
    const [j] = await linhas(sql`
      insert into jobs (nome, payload, status, tentativas, max_tentativas, proxima_tentativa_em, dedupe_key)
      values ('estorno-evento', '{}'::jsonb, 'running', 5, 5, now() - interval '10 minutes', ${`esgotada-${sufixo}`})
      returning id
    `);
    await reservarJobs('estorno-evento', 50);
    const [depois] = await linhas(sql`select status from jobs where id = ${j!.id as string}`);
    expect(depois!.status).toBe('dead');
  });
});

describe('chamadas concorrentes à operadora (terceira revisão)', () => {
  it('recusa que chega depois não desfaz a devolução já confirmada por outra chamada', async () => {
    const { PaymentProviderError } = await import('@/lib/payments/types');
    const { orderIds } = await eventoComVendas(1);
    const { executarReembolso } = await import('@/lib/refunds');
    const espiao = vi.spyOn(psp, 'refund').mockImplementation(async (input) => {
      // A outra chamada (reconciliação) confirmou enquanto esta esperava…
      await db.execute(sql`update refunds set status = 'succeeded' where idempotency_key = ${input.idempotencyKey}`);
      // …e esta recebe "em conflito" tratado como recusa.
      throw new PaymentProviderError('conflito', 'conflict', false);
    });
    const r = await executarReembolso({
      tenantId, orderId: orderIds[0]!, quantidade: 2, motivo: 'other', manual: true,
      problema: { problema: 'evento_nao_realizado', modalidade: 'integral', justificativa: RELATO },
    });
    espiao.mockRestore();
    expect(r.ok).toBe(true);
    const [d] = await linhas(sql`select status from refunds where order_id = ${orderIds[0]!}`);
    expect(d!.status).toBe('succeeded');
  });
});
