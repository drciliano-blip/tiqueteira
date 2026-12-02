/**
 * Prestação de contas do evento — ADR-028.
 *
 * O documento que o produtor entrega a órgão público, sócio, patrocinador ou
 * cliente: identificação, vendas (borderô), financeiro, meia-entrada,
 * cortesias, portaria com os check-ins, e as ocorrências (cancelamento,
 * estornos, solicitações). Tudo leitura.
 *
 * Três regras:
 * - **Só totais, nenhum dado pessoal de comprador.** O relatório sai da
 *   plataforma por e-mail; CPF e e-mail de terceiro não vão junto (LGPD). A
 *   lista nominal continua na tela Público, com permissão e trilha própria.
 * - **Dinheiro somado no banco, em centavos inteiros.** Nada de dividir em
 *   JavaScript.
 * - **Cada emissão deixa rastro**: quem, quando, em que formato, e um código
 *   que identifica o conteúdo exato daquela emissão (`codigoDeVerificacao`).
 */
import 'server-only';

import { createHash } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { serviceDb, withTenant } from '@/db/client';
import { auditLog } from '@/db/schema';
import { curvaDaNoite } from '@/lib/relatorios';

type Linha = Record<string, unknown>;
const n = (v: unknown) => Number(v ?? 0);
const d = (v: unknown) => (v ? new Date(String(v)) : null);

export type PrestacaoDeContas = {
  emitidoEm: Date;
  evento: {
    titulo: string;
    inicio: Date;
    fim: Date;
    status: string;
    capacidade: number;
    classificacaoEtaria: string | null;
    canceladoEm: Date | null;
    canceladoMotivo: string | null;
    local: { nome: string; endereco: string | null; cidade: string | null; uf: string | null; capacidadeMaxima: number };
  };
  produtor: { nome: string; razaoSocial: string | null; cnpj: string | null };
  vendas: {
    porTipo: {
      nome: string;
      lote: number | null;
      tipo: string;
      precoCentavos: number;
      vendidos: number;
      /** Ingressos de lista de convidados ou cortesia: saíram sem venda. */
      cortesias: number;
      brutoCentavos: number;
      ativos: number;
      cancelados: number;
    }[];
    porCanal: { canal: string; meio: string; pedidos: number; ingressos: number; brutoCentavos: number }[];
    primeiraVenda: Date | null;
    ultimaVenda: Date | null;
  };
  financeiro: {
    pedidosPagos: number;
    brutoCentavos: number;
    brutoOnlineCentavos: number;
    brutoBilheteriaCentavos: number;
    descontosCentavos: number;
    convenienciaCentavos: number;
    operadorCentavos: number;
    produtorCentavos: number;
    devolucoes: { quantidade: number; valorCentavos: number; emAndamentoCentavos: number };
    /** Pedidos contestados no cartão: o valor que não foi devolvido antes da contestação. */
    chargebacks: { quantidade: number; valorCentavos: number };
    repasses: {
      tranche: string;
      metodo: string;
      status: string;
      dataPrevista: Date | null;
      dataEfetiva: Date | null;
      liberadoCentavos: number;
      retidoCentavos: number;
    }[];
  };
  meiaEntrada: {
    cotaBps: number | null;
    porCategoria: { tipo: string; ingressos: number }[];
    totalIngressos: number;
  };
  cortesias: {
    ingressosCortesia: number;
    listas: { nome: string; responsavel: string | null; cota: number | null; nomes: number; emitidos: number; entraram: number }[];
  };
  portaria: {
    ingressosAtivos: number;
    pessoasQueEntraram: number;
    naoCompareceram: number;
    /** Comparecimento em basis points. */
    comparecimentoBps: number;
    checkIns: number;
    saidas: number;
    reentradas: number;
    registradosOffline: number;
    primeiraEntrada: Date | null;
    ultimaEntrada: Date | null;
    /** Null quando o evento não registra saída: sem saída, não há como saber quantos estavam dentro. */
    picoLotacao: number | null;
    /** Início da faixa de 15 minutos em que ocorreu o pico. */
    picoEm: Date | null;
    porTipo: { nome: string; ativos: number; entraram: number }[];
    porAparelho: { aparelho: string; checkIns: number; saidas: number }[];
    porOperador: { operador: string; checkIns: number }[];
  };
  ocorrencias: {
    estornos: {
      em: Date;
      problema: string;
      modalidade: string;
      percentualBps: number | null;
      justificativa: string;
      status: string;
      pedidos: number;
      valorCentavos: number;
    }[];
    solicitacoes: { tipo: string; status: string; quantidade: number }[];
    transferencias: number;
  };
};

