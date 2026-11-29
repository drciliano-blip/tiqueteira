/**
 * Estorno em massa por problema no evento — ADR-026.
 *
 * O caso real que motivou: a festa teve problema e a casa decide devolver a
 * todos os compradores, direto pela plataforma. Pedido a pedido, isso é uma
 * tarde de cliques e uma chance de esquecer alguém.
 *
 * Funciona em lotes, pela fila: um evento de mil pedidos não cabe no tempo de
 * uma requisição. Cada devolução usa o MESMO `executarReembolso` do estorno
 * individual — mesma regra (`reembolsoPorProblema`), mesma idempotência na
 * PSP, mesma auditoria, mesmo aviso ao comprador. O que esta camada acrescenta
 * é só a escolha de quem entra e a contagem.
 *
 * Retomável sem devolver duas vezes: pedido que já tem devolução desta
 * execução (`refunds.estorno_evento_id`) não entra de novo, e pedido que
 * falhou fica registrado em `falhas` e também não é tentado de novo — senão
 * uma falha permanente prenderia a fila para sempre.
 */
import 'server-only';

import { and, desc, eq, sql } from 'drizzle-orm';

import { serviceDb, withTenant } from '@/db/client';
import { auditLog, estornosEvento, events } from '@/db/schema';
import {
  abatimentoPercentual,
  JUSTIFICATIVA_MINIMA,
  PROBLEMAS_NO_EVENTO,
  type ProblemaNoEvento,
} from '@/domain/refund-policy';
import { enfileirar } from '@/lib/jobs';
import { executarReembolso } from '@/lib/refunds';
import { violouRestricao } from '@/lib/erros-banco';

const LOTE = 15;

export type Modalidade = 'integral' | 'abatimento';

export type PedidoDeEstornoEmMassa = {
  tenantId: string;
  eventId: string;
  problema: ProblemaNoEvento;
  modalidade: Modalidade;
  /** Obrigatório no abatimento: 1 a 9.999 bps. */
  percentualBps?: number;
  justificativa: string;
  solicitadoPor: string | null;
};

type Linha = Record<string, unknown>;

/** Pedidos que entram: pagos ou com devolução parcial, de qualquer canal. */
const PEDIDOS_ELEGIVEIS = sql`o.status in ('paid', 'partially_refunded')`;

/**
 * Prévia para a tela: quantos pedidos e quanto sai, antes de confirmar. Usa a
 * mesma conta da execução — o valor real de cada pedido é recalculado na hora.
 */
export async function previaDoEstorno(
  tenantId: string,
  eventId: string,
  modalidade: Modalidade,
  percentualBps?: number,
): Promise<{ pedidos: number; totalCentavos: number }> {
  const linhas = (await withTenant(tenantId, (tx) =>
    tx.execute(sql`
      select o.total_centavos - coalesce((select sum(r.valor_centavos) from refunds r
                                           where r.order_id = o.id and r.status = 'succeeded'), 0) as restante
        from orders o
       where o.event_id = ${eventId} and ${PEDIDOS_ELEGIVEIS}
    `),
  )) as unknown as Linha[];

  let total = 0;
  let pedidos = 0;
  for (const l of linhas) {
    const restante = Number(l.restante);
    const valor =
      modalidade === 'integral'
        ? restante
        : percentualBps
          ? abatimentoPercentual(restante, percentualBps)
          : 0;
    if (valor > 0) {
      total += valor;
      pedidos += 1;
    }
  }
  return { pedidos, totalCentavos: total };
}

