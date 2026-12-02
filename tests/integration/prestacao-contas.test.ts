/**
 * Prestação de contas do evento — ADR-028.
 *
 * Os números que vão para órgão público e terceiros: borderô, financeiro em
 * centavos, check-ins com reentrada, isolamento entre produtores e nenhum dado
 * pessoal de comprador no documento.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

import * as schema from '@/db/schema';
import {
  celulaCsv,
  codigoDeVerificacao,
  montarPrestacaoDeContas,
  prestacaoEmCsv,
  reaisPlanilha,
} from '@/lib/prestacao-contas';

const DIRECT_URL = process.env.DIRECT_URL;
if (!DIRECT_URL) throw new Error('DIRECT_URL é obrigatória');
const conexao = postgres(DIRECT_URL, { max: 3, prepare: false });
const db = drizzle(conexao, { schema }) as unknown as PostgresJsDatabase<typeof schema>;
type Linha = Record<string, unknown>;
const linhas = async (q: ReturnType<typeof sql>) => (await db.execute(q)) as unknown as Linha[];

const sufixo = Date.now().toString(36);

/** CNPJ válido e único por execução (a coluna é única). */
function cnpjDoTeste(): string {
  const base = String(Date.now()).slice(-8) + '0001';
  const dv = (nums: string, pesos: number[]) => {
    const s = pesos.reduce((a, p, i) => a + p * Number(nums[i]), 0) % 11;
    return s < 2 ? 0 : 11 - s;
  };
  const d1 = dv(base, [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  const d2 = dv(base + d1, [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  return `${base}${d1}${d2}`;
}
const CNPJ = cnpjDoTeste();
let tenantId: string;
let outroTenant: string;
let eventId: string;

beforeAll(async () => {
  const [t] = await linhas(sql`
    insert into tenants (slug, nome, razao_social, cnpj, email)
    values (${`pc-${sufixo}`}, 'Casa Contas', 'Casa Contas Eventos LTDA', ${CNPJ}, 'pc@t.local') returning id
  `);
  tenantId = t!.id as string;
  const [o] = await linhas(sql`insert into tenants (slug, nome, email) values (${`pc2-${sufixo}`}, 'Outra', 'o@t.local') returning id`);
  outroTenant = o!.id as string;
  const [v] = await linhas(sql`
    insert into venues (tenant_id, nome, cidade, uf, capacidade_maxima)
    values (${tenantId}, 'Salão', 'São Paulo', 'SP', 800) returning id
  `);
  const [e] = await linhas(sql`
    insert into events (tenant_id, venue_id, slug, titulo, data_inicio, data_fim, capacidade, status, controla_saida)
    values (${tenantId}, ${v!.id as string}, ${`ev-pc-${sufixo}`}, 'Festa das Contas',
            now() - interval '1 day', now() - interval '1 day' + interval '6 hours', 500, 'encerrado', true)
    returning id
  `);
  eventId = e!.id as string;
  const [inteira] = await linhas(sql`
    insert into ticket_types (tenant_id, event_id, nome, preco_centavos, quantidade_total, vendas_inicio, vendas_fim, tipo, ordem)
    values (${tenantId}, ${eventId}, 'Pista', 10000, 100, now() - interval '10 days', now() - interval '2 days', 'inteira', 1)
    returning id
  `);
  const [meia] = await linhas(sql`
    insert into ticket_types (tenant_id, event_id, nome, preco_centavos, quantidade_total, vendas_inicio, vendas_fim, tipo, ordem)
    values (${tenantId}, ${eventId}, 'Pista meia', 5000, 100, now() - interval '10 days', now() - interval '2 days', 'meia', 2)
    returning id
  `);

  // 1 pedido online: 2 inteiras (R$ 200 + R$ 20 de conveniência).
  // 1 pedido de balcão em dinheiro: 1 meia (R$ 50).
  const pedidos: [string, number, number, number, string, string | null, string][] = [
    [inteira!.id as string, 2, 20000, 2000, 'online', null, 'pix'],
    [meia!.id as string, 1, 5000, 0, 'pdv', 'dinheiro', 'pix'],
  ];
  let num = 0;
  const tickets: string[] = [];
  for (const [tt, qtd, sub, conv, canal, externo, metodo] of pedidos) {
    num += 1;
    const [ped] = await linhas(sql`
      insert into orders (tenant_id, event_id, numero, comprador_nome, comprador_email, comprador_cpf,
                          subtotal_centavos, conveniencia_centavos, total_centavos,
                          valor_produtor_centavos, valor_operador_centavos,
                          taxa_conveniencia_bps_snapshot, comissao_bps_snapshot, status, idempotency_key,
                          canal, metodo_externo, metodo, provider_transaction_id, pago_em)
      values (${tenantId}, ${eventId}, ${num}, 'Maria Compradora', 'maria.secreta@t.local', '52998224725',
              ${sub}, ${conv}, ${sub + conv}, ${sub}, ${conv}, 1000, 0, 'paid', ${`pc_${sufixo}_${num}`},
              ${canal}, ${externo}, ${canal === 'online' ? metodo : null},
              ${canal === 'online' ? `fake_pc_${sufixo}_${num}` : null}, now() - interval '3 days')
      returning id
    `);
    await db.execute(sql`
      insert into order_items (tenant_id, order_id, ticket_type_id, quantidade, preco_unitario_centavos_snapshot)
      values (${tenantId}, ${ped!.id as string}, ${tt}, ${qtd}, ${sub / qtd})
    `);
    for (let k = 0; k < qtd; k++) {
      const [tk] = await linhas(sql`
        insert into tickets (tenant_id, event_id, order_id, ticket_type_id, codigo, token_hash, titular_nome, status)
        values (${tenantId}, ${eventId}, ${ped!.id as string}, ${tt},
                ${`PC${sufixo}${num}${k}`.toUpperCase()}, ${`h_pc_${sufixo}_${num}_${k}`}, 'Maria Compradora', 'valido')
        returning id
      `);
      tickets.push(tk!.id as string);
    }
  }

  // Portaria: ingresso 0 entra, sai e volta (2 check-ins); ingresso 1 entra
  // uma vez, sem internet; ingresso 2 não aparece.
  const mov = async (ticket: string, tipo: 'entrada' | 'saida', minutos: number, origem = 'online') =>
    db.execute(sql`
      insert into ticket_movimentos (tenant_id, event_id, ticket_id, tipo, em, device_id, origem)
      values (${tenantId}, ${eventId}, ${ticket}, ${tipo}, now() - interval '1 day' + ${`${minutos} minutes`}::interval,
              'portao-1', ${origem})
    `);
  await mov(tickets[0]!, 'entrada', 10);
  await mov(tickets[0]!, 'saida', 40);
  await mov(tickets[0]!, 'entrada', 70);
  await mov(tickets[1]!, 'entrada', 20, 'offline');
  await db.execute(sql`update tickets set entradas_count = 2, status = 'usado', dentro = true, checked_in_em = now() - interval '1 day', ultima_entrada_em = now() - interval '1 day' where id = ${tickets[0]!}`);
  await db.execute(sql`update tickets set entradas_count = 1, status = 'usado', dentro = true, checked_in_em = now() - interval '1 day', ultima_entrada_em = now() - interval '1 day' where id = ${tickets[1]!}`);
});

afterAll(async () => {
  await conexao.end();
});

describe('prestação de contas do evento', () => {
  it('soma vendas, financeiro e check-ins com reentrada', async () => {
    const p = (await montarPrestacaoDeContas(tenantId, eventId))!;
    expect(p.produtor).toMatchObject({ razaoSocial: 'Casa Contas Eventos LTDA', cnpj: CNPJ });
    expect(p.vendas.porTipo).toEqual([
      expect.objectContaining({ nome: 'Pista', vendidos: 2, brutoCentavos: 20_000, ativos: 2 }),
      expect.objectContaining({ nome: 'Pista meia', tipo: 'meia', vendidos: 1, brutoCentavos: 5_000 }),
    ]);
    expect(p.financeiro).toMatchObject({
      pedidosPagos: 2,
      brutoCentavos: 27_000,
      brutoOnlineCentavos: 22_000,
      brutoBilheteriaCentavos: 5_000,
      convenienciaCentavos: 2_000,
    });
    expect(p.vendas.porCanal).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ canal: 'online', meio: 'pix', ingressos: 2, brutoCentavos: 22_000 }),
        expect.objectContaining({ canal: 'pdv', meio: 'dinheiro', ingressos: 1, brutoCentavos: 5_000 }),
      ]),
    );
    expect(p.portaria).toMatchObject({
      ingressosAtivos: 3,
      checkIns: 3,
      pessoasQueEntraram: 2,
      reentradas: 1,
      saidas: 1,
      naoCompareceram: 1,
      comparecimentoBps: 6_666,
      registradosOffline: 1,
      picoLotacao: 2,
    });
    expect(p.portaria.porAparelho).toEqual([{ aparelho: 'portao-1', checkIns: 3, saidas: 1 }]);
    expect(p.meiaEntrada.porCategoria).toEqual([
      { tipo: 'inteira', ingressos: 2 },
      { tipo: 'meia', ingressos: 1 },
    ]);
  });

  it('não leva dado pessoal de comprador, nem no documento nem na planilha', async () => {
    const p = (await montarPrestacaoDeContas(tenantId, eventId))!;
    const tudo = JSON.stringify(p) + prestacaoEmCsv(p, codigoDeVerificacao(p));
    expect(tudo).not.toContain('maria.secreta');
    expect(tudo).not.toContain('52998224725');
    expect(tudo).not.toContain('Maria Compradora');
  });

  it('evento de outro produtor não aparece', async () => {
    expect(await montarPrestacaoDeContas(outroTenant, eventId)).toBeNull();
  });

  it('planilha abre no Excel em português e traz o código', async () => {
    const p = (await montarPrestacaoDeContas(tenantId, eventId))!;
    const codigo = codigoDeVerificacao(p);
    expect(codigo).toMatch(/^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/);
    const csv = prestacaoEmCsv(p, codigo);
    expect(csv.startsWith('﻿')).toBe(true);
    expect(csv).toContain(`Código de verificação;${codigo}`);
    expect(csv).toContain('Check-ins (entradas registradas);3');
    expect(csv).toContain('Bruto total;270,00');
  });

  it('código muda quando um número muda', async () => {
    const p = (await montarPrestacaoDeContas(tenantId, eventId))!;
    const alterado = { ...p, financeiro: { ...p.financeiro, brutoCentavos: p.financeiro.brutoCentavos + 1 } };
    expect(codigoDeVerificacao(alterado)).not.toBe(codigoDeVerificacao(p));
    expect(codigoDeVerificacao({ ...p })).toBe(codigoDeVerificacao(p));
  });

  it('reais na planilha sem ponto flutuante', () => {
    expect(reaisPlanilha(123_456_789)).toBe('1.234.567,89');
    expect(reaisPlanilha(5)).toBe('0,05');
    expect(reaisPlanilha(-1_050)).toBe('-10,50');
  });
});