export async function montarPrestacaoDeContas(
  tenantId: string,
  eventId: string,
): Promise<PrestacaoDeContas | null> {
  const r = await withTenant(tenantId, async (tx) => {
    const q = async (consulta: ReturnType<typeof sql>) => (await tx.execute(consulta)) as unknown as Linha[];

    const [ev] = await q(sql`
      select e.titulo, e.data_inicio, e.data_fim, e.status, e.capacidade, e.classificacao_etaria,
             e.cancelado_em, e.cancelado_motivo, e.cota_meia_bps, e.controla_saida,
             v.nome as local_nome, v.endereco, v.cidade, v.uf, v.capacidade_maxima,
             t.nome as produtor_nome, t.razao_social, t.cnpj
        from events e
        join venues v on v.id = e.venue_id and v.tenant_id = e.tenant_id
        join tenants t on t.id = e.tenant_id
       where e.id = ${eventId} and e.tenant_id = ${tenantId}
    `);
    if (!ev) return null;

    // Pedido que chegou a ser pago, inclusive os devolvidos depois: o
    // borderô mostra o que foi vendido; as devoluções aparecem à parte.
    const PAGOS = sql`o.tenant_id = ${tenantId} and o.event_id = ${eventId} and o.pago_em is not null
                      and o.status in ('paid', 'partially_refunded', 'refunded', 'chargeback')`;
    // Convidado de lista e cortesia: o ingresso existe, mas não houve venda.
    const CORTESIA = sql`(o.canal = 'lista' or o.metodo_externo is not distinct from 'cortesia')`;

    const porTipo = await q(sql`
      select tt.nome, tt.lote, tt.tipo, tt.preco_centavos,
             coalesce((select sum(oi.quantidade) from order_items oi join orders o on o.id = oi.order_id
                        where oi.ticket_type_id = tt.id and ${PAGOS} and not ${CORTESIA}), 0)::int as vendidos,
             -- Por ingresso emitido: o convidado de lista não grava order_items (lib/listas.ts).
             (select count(*) from tickets t join orders o on o.id = t.order_id and o.tenant_id = t.tenant_id
               where t.ticket_type_id = tt.id and ${PAGOS} and ${CORTESIA})::int as cortesias,
             coalesce((select sum(oi.quantidade * oi.preco_unitario_centavos_snapshot)
                         from order_items oi join orders o on o.id = oi.order_id
                        where oi.ticket_type_id = tt.id and ${PAGOS} and not ${CORTESIA}), 0)::bigint as bruto,
             (select count(*) from tickets t where t.ticket_type_id = tt.id and t.tenant_id = tt.tenant_id
                 and t.status in ('valido', 'usado'))::int as ativos,
             (select count(*) from tickets t where t.ticket_type_id = tt.id and t.tenant_id = tt.tenant_id
                 and t.status = 'cancelado')::int as cancelados
        from ticket_types tt
       where tt.event_id = ${eventId} and tt.tenant_id = ${tenantId}
       order by tt.ordem, tt.nome
    `);

    const porCanal = await q(sql`
      select o.canal::text as canal,
             coalesce(o.metodo_externo::text, o.metodo::text, 'sem pagamento') as meio,
             count(*)::int as pedidos,
             coalesce(sum((select sum(oi.quantidade) from order_items oi where oi.order_id = o.id)), 0)::int as ingressos,
             coalesce(sum(o.total_centavos), 0)::bigint as bruto
        from orders o
       where ${PAGOS} and not ${CORTESIA} -- cortesia e lista ficam na coluna própria do borderô
       group by 1, 2
       order by 1, 2
    `);

    const [fin] = await q(sql`
      select (count(*) filter (where not ${CORTESIA}))::int as pedidos,
             coalesce(sum(o.total_centavos), 0)::bigint as bruto,
             coalesce(sum(o.total_centavos) filter (where o.canal = 'online'), 0)::bigint as bruto_online,
             coalesce(sum(o.total_centavos) filter (where o.canal <> 'online'), 0)::bigint as bruto_balcao,
             coalesce(sum(o.desconto_centavos), 0)::bigint as descontos,
             coalesce(sum(o.conveniencia_centavos), 0)::bigint as conveniencia,
             coalesce(sum(o.valor_operador_centavos), 0)::bigint as operador,
             coalesce(sum(o.valor_produtor_centavos), 0)::bigint as produtor,
             min(o.pago_em) as primeira, max(o.pago_em) as ultima
        from orders o
       where ${PAGOS}
    `);

    const [dev] = await q(sql`
      select count(*) filter (where r.status = 'succeeded')::int as quantidade,
             coalesce(sum(r.valor_centavos) filter (where r.status = 'succeeded'), 0)::bigint as valor,
             coalesce(sum(r.valor_centavos) filter (where r.status = 'processing'), 0)::bigint as andamento
        from refunds r join orders o on o.id = r.order_id and o.tenant_id = r.tenant_id
       where r.tenant_id = ${tenantId} and o.event_id = ${eventId}
    `);

    // Contestação pelo status do pedido, como o Financeiro e o repasse
    // (domain/payout.ts): o que foi contestado é o total menos o já devolvido.
    const [cb] = await q(sql`
      select count(*)::int as quantidade,
             coalesce(sum(o.total_centavos - coalesce((
               select sum(r.valor_centavos) from refunds r
                where r.order_id = o.id and r.tenant_id = o.tenant_id and r.status = 'succeeded'), 0)), 0)::bigint as valor
        from orders o
       where ${PAGOS} and o.status = 'chargeback'
    `);

    const repasses = await q(sql`
      select tranche::text, metodo::text, status::text, data_prevista, data_efetiva,
             liberado_centavos, retido_centavos
        from payouts
       where tenant_id = ${tenantId} and event_id = ${eventId}
       order by data_prevista, tranche
    `);

    const meia = await q(sql`
      select tt.tipo::text as tipo, count(t.id)::int as ingressos
        from tickets t join ticket_types tt on tt.id = t.ticket_type_id and tt.tenant_id = t.tenant_id
       where t.tenant_id = ${tenantId} and t.event_id = ${eventId} and t.status in ('valido', 'usado')
       group by 1 order by 1
    `);

    const listas = await q(sql`
      select gl.nome, gl.promoter_nome as responsavel, gl.cota,
             count(ge.id)::int as nomes,
             count(ge.ticket_id)::int as emitidos,
             count(ge.usado_em)::int as entraram
        from guest_lists gl
        left join guest_list_entries ge on ge.guest_list_id = gl.id and ge.tenant_id = gl.tenant_id
       where gl.tenant_id = ${tenantId} and gl.event_id = ${eventId}
       group by gl.id, gl.nome, gl.promoter_nome, gl.cota
       order by gl.nome
    `);

    const [port] = await q(sql`
      select count(*) filter (where t.status in ('valido', 'usado'))::int as ativos,
             count(*) filter (where t.entradas_count > 0)::int as entraram,
             count(*) filter (where t.status = 'transferido')::int as transferidos
        from tickets t
       where t.tenant_id = ${tenantId} and t.event_id = ${eventId}
    `);

    const [mov] = await q(sql`
      select count(*) filter (where tipo = 'entrada')::int as entradas,
             count(*) filter (where tipo = 'saida')::int as saidas,
             count(*) filter (where origem = 'offline')::int as offline,
             min(em) filter (where tipo = 'entrada') as primeira,
             max(em) filter (where tipo = 'entrada') as ultima
        from ticket_movimentos
       where tenant_id = ${tenantId} and event_id = ${eventId}
    `);

    const portariaPorTipo = await q(sql`
      select tt.nome,
             count(*) filter (where t.status in ('valido', 'usado'))::int as ativos,
             count(*) filter (where t.entradas_count > 0)::int as entraram
        from tickets t join ticket_types tt on tt.id = t.ticket_type_id and tt.tenant_id = t.tenant_id
       where t.tenant_id = ${tenantId} and t.event_id = ${eventId}
       group by tt.id, tt.nome, tt.ordem order by tt.ordem, tt.nome
    `);

    const porAparelho = await q(sql`
      select coalesce(device_id, 'não identificado') as aparelho,
             count(*) filter (where tipo = 'entrada')::int as entradas,
             count(*) filter (where tipo = 'saida')::int as saidas
        from ticket_movimentos
       where tenant_id = ${tenantId} and event_id = ${eventId}
       group by 1 order by 2 desc
    `);

    const porOperador = await q(sql`
      select operador_id, count(*)::int as entradas
        from ticket_movimentos
       where tenant_id = ${tenantId} and event_id = ${eventId} and tipo = 'entrada'
       group by 1 order by 2 desc
    `);

    const estornos = await q(sql`
      select criado_em, problema::text, modalidade, percentual_bps, justificativa, status::text,
             pedidos_devolvidos, valor_devolvido_centavos
        from estornos_evento
       where tenant_id = ${tenantId} and event_id = ${eventId}
       order by criado_em
    `);

    const solicitacoes = await q(sql`
      select s.tipo::text as tipo, s.status::text as status, count(*)::int as quantidade
        from solicitacoes s join orders o on o.id = s.order_id and o.tenant_id = s.tenant_id
       where s.tenant_id = ${tenantId} and o.event_id = ${eventId}
       group by 1, 2 order by 1, 2
    `);

    return {
      ev, porTipo, porCanal, fin: fin!, dev: dev!, cb: cb!, repasses, meia, listas,
      port: port!, mov: mov!, portariaPorTipo, porAparelho, porOperador, estornos, solicitacoes,
    };
  });
  if (!r) return null;

  /**
   * Nome de quem operou a porta: é da equipe do produtor, não comprador.
   * `users` não é legível pelo papel da aplicação (RLS); vem pelo de serviço,
   * só os ids que este evento registrou.
   */
  const idsOperadores = r.porOperador.map((l) => l.operador_id).filter((x): x is string => typeof x === 'string');
  const nomes = new Map<string, string>();
  if (idsOperadores.length > 0) {
    const us = (await serviceDb().execute(
      sql`select id, nome from users where id in ${idsOperadores}`,
    )) as unknown as { id: string; nome: string }[];
    for (const u of us) nomes.set(u.id, u.nome);
  }

  // Sem registro de saída, "pessoas dentro" só cresce: não é lotação.
  const controlaSaida = r.ev.controla_saida === true;
  const noite = controlaSaida ? await curvaDaNoite(tenantId, eventId) : [];
  const pico = noite.reduce<{ dentro: number; em: Date | null }>(
    (m, p) => (p.dentro > m.dentro ? { dentro: p.dentro, em: p.em } : m),
    { dentro: 0, em: null },
  );

  const ativos = n(r.port.ativos);
  const entraram = n(r.port.entraram);
  const checkIns = n(r.mov.entradas);
  const ativosPorTipoMeia = r.meia.reduce((s, l) => s + n(l.ingressos), 0);

  return {
    emitidoEm: new Date(),
    evento: {
      titulo: String(r.ev.titulo),
      inicio: d(r.ev.data_inicio)!,
      fim: d(r.ev.data_fim)!,
      status: String(r.ev.status),
      capacidade: n(r.ev.capacidade),
      classificacaoEtaria: (r.ev.classificacao_etaria as string | null) ?? null,
      canceladoEm: d(r.ev.cancelado_em),
      canceladoMotivo: (r.ev.cancelado_motivo as string | null) ?? null,
      local: {
        nome: String(r.ev.local_nome),
        endereco: (r.ev.endereco as string | null) ?? null,
        cidade: (r.ev.cidade as string | null) ?? null,
        uf: (r.ev.uf as string | null) ?? null,
        capacidadeMaxima: n(r.ev.capacidade_maxima),
      },
    },
    produtor: {
      nome: String(r.ev.produtor_nome),
      razaoSocial: (r.ev.razao_social as string | null) ?? null,
      cnpj: (r.ev.cnpj as string | null) ?? null,
    },
    vendas: {
      porTipo: r.porTipo.map((l) => ({
        nome: String(l.nome),
        lote: l.lote === null || l.lote === undefined ? null : n(l.lote),
        tipo: String(l.tipo),
        precoCentavos: n(l.preco_centavos),
        vendidos: n(l.vendidos),
        cortesias: n(l.cortesias),
        brutoCentavos: n(l.bruto),
        ativos: n(l.ativos),
        cancelados: n(l.cancelados),
      })),
      porCanal: r.porCanal.map((l) => ({
        canal: String(l.canal),
        meio: String(l.meio),
        pedidos: n(l.pedidos),
        ingressos: n(l.ingressos),
        brutoCentavos: n(l.bruto),
      })),
      primeiraVenda: d(r.fin.primeira),
      ultimaVenda: d(r.fin.ultima),
    },
    financeiro: {
      pedidosPagos: n(r.fin.pedidos),
      brutoCentavos: n(r.fin.bruto),
      brutoOnlineCentavos: n(r.fin.bruto_online),
      brutoBilheteriaCentavos: n(r.fin.bruto_balcao),
      descontosCentavos: n(r.fin.descontos),
      convenienciaCentavos: n(r.fin.conveniencia),
      operadorCentavos: n(r.fin.operador),
      produtorCentavos: n(r.fin.produtor),
      devolucoes: {
        quantidade: n(r.dev.quantidade),
        valorCentavos: n(r.dev.valor),
        emAndamentoCentavos: n(r.dev.andamento),
      },
      chargebacks: {
        quantidade: n(r.cb.quantidade),
        valorCentavos: n(r.cb.valor),
      },
      repasses: r.repasses.map((l) => ({
        tranche: String(l.tranche),
        metodo: String(l.metodo),
        status: String(l.status),
        dataPrevista: d(l.data_prevista),
        dataEfetiva: d(l.data_efetiva),
        liberadoCentavos: n(l.liberado_centavos),
        retidoCentavos: n(l.retido_centavos),
      })),
    },
    meiaEntrada: {
      cotaBps: r.ev.cota_meia_bps === null || r.ev.cota_meia_bps === undefined ? null : n(r.ev.cota_meia_bps),
      porCategoria: r.meia.map((l) => ({ tipo: String(l.tipo), ingressos: n(l.ingressos) })),
      totalIngressos: ativosPorTipoMeia,
    },
    cortesias: {
      ingressosCortesia: n(r.meia.find((l) => l.tipo === 'cortesia')?.ingressos),
      listas: r.listas.map((l) => ({
        nome: String(l.nome),
        responsavel: (l.responsavel as string | null) ?? null,
        cota: l.cota === null || l.cota === undefined ? null : n(l.cota),
        nomes: n(l.nomes),
        emitidos: n(l.emitidos),
        entraram: n(l.entraram),
      })),
    },
    portaria: {
      ingressosAtivos: ativos,
      pessoasQueEntraram: entraram,
      naoCompareceram: Math.max(0, ativos - entraram),
      comparecimentoBps: ativos === 0 ? 0 : Math.floor((entraram * 10_000) / ativos),
      checkIns,
      saidas: n(r.mov.saidas),
      reentradas: Math.max(0, checkIns - entraram),
      registradosOffline: n(r.mov.offline),
      primeiraEntrada: d(r.mov.primeira),
      ultimaEntrada: d(r.mov.ultima),
      picoLotacao: controlaSaida ? pico.dentro : null,
      picoEm: controlaSaida ? pico.em : null,
      porTipo: r.portariaPorTipo.map((l) => ({ nome: String(l.nome), ativos: n(l.ativos), entraram: n(l.entraram) })),
      porAparelho: r.porAparelho.map((l) => ({
        aparelho: String(l.aparelho),
        checkIns: n(l.entradas),
        saidas: n(l.saidas),
      })),
      porOperador: r.porOperador.map((l) => ({
        operador: (typeof l.operador_id === 'string' && nomes.get(l.operador_id)) || 'não identificado',
        checkIns: n(l.entradas),
      })),
    },
    ocorrencias: {
      estornos: r.estornos.map((l) => ({
        em: d(l.criado_em)!,
        problema: String(l.problema),
        modalidade: String(l.modalidade),
        percentualBps: l.percentual_bps === null || l.percentual_bps === undefined ? null : n(l.percentual_bps),
        justificativa: String(l.justificativa),
        status: String(l.status),
        pedidos: n(l.pedidos_devolvidos),
        valorCentavos: n(l.valor_devolvido_centavos),
      })),
      solicitacoes: r.solicitacoes.map((l) => ({
        tipo: String(l.tipo),
        status: String(l.status),
        quantidade: n(l.quantidade),
      })),
      transferencias: n(r.port.transferidos),
    },
  };
}