export async function iniciarEstornoEmMassa(
  p: PedidoDeEstornoEmMassa,
): Promise<{ ok: true; id: string } | { ok: false; erro: string }> {
  if (!(PROBLEMAS_NO_EVENTO as readonly string[]).includes(p.problema)) {
    return { ok: false, erro: 'Escolha o que aconteceu.' };
  }
  const justificativa = p.justificativa.trim();
  if (justificativa.length < JUSTIFICATIVA_MINIMA) {
    return {
      ok: false,
      erro: `Descreva o que aconteceu (pelo menos ${JUSTIFICATIVA_MINIMA} caracteres). Os compradores recebem este texto.`,
    };
  }
  if (p.modalidade === 'abatimento') {
    if (!p.percentualBps || !Number.isInteger(p.percentualBps) || p.percentualBps < 1 || p.percentualBps > 9_999) {
      return { ok: false, erro: 'Informe um percentual entre 0,01% e 99,99%. Para 100%, use a devolução integral.' };
    }
  }

  const db = serviceDb();
  const [evento] = await db
    .select({ tenantId: events.tenantId, status: events.status })
    .from(events)
    .where(eq(events.id, p.eventId))
    .limit(1);
  if (!evento || evento.tenantId !== p.tenantId) return { ok: false, erro: 'Evento não encontrado.' };
  if (evento.status === 'cancelado') {
    return {
      ok: false,
      erro: 'Este evento foi cancelado: a devolução integral a todos já é automática.',
    };
  }

  let id: string;
  try {
    id = await db.transaction(async (tx) => {
      const [criado] = await tx
        .insert(estornosEvento)
        .values({
          tenantId: p.tenantId,
          eventId: p.eventId,
          problema: p.problema,
          modalidade: p.modalidade,
          percentualBps: p.modalidade === 'abatimento' ? p.percentualBps! : null,
          justificativa,
          solicitadoPor: p.solicitadoPor,
        })
        .returning({ id: estornosEvento.id });

      await tx.insert(auditLog).values({
        tenantId: p.tenantId,
        userId: p.solicitadoPor,
        acao: 'estorno_em_massa_iniciado',
        entidade: 'events',
        entidadeId: p.eventId,
        depois: {
          estornoId: criado!.id,
          problema: p.problema,
          modalidade: p.modalidade,
          percentualBps: p.percentualBps ?? null,
          justificativa,
        },
      });

      await enfileirar(tx, {
        nome: 'estorno-evento',
        tenantId: p.tenantId,
        payload: { estornoId: criado!.id },
        dedupeKey: `estorno-evento:${criado!.id}:0`,
      });
      return criado!.id;
    });
  } catch (e) {
    if (violouRestricao(e, 'estornos_evento_um_ativo_key')) {
      return { ok: false, erro: 'Já há um estorno deste evento em andamento. Aguarde terminar.' };
    }
    throw e;
  }

  return { ok: true, id };
}

/**
 * Processa um lote. Reagenda a si mesmo enquanto houver pedido; quando acaba,
 * fecha a execução. Chamado pelo worker da fila.
 */