describe('regressões da revisão (revisor-dinheiro)', () => {
  let ev2: string;
  let listaNome: string;

  beforeAll(async () => {
    const [v] = await linhas(sql`select id from venues where tenant_id = ${tenantId} limit 1`);
    // Título malicioso e evento SEM controle de saída (o padrão).
    const [e] = await linhas(sql`
      insert into events (tenant_id, venue_id, slug, titulo, data_inicio, data_fim, capacidade, status)
      values (${tenantId}, ${v!.id as string}, ${`ev-pc2-${sufixo}`}, '=1+1',
              now() - interval '1 day', now() - interval '1 day' + interval '6 hours', 500, 'encerrado')
      returning id
    `);
    ev2 = e!.id as string;
    const [tt] = await linhas(sql`
      insert into ticket_types (tenant_id, event_id, nome, preco_centavos, quantidade_total, vendas_inicio, vendas_fim)
      values (${tenantId}, ${ev2}, 'Pista', 10000, 100, now() - interval '10 days', now() - interval '2 days')
      returning id
    `);
    listaNome = '@SUM(1+1)';
    await db.execute(sql`insert into guest_lists (tenant_id, event_id, nome, cota) values (${tenantId}, ${ev2}, ${listaNome}, 10)`);

    const pedido = async (num: number, total: number, status: string, canal: string, externo: string | null) => {
      const [o] = await linhas(sql`
        insert into orders (tenant_id, event_id, numero, comprador_nome, comprador_email, comprador_cpf,
                            subtotal_centavos, conveniencia_centavos, total_centavos,
                            valor_produtor_centavos, valor_operador_centavos,
                            taxa_conveniencia_bps_snapshot, comissao_bps_snapshot, status, idempotency_key,
                            canal, metodo_externo, metodo, provider_transaction_id, pago_em)
        values (${tenantId}, ${ev2}, ${num}, 'X', 'x@t.local', '52998224725', ${total}, 0, ${total}, ${total}, 0, 0, 0,
                ${status}, ${`pc2_${sufixo}_${num}`}, ${canal}, ${externo},
                ${canal === 'online' ? 'pix' : null}, ${canal === 'online' ? `fake_pc2_${sufixo}_${num}` : null},
                now() - interval '3 days')
        returning id
      `);
      // Como em produção (lib/listas.ts): convidado de lista não grava order_items.
      if (canal !== 'lista') {
        await db.execute(sql`
          insert into order_items (tenant_id, order_id, ticket_type_id, quantidade, preco_unitario_centavos_snapshot)
          values (${tenantId}, ${o!.id as string}, ${tt!.id as string}, 1, ${total})
        `);
      }
      const [tk] = await linhas(sql`
        insert into tickets (tenant_id, event_id, order_id, ticket_type_id, codigo, token_hash, titular_nome, status,
                             entradas_count, checked_in_em, ultima_entrada_em, dentro)
        values (${tenantId}, ${ev2}, ${o!.id as string}, ${tt!.id as string}, ${`PD${sufixo}${num}`.toUpperCase()},
                ${`h_pc2_${sufixo}_${num}`}, 'X', 'usado', 1, now() - interval '1 day', now() - interval '1 day', true)
        returning id
      `);
      await db.execute(sql`
        insert into ticket_movimentos (tenant_id, event_id, ticket_id, tipo, em)
        values (${tenantId}, ${ev2}, ${tk!.id as string}, 'entrada', now() - interval '1 day')
      `);
    };
    await pedido(101, 10_000, 'paid', 'online', null);
    await pedido(102, 11_000, 'chargeback', 'online', null); // contestado, sem linha em `chargebacks`
    await pedido(103, 0, 'paid', 'lista', 'cortesia'); // convidado da lista
  });

  it('contestação vem do status do pedido, como no Financeiro', async () => {
    const p = (await montarPrestacaoDeContas(tenantId, ev2))!;
    expect(p.financeiro.chargebacks).toEqual({ quantidade: 1, valorCentavos: 11_000 });
  });

  it('contestação desconta o que já tinha sido devolvido', async () => {
    const [o] = await linhas(sql`select id from orders where tenant_id = ${tenantId} and event_id = ${ev2} and numero = 102`);
    await db.execute(sql`
      insert into refunds (tenant_id, order_id, motivo, valor_centavos, status, idempotency_key)
      values (${tenantId}, ${o!.id as string}, 'buyer_request', 1_000, 'succeeded', ${`rf-pc2-${sufixo}`})
    `);
    const p = (await montarPrestacaoDeContas(tenantId, ev2))!;
    expect(p.financeiro.chargebacks).toEqual({ quantidade: 1, valorCentavos: 10_000 });
  });

  it('convidado de lista e cortesia não contam como pedido pago nem ingresso vendido', async () => {
    const p = (await montarPrestacaoDeContas(tenantId, ev2))!;
    expect(p.financeiro.pedidosPagos).toBe(2);
    expect(p.vendas.porTipo[0]).toMatchObject({ vendidos: 2, cortesias: 1 });
  });

  it('sem controle de saída, o pico de lotação não é medido', async () => {
    const p = (await montarPrestacaoDeContas(tenantId, ev2))!;
    expect(p.portaria.checkIns).toBe(3);
    expect(p.portaria.picoLotacao).toBeNull();
    expect(prestacaoEmCsv(p, 'X')).toContain('não medido');
  });

  it('texto que começa com = + - @ não vira fórmula no Excel', async () => {
    const p = (await montarPrestacaoDeContas(tenantId, ev2))!;
    const csv = prestacaoEmCsv(p, 'X');
    expect(csv).toContain(`Evento;"'=1+1"`);
    expect(csv).toContain(`"'${listaNome}"`);
    expect(csv).not.toMatch(/(^|;)[=+@]/m);
    // Número negativo continua número.
    expect(csv).not.toContain("'-");
  });

  it('celulaCsv: texto perigoso vira texto; dinheiro negativo continua número', () => {
    expect(celulaCsv('+5')).toBe(`"'+5"`);
    expect(celulaCsv('-x')).toBe(`"'-x"`);
    expect(celulaCsv('\tA')).toBe(`"'\tA"`);
    expect(celulaCsv({ numero: reaisPlanilha(-12_345) })).toBe('-123,45');
    expect(celulaCsv(-3)).toBe('-3');
  });

  it('tabela por canal fecha com pedidos pagos', async () => {
    const p = (await montarPrestacaoDeContas(tenantId, ev2))!;
    expect(p.vendas.porCanal.reduce((s, c) => s + c.pedidos, 0)).toBe(p.financeiro.pedidosPagos);
  });
});