/**
 * Código que identifica o conteúdo exato de uma emissão: o mesmo relatório,
 * emitido no mesmo instante, dá o mesmo código; qualquer número alterado,
 * outro código. Fica na trilha de auditoria — a plataforma confere se um PDF
 * apresentado por terceiro saiu mesmo daqui.
 */
export function codigoDeVerificacao(p: PrestacaoDeContas): string {
  const h = createHash('sha256').update(JSON.stringify(p)).digest('hex').slice(0, 16).toUpperCase();
  return h.match(/.{4}/g)!.join('-');
}

/** Registra a emissão. Sem isso, "quem tirou este relatório?" fica sem resposta. */
export async function registrarEmissao(input: {
  tenantId: string;
  eventId: string;
  userId: string;
  codigo: string;
  formato: 'pdf' | 'planilha';
  pelaPlataforma: boolean;
}): Promise<void> {
  await serviceDb().insert(auditLog).values({
    tenantId: input.tenantId,
    userId: input.userId,
    acao: 'prestacao_contas_emitida',
    entidade: 'events',
    entidadeId: input.eventId,
    depois: { codigo: input.codigo, formato: input.formato, pelaPlataforma: input.pelaPlataforma },
  });
}

// ---------------------------------------------------------------------------
// Rótulos e planilha
// ---------------------------------------------------------------------------