export async function processarEstornoEmMassa(payload: { estornoId: string }): Promise<string> {
  const db = serviceDb();
  const [e] = await db
    .select()
    .from(estornosEvento)
    .where(eq(estornosEvento.id, payload.estornoId))
    .limit(1);
  if (!e) return `estorno ${payload.estornoId} não existe`;
  if (e.status !== 'processando') return 'estorno já concluído';

  const falhasAnteriores = (e.falhas as { orderId: string }[]).map((f) => f.orderId);

  const pedidos = (await db.execute(sql`
    select o.id,
           o.total_centavos - coalesce((select sum(r.valor_centavos) from refunds r
                                         where r.order_id = o.id and r.status = 'succeeded'), 0) as restante,
           (select count(*) from tickets t where t.order_id = o.id) as ingressos
      from orders o
     where o.event_id = ${e.eventId}
       and ${PEDIDOS_ELEGIVEIS}
       and not exists (select 1 from refunds r where r.order_id = o.id and r.estorno_evento_id = ${e.id})
       ${falhasAnteriores.length > 0 ? sql`and o.id not in ${falhasAnteriores}` : sql``}
     order by o.criado_em
     limit ${LOTE}
  `)) as unknown as Linha[];

  if (pedidos.length === 0) {
    // Pedido ignorado (sem nada a devolver) não é falha: não muda o status.
    const falhas = (e.falhas as { ignorado?: boolean }[]).filter((f) => !f.ignorado).length;
    await db
      .update(estornosEvento)
      .set({
        status: falhas > 0 ? 'concluido_com_falhas' : 'concluido',
        concluidoEm: new Date(),
        atualizadoEm: new Date(),
      })
      .where(and(eq(estornosEvento.id, e.id), eq(estornosEvento.status, 'processando')));
    await db.insert(auditLog).values({
      tenantId: e.tenantId,
      userId: e.solicitadoPor,
      acao: 'estorno_em_massa_concluido',
      entidade: 'events',
      entidadeId: e.eventId,
      depois: {
        estornoId: e.id,
        pedidosDevolvidos: e.pedidosDevolvidos,
        valorDevolvidoCentavos: e.valorDevolvidoCentavos,
        falhas,
      },
    });
    return `estorno ${e.id} concluído: ${e.pedidosDevolvidos} pedidos`;
  }

  let devolvidos = 0;
  let valor = 0;
  const novasFalhas: { orderId: string; erro: string; ignorado?: boolean }[] = [];

  for (const p of pedidos) {
    const orderId = p.id as string;
    const restante = Number(p.restante);
    const ingressos = Number(p.ingressos);

    const abatimento =
      e.modalidade === 'abatimento' ? abatimentoPercentual(restante, e.percentualBps!) : undefined;
    /**
     * Sem ingresso ou sem saldo: nada a devolver por aqui. Pedido pago sem
     * ingresso é Pix que caiu depois de a reserva expirar — a devolução dele
     * já é automática (job `pagamento-atrasado`). Fica registrado como
     * ignorado, não como falha, e não é tentado de novo.
     */
    if (restante <= 0 || ingressos === 0 || abatimento === 0) {
      novasFalhas.push({ orderId, erro: 'Nada a devolver neste pedido.', ignorado: true });
      continue;
    }

    const r = await executarReembolso({
      tenantId: e.tenantId,
      orderId,
      quantidade: ingressos,
      motivo: e.problema === 'evento_nao_realizado' ? 'event_canceled' : 'other',
      solicitadoPor: e.solicitadoPor,
      estornoEventoId: e.id,
      problema: {
        problema: e.problema,
        modalidade: e.modalidade as Modalidade,
        ...(abatimento !== undefined ? { abatimentoCentavos: abatimento } : {}),
        justificativa: e.justificativa,
      },
    });

    if (r.ok) {
      devolvidos += 1;
      valor += r.valorCentavos;
    } else {
      novasFalhas.push({ orderId, erro: r.erro });
    }
  }

  await db
    .update(estornosEvento)
    .set({
      pedidosDevolvidos: sql`${estornosEvento.pedidosDevolvidos} + ${devolvidos}`,
      valorDevolvidoCentavos: sql`${estornosEvento.valorDevolvidoCentavos} + ${valor}`,
      falhas: sql`${estornosEvento.falhas} || ${JSON.stringify(novasFalhas)}::jsonb`,
      atualizadoEm: new Date(),
    })
    .where(eq(estornosEvento.id, e.id));

  // Próximo lote. A chave muda a cada rodada, senão a deduplicação descartaria.
  await enfileirar(db, {
    nome: 'estorno-evento',
    tenantId: e.tenantId,
    payload: { estornoId: e.id },
    dedupeKey: `estorno-evento:${e.id}:${Date.now()}`,
    atrasoSegundos: 2,
  });

  return `estorno ${e.id}: ${devolvidos} devolvidos neste lote, ${novasFalhas.length} falhas`;
}

export async function estornosDoEvento(tenantId: string, eventId: string) {
  return withTenant(tenantId, (tx) =>
    tx
      .select()
      .from(estornosEvento)
      .where(eq(estornosEvento.eventId, eventId))
      .orderBy(desc(estornosEvento.criadoEm)),
  );
}
