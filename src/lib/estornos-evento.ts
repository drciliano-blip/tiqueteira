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
import { estadoAoConcluir, podeTransicionarEstorno } from '@/domain/estorno-evento';
import {
  abatimentoPercentual,
  JUSTIFICATIVA_MINIMA,
  PROBLEMAS_NO_EVENTO,
  type ProblemaNoEvento,
} from '@/domain/refund-policy';
import { enfileirar } from '@/lib/jobs';
import { executarReembolso, reconciliarReembolsos } from '@/lib/refunds';
import { violouRestricao } from '@/lib/erros-banco';

/**
 * Pequeno de propósito: cada pedido é uma chamada à PSP, e a função tem 60 s.
 * Lote que estoura o tempo morre no meio — é retomado, mas atrasa.
 */
const LOTE = 10;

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

/**
 * Pedidos que entram: online, pagos ou com devolução parcial, com ingresso.
 *
 * - Venda de balcão fica de fora: o dinheiro está com a casa, e a devolução é
 *   à mão. Contá-la como "devolvida" e avisar "volta pelo mesmo meio de
 *   pagamento" seria falso.
 * - Pedido pago sem ingresso é Pix que caiu depois de a reserva expirar; a
 *   devolução dele já é automática (job `pagamento-atrasado`).
 */
function elegiveis(tenantId: string, eventId: string) {
  return sql`o.tenant_id = ${tenantId}
    and o.event_id = ${eventId}
    and o.status in ('paid', 'partially_refunded')
    and o.canal = 'online'
    and o.provider_transaction_id is not null
    and exists (select 1 from tickets t where t.order_id = o.id and t.tenant_id = o.tenant_id)`;
}