export const ROTULO_CANAL: Record<string, string> = {
  online: 'Online',
  pdv: 'Bilheteria',
  lista: 'Lista de convidados',
};

export const ROTULO_MEIO: Record<string, string> = {
  pix: 'Pix',
  credit_card: 'Cartão de crédito',
  dinheiro: 'Dinheiro',
  debito: 'Cartão de débito',
  credito: 'Cartão de crédito (maquininha)',
  cortesia: 'Cortesia',
  outro: 'Outro',
  'sem pagamento': 'Sem pagamento',
};

export const ROTULO_TIPO_INGRESSO: Record<string, string> = {
  inteira: 'Inteira',
  meia: 'Meia-entrada',
  cortesia: 'Cortesia',
  pcd: 'Pessoa com deficiência',
  idoso: 'Idoso',
};

export const ROTULO_REPASSE: Record<string, string> = {
  scheduled: 'Agendado',
  processing: 'Em processamento',
  released: 'Liberado',
  failed: 'Falhou',
  canceled: 'Cancelado',
};

/** Centavos → "1.234,56", sem divisão de ponto flutuante. */
export function reaisPlanilha(c: number): string {
  const neg = c < 0;
  const abs = Math.abs(c);
  const inteiros = Math.trunc(abs / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${neg ? '-' : ''}${inteiros},${(abs % 100).toString().padStart(2, '0')}`;
}

export const NAO_MEDIDO = 'não medido (evento sem controle de saída)';

/** "23h00–23h15" no horário de Brasília: o pico é medido em faixas de 15 minutos. */
export function faixaDoPico(inicio: Date): string {
  const h = (x: Date) =>
    x.toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' }).replace(':', 'h');
  const data = inicio.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  return `${data} ${h(inicio)}–${h(new Date(inicio.getTime() + 15 * 60_000))}`;
}

/** Basis points → "12,34%". */
export function percentual(bps: number): string {
  return `${Math.trunc(bps / 100)},${(bps % 100).toString().padStart(2, '0')}%`;
}

/** Valor já formatado como número (dinheiro): vai para a célula sem proteção. */
type Numero = { numero: string };
type Celula = string | number | Numero;
const rs = (c: number): Numero => ({ numero: reaisPlanilha(c) });

/**
 * Célula de CSV. Texto que começa com `= + - @`, tab ou CR seria lido pelo
 * Excel/LibreOffice como fórmula (CSV injection): um título de evento ou nome
 * de lista vira comando. Esse texto recebe um apóstrofo na frente e vai entre
 * aspas. Número e dinheiro (`Numero`) passam como estão — "-1.234,56" é número.
 */
export function celulaCsv(v: Celula): string {
  if (typeof v === 'number') return String(v);
  if (typeof v === 'object') return v.numero;
  if (/^[=+\-@\t\r]/.test(v)) return `"'${v.replaceAll('"', '""')}"`;
  return /[";\n\r]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v;
}

/**
 * A mesma prestação em planilha (CSV com `;`, que o Excel em português abre
 * direto), em blocos com título — a contabilidade confere e recalcula.
 */
export function prestacaoEmCsv(p: PrestacaoDeContas, codigo: string): string {
  const dt = (x: Date | null) =>
    x ? x.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }) : '';
  const out: Celula[][] = [];
  const bloco = (titulo: string, cab: string[], linhas: Celula[][]) => {
    out.push([titulo]);
    out.push(cab);
    out.push(...linhas);
    out.push([]);
  };

  bloco('PRESTAÇÃO DE CONTAS DO EVENTO', ['Campo', 'Valor'], [
    ['Evento', p.evento.titulo],
    ['Início', dt(p.evento.inicio)],
    ['Fim', dt(p.evento.fim)],
    ['Local', [p.evento.local.nome, p.evento.local.endereco, p.evento.local.cidade, p.evento.local.uf].filter(Boolean).join(', ')],
    ['Capacidade do evento', p.evento.capacidade],
    ['Capacidade máxima do local', p.evento.local.capacidadeMaxima],
    ['Produtor', p.produtor.razaoSocial ?? p.produtor.nome],
    ['CNPJ', p.produtor.cnpj ?? ''],
    ['Situação', p.evento.status],
    ['Emitido em', dt(p.emitidoEm)],
    ['Código de verificação', codigo],
  ]);

  bloco('VENDAS POR TIPO DE INGRESSO', ['Ingresso', 'Lote', 'Categoria', 'Preço (R$)', 'Vendidos', 'Cortesias e listas', 'Bruto (R$)', 'Válidos', 'Cancelados'],
    p.vendas.porTipo.map((t) => [
      t.nome, t.lote ?? '', ROTULO_TIPO_INGRESSO[t.tipo] ?? t.tipo, rs(t.precoCentavos),
      t.vendidos, t.cortesias, rs(t.brutoCentavos), t.ativos, t.cancelados,
    ]));

  bloco('VENDAS POR CANAL E MEIO DE PAGAMENTO (SEM CORTESIAS E LISTAS)', ['Canal', 'Meio', 'Pedidos', 'Ingressos', 'Bruto (R$)'],
    p.vendas.porCanal.map((c) => [
      ROTULO_CANAL[c.canal] ?? c.canal, ROTULO_MEIO[c.meio] ?? c.meio, c.pedidos, c.ingressos, rs(c.brutoCentavos),
    ]));

  const f = p.financeiro;
  bloco('FINANCEIRO', ['Item', 'Valor (R$)'], [
    ['Pedidos pagos', f.pedidosPagos],
    ['Bruto total', rs(f.brutoCentavos)],
    ['Bruto online', rs(f.brutoOnlineCentavos)],
    ['Bruto bilheteria', rs(f.brutoBilheteriaCentavos)],
    ['Descontos (cupons)', rs(f.descontosCentavos)],
    ['Taxa de conveniência', rs(f.convenienciaCentavos)],
    ['Parcela da plataforma (conveniência + comissão)', rs(f.operadorCentavos)],
    ['Parcela do produtor', rs(f.produtorCentavos)],
    ['Devoluções concluídas', rs(f.devolucoes.valorCentavos)],
    ['Devoluções em andamento', rs(f.devolucoes.emAndamentoCentavos)],
    ['Contestações de cartão (chargeback) — pedidos', f.chargebacks.quantidade],
    ['Contestações de cartão (chargeback) — valor', rs(f.chargebacks.valorCentavos)],
  ]);

  bloco('REPASSES AO PRODUTOR', ['Parcela', 'Meio', 'Situação', 'Data prevista', 'Data efetiva', 'Liberado (R$)', 'Retido (R$)'],
    f.repasses.map((r) => [
      r.tranche, r.metodo, ROTULO_REPASSE[r.status] ?? r.status, dt(r.dataPrevista), dt(r.dataEfetiva),
      rs(r.liberadoCentavos), rs(r.retidoCentavos),
    ]));

  bloco('MEIA-ENTRADA E CATEGORIAS', ['Categoria', 'Ingressos válidos'],
    p.meiaEntrada.porCategoria.map((m) => [ROTULO_TIPO_INGRESSO[m.tipo] ?? m.tipo, m.ingressos]));

  bloco('LISTAS DE CONVIDADOS', ['Lista', 'Responsável', 'Cota', 'Nomes', 'Ingressos emitidos', 'Entraram'],
    p.cortesias.listas.map((l) => [l.nome, l.responsavel ?? '', l.cota ?? '', l.nomes, l.emitidos, l.entraram]));

  const pt = p.portaria;
  bloco('PORTARIA E CHECK-INS', ['Item', 'Valor'], [
    ['Ingressos válidos', pt.ingressosAtivos],
    ['Check-ins (entradas registradas)', pt.checkIns],
    ['Pessoas que entraram', pt.pessoasQueEntraram],
    ['Reentradas', pt.reentradas],
    ['Saídas registradas', pt.saidas],
    ['Não compareceram', pt.naoCompareceram],
    ['Comparecimento', percentual(pt.comparecimentoBps)],
    ['Registrados sem internet (sincronizados depois)', pt.registradosOffline],
    ['Primeira entrada', dt(pt.primeiraEntrada)],
    ['Última entrada', dt(pt.ultimaEntrada)],
    ['Pico de lotação (pessoas dentro)', pt.picoLotacao ?? NAO_MEDIDO],
    ['Faixa do pico (15 min)', pt.picoEm ? faixaDoPico(pt.picoEm) : ''],
  ]);

  bloco('CHECK-INS POR TIPO DE INGRESSO', ['Ingresso', 'Válidos', 'Entraram'],
    pt.porTipo.map((t) => [t.nome, t.ativos, t.entraram]));
  bloco('CHECK-INS POR APARELHO', ['Aparelho', 'Check-ins', 'Saídas'],
    pt.porAparelho.map((a) => [a.aparelho, a.checkIns, a.saidas]));
  bloco('CHECK-INS POR OPERADOR', ['Operador', 'Check-ins'],
    pt.porOperador.map((o) => [o.operador, o.checkIns]));

  bloco('ESTORNOS DO EVENTO', ['Data', 'Problema', 'Modalidade', 'Percentual', 'Situação', 'Pedidos', 'Valor (R$)', 'Relato'],
    p.ocorrencias.estornos.map((e) => [
      dt(e.em), e.problema, e.modalidade, e.percentualBps === null ? '' : percentual(e.percentualBps), e.status,
      e.pedidos, rs(e.valorCentavos), e.justificativa,
    ]));
  bloco('SOLICITAÇÕES DE COMPRADORES', ['Tipo', 'Situação', 'Quantidade'],
    p.ocorrencias.solicitacoes.map((s) => [s.tipo, s.status, s.quantidade]));
  bloco('OUTROS', ['Item', 'Valor'], [['Transferências de titularidade', p.ocorrencias.transferencias]]);

  // BOM: o Excel reconhece acentos.
  return '﻿' + out.map((l) => l.map(celulaCsv).join(';')).join('\r\n');
}