/** O que ainda resta do pedido: devolução em andamento já está comprometida. */
const RESTANTE = sql`o.total_centavos - coalesce((select sum(r.valor_centavos) from refunds r
                      where r.order_id = o.id and r.tenant_id = o.tenant_id
                        and r.status in ('succeeded', 'processing')), 0)`;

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
      select ${RESTANTE} as restante
        from orders o
       where ${elegiveis(tenantId, eventId)}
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

  /**
   * Primeiro, o que um lote anterior deixou no meio: devolução registrada
   * cuja PSP ou efeito não chegou ao fim (função que estourou o tempo). A
   * mesma chave de idempotência torna a repetição segura. Sem isto, o
   * `not exists` abaixo pulava esses pedidos para sempre.
   */
  // Poucos por vez: uma devolução que trava a operadora não pode tomar o
  // lote inteiro (cada chamada tem prazo de 15 s; a função, 60 s).
  await reconciliarReembolsos({ estornoEventoId: e.id }, 2);

  const falhasAnteriores = (e.falhas as { orderId: string }[]).map((f) => f.orderId);

  const pedidos = (await db.execute(sql`
    select o.id,
           ${RESTANTE} as restante,
           (select count(*) from tickets t where t.order_id = o.id and t.tenant_id = o.tenant_id) as ingressos
      from orders o
     where ${elegiveis(e.tenantId, e.eventId)}
       and not exists (select 1 from refunds r where r.order_id = o.id and r.estorno_evento_id = ${e.id})
       ${falhasAnteriores.length > 0 ? sql`and o.id not in ${falhasAnteriores}` : sql``}
     order by o.criado_em
     limit ${LOTE}
  `)) as unknown as Linha[];

  if (pedidos.length === 0) {
    // Devoluções ainda sem efeito seguram a conclusão — por até uma hora.
    const pendentes = (await db.execute(sql`
      select order_id, solicitado_em < now() - interval '1 hour' as vencida
        from refunds
       where estorno_evento_id = ${e.id} and tenant_id = ${e.tenantId}
         and efetivado_em is null and status <> 'failed'
    `)) as unknown as { order_id: string; vencida: boolean }[];
    if (pendentes.some((p) => !p.vencida)) {
      await enfileirar(db, {
        nome: 'estorno-evento',
        tenantId: e.tenantId,
        payload: { estornoId: e.id },
        dedupeKey: `estorno-evento:${e.id}:${Date.now()}`,
        atrasoSegundos: 60,
      });
      return `estorno ${e.id}: aguardando ${pendentes.length} confirmações da operadora`;
    }
    const recusadas = (await db.execute(sql`
      select distinct order_id from refunds
       where estorno_evento_id = ${e.id} and tenant_id = ${e.tenantId} and status = 'failed'
    `)) as unknown as { order_id: string }[];

    // Pedido ignorado (sem nada a devolver) não é falha: não muda o status.
    // Recusa da operadora e devolução sem confirmação há uma hora são.
    const comFalha = new Set([
      ...(e.falhas as { orderId: string; ignorado?: boolean }[]).filter((f) => !f.ignorado).map((f) => f.orderId),
      ...recusadas.map((x) => x.order_id),
      ...pendentes.map((x) => x.order_id),
    ]);
    const falhas = comFalha.size;
    const final = estadoAoConcluir(falhas);
    if (!podeTransicionarEstorno(e.status, final)) return `estorno ${e.id}: transição inválida`;

    // Totais pelas devoluções de verdade, não por contador: um lote que morreu
    // no meio deixa devoluções feitas que o contador não somou.
    const [totais] = (await db.execute(sql`
      select count(*)::int as pedidos, coalesce(sum(valor_centavos), 0)::int as valor
        from refunds
       where estorno_evento_id = ${e.id} and tenant_id = ${e.tenantId}
         and status in ('succeeded', 'processing')
    `)) as unknown as { pedidos: number; valor: number }[];

    const [concluido] = await db
      .update(estornosEvento)
      .set({
        status: final,
        pedidosDevolvidos: totais?.pedidos ?? 0,
        valorDevolvidoCentavos: totais?.valor ?? 0,
        concluidoEm: new Date(),
        atualizadoEm: new Date(),
      })
      .where(and(eq(estornosEvento.id, e.id), eq(estornosEvento.status, 'processando')))
      .returning({ id: estornosEvento.id });
    // Outro processamento concluiu primeiro: a trilha já foi gravada por ele.
    if (!concluido) return 'estorno já concluído';
    await db.insert(auditLog).values({
      tenantId: e.tenantId,
      userId: e.solicitadoPor,
      acao: 'estorno_em_massa_concluido',
      entidade: 'events',
      entidadeId: e.eventId,
      depois: {
        estornoId: e.id,
        pedidosDevolvidos: totais?.pedidos ?? 0,
        valorDevolvidoCentavos: totais?.valor ?? 0,
        falhas,
      },
    });
    return `estorno ${e.id} concluído: ${totais?.pedidos ?? 0} pedidos`;
  }

  let devolvidos = 0;
  let valor = 0;
  const novasFalhas: { orderId: string; erro: string; ignorado?: boolean }[] = [];

  for (const p of pedidos) {
    const orderId = p.id as string;
    const restante = Number(p.restante);
    const ingressos = Number(p.ingressos);

    // Só para decidir se há o que devolver; o valor de verdade é calculado
    // em executarReembolso, sob a trava do pedido.
    const abatimentoEstimado =
      e.modalidade === 'abatimento' ? abatimentoPercentual(restante, e.percentualBps!) : undefined;
    /**
     * Sem ingresso ou sem saldo: nada a devolver por aqui. Pedido pago sem
     * ingresso é Pix que caiu depois de a reserva expirar — a devolução dele
     * já é automática (job `pagamento-atrasado`). Fica registrado como
     * ignorado, não como falha, e não é tentado de novo.
     */
    if (restante <= 0 || ingressos === 0 || abatimentoEstimado === 0) {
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
      ...(e.modalidade === 'abatimento' ? { abatimentoPercentualBps: e.percentualBps! } : {}),
      problema: {
        problema: e.problema,
        modalidade: e.modalidade as Modalidade,
        justificativa: e.justificativa,
      },
    });

    if (r.ok) {
      devolvidos += 1;
      valor += r.valorCentavos;
    } else if (r.jaSolicitado || r.pendente) {
      // Outro processamento chegou antes, ou a operadora não respondeu: a
      // devolução está registrada e a retomada do próximo lote termina.
      continue;
    } else if (r.erro === 'Nada a devolver neste pedido.') {
      novasFalhas.push({ orderId, erro: r.erro, ignorado: true });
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

/**
 * Execução `processando` sem nenhum job vivo — o job morreu de tanto falhar.
 * Sem retomada, a execução ficava aberta para sempre e o índice de "uma por
 * evento" bloqueava qualquer estorno novo do evento.
 */
export async function retomarEstornosSemJob(): Promise<number> {
  const db = serviceDb();
  const orfaos = (await db.execute(sql`
    select e.id, e.tenant_id from estornos_evento e
     where e.status = 'processando'
       and e.atualizado_em < now() - interval '10 minutes'
       and not exists (
         select 1 from jobs j
          where j.nome = 'estorno-evento'
            and j.payload->>'estornoId' = e.id::text
            and j.status in ('pending', 'running', 'failed')
       )
     limit 5
  `)) as unknown as { id: string; tenant_id: string }[];
  for (const o of orfaos) {
    console.error('[estorno-evento] execução sem job, retomando', o.id);
    await enfileirar(db, {
      nome: 'estorno-evento',
      tenantId: o.tenant_id,
      payload: { estornoId: o.id },
      dedupeKey: `estorno-evento:${o.id}:${Date.now()}`,
    });
  }
  return orfaos.length;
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
