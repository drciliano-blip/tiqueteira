/**
 * Execução de reembolso — plano, seções 8 e 12.
 *
 * A regra de "pode ou não pode" vive em `src/domain/refund-policy.ts`, pura e
 * testável. Aqui é o que toca o mundo: chama a PSP, grava, cancela ingresso e
 * registra na trilha de auditoria.
 *
 * Três coisas não podem falhar aqui:
 *
 * - **Idempotência.** Reembolso duplicado devolve dinheiro duas vezes e não
 *   tem como desfazer. A chave é gravada antes da chamada à PSP.
 * - **Ordem.** Grava a intenção, chama a PSP, depois confirma. Se o processo
 *   morrer no meio, sobra um registro `processing` que alguém revisa — melhor
 *   que dinheiro devolvido sem rastro.
 * - **Auditoria.** Quem autorizou, quando e por quê. Sem isso, reembolso vira
 *   porta de fraude interna.
 */
import 'server-only';

import { and, eq, inArray, sql } from 'drizzle-orm';

import { serviceDb, type Database } from '@/db/client';
import { auditLog, events, orders, refunds, tickets } from '@/db/schema';
import {
  abatimentoPercentual,
  avaliarReembolso,
  reembolsoManual,
  reembolsoPorProblema,
  type Decisao,
  type PedidoPorProblema,
  type TipoReembolso,
} from '@/domain/refund-policy';
import { enfileirar } from '@/lib/jobs';
import { getPaymentProvider } from '@/lib/payments/provider';

export type PedidoDeReembolso = {
  tenantId: string;
  orderId: string;
  /** Quantos ingressos devolver. Igual ao total do pedido = reembolso total. */
  quantidade: number;
  motivo: 'buyer_request' | 'event_canceled' | 'event_postponed' | 'duplicate' | 'fraud' | 'other';
  /** Ignora prazos. Só para produtor ou suporte, e sempre auditado. */
  manual?: boolean;
  solicitadoPor?: string | null;
  observacao?: string | undefined;
  /**
   * Falha na prestação do serviço (ADR-022). Ignora prazos e a política do
   * evento; exige justificativa. Só dono ou administrador.
   */
  problema?: PedidoPorProblema;
  /** Estorno em massa que originou esta devolução (ADR-026). */
  estornoEventoId?: string;
  /**
   * Abatimento em percentual do que ainda resta do pedido (estorno em massa).
   * É convertido em centavos AQUI, sob a trava do pedido — calcular antes,
   * fora da trava, deixava duas execuções simultâneas devolverem duas vezes.
   */
  abatimentoPercentualBps?: number;
};

export type ResultadoReembolso =
  | { ok: true; refundId: string; valorCentavos: number; tipo: TipoReembolso }
  | { ok: false; erro: string; jaSolicitado?: boolean };

export async function executarReembolso(
  pedido: PedidoDeReembolso,
): Promise<ResultadoReembolso> {
  const db = serviceDb();

  /**
   * Ler o que já foi devolvido, decidir o valor e gravar a intenção acontecem
   * numa transação só, com a linha do pedido travada (`for update`). Duas
   * devoluções do mesmo pedido ao mesmo tempo — estorno em massa reprocessado,
   * cron sobreposto, produtor clicando enquanto o lote roda — passam uma de
   * cada vez, e a segunda já enxerga a primeira. A chamada à PSP fica fora da
   * transação: trava de banco não pode esperar rede.
   */
  const preparado = await db.transaction(async (tx) => {
    const carregado = await carregarPedido(tx, pedido.orderId, pedido.quantidade, { travar: true });
    if (!carregado.ok) return { ok: false as const, erro: carregado.erro };
    const { dados, validos, jaReembolsado, contexto } = carregado;
    if (dados.tenantId !== pedido.tenantId) return { ok: false as const, erro: 'Pedido não encontrado.' };

    let problema = pedido.problema;
    if (problema && pedido.abatimentoPercentualBps !== undefined) {
      const restante = dados.totalCentavos - jaReembolsado;
      const valor = abatimentoPercentual(restante, pedido.abatimentoPercentualBps);
      if (valor <= 0) return { ok: false as const, erro: 'Nada a devolver neste pedido.' };
      problema = { ...problema, abatimentoCentavos: valor };
    }

    const decisao: Decisao = problema
      ? reembolsoPorProblema(contexto, problema)
      : pedido.manual
        ? reembolsoManual(contexto)
        : avaliarReembolso(contexto);

    if (!decisao.permitido) return { ok: false as const, erro: decisao.explicacao };

    /**
     * Chave estável: no estorno em massa, uma devolução por pedido por
     * execução, aconteça o que acontecer. Fora dele, a chave carrega o que já
     * tinha sido devolvido — o mesmo pedido idêntico repetido não duplica.
     */
    const idempotencyKey = pedido.estornoEventoId
      ? `rf:estorno:${pedido.estornoEventoId}:${pedido.orderId}`
      : `rf:${pedido.orderId}:${jaReembolsado}:${decisao.valorCentavos}`;

    const [registro] = await tx
      .insert(refunds)
      .values({
        tenantId: pedido.tenantId,
        orderId: pedido.orderId,
        motivo: pedido.motivo,
        tipo: decisao.tipo,
        incluiConveniencia: decisao.incluiConveniencia,
        observacao: problema?.justificativa ?? pedido.observacao ?? decisao.explicacao,
        valorCentavos: decisao.valorCentavos,
        status: 'processing',
        idempotencyKey,
        solicitadoPor: pedido.solicitadoPor ?? null,
        estornoEventoId: pedido.estornoEventoId ?? null,
      })
      .onConflictDoNothing()
      .returning({ id: refunds.id });

    if (!registro) {
      // A chave já existia: este mesmo reembolso já foi pedido.
      return { ok: false as const, erro: 'Este reembolso já foi solicitado.', jaSolicitado: true };
    }

    return { ok: true as const, dados, validos, jaReembolsado, decisao, idempotencyKey, registro, problema };
  });

  if (!preparado.ok) {
    return {
      ok: false,
      erro: preparado.erro,
      ...('jaSolicitado' in preparado && preparado.jaSolicitado ? { jaSolicitado: true } : {}),
    };
  }
  const { dados, validos, jaReembolsado, decisao, idempotencyKey, registro } = preparado;

  /**
   * Abatimento mantém o ingresso: o serviço foi prestado, só que pior do que
   * o anunciado. Em todos os outros casos, o ingresso devolvido deixa de
   * valer na porta.
   */
  const cancelaIngressos = pedido.problema?.modalidade !== 'abatimento';

  /**
   * Venda de bilheteria não passou pela PSP: o dinheiro está com a casa, em
   * espécie ou na maquininha dela. Registrar aqui e devolver na mão é o único
   * caminho honesto — pedir estorno à PSP de algo que ela não recebeu falha.
   */
  const semTransacao = !dados.providerTransactionId || dados.canal !== 'online';

  if (!semTransacao) {
    try {
      const resultado = await getPaymentProvider().refund({
        idempotencyKey,
        providerTransactionId: dados.providerTransactionId!,
        amount: decisao.valorCentavos,
        reason: pedido.motivo,
      });

      await db
        .update(refunds)
        .set({
          providerRefundId: resultado.providerRefundId,
          status: resultado.status === 'succeeded' ? 'succeeded' : 'processing',
          concluidoEm: resultado.status === 'succeeded' ? new Date() : null,
        })
        .where(eq(refunds.id, registro.id));

      if (resultado.status === 'failed') {
        await db
          .update(refunds)
          .set({ status: 'failed', ultimoErro: 'PSP recusou o estorno' })
          .where(eq(refunds.id, registro.id));
        return { ok: false, erro: 'A operadora recusou o estorno. Tente de novo.' };
      }
    } catch (e) {
      const erro = e instanceof Error ? e.message : String(e);
      await db
        .update(refunds)
        .set({ status: 'failed', ultimoErro: erro.slice(0, 2000) })
        .where(eq(refunds.id, registro.id));
      return { ok: false, erro: 'Não foi possível falar com a operadora. Tente de novo.' };
    }
  } else {
    await db
      .update(refunds)
      .set({
        status: 'succeeded',
        concluidoEm: new Date(),
        observacao: `${pedido.problema?.justificativa ?? decisao.explicacao} Devolução fora da plataforma (venda de bilheteria).`,
      })
      .where(eq(refunds.id, registro.id));
  }

  // Cancela os ingressos devolvidos e atualiza o pedido, numa transação.
  await db.transaction(async (tx) => {
    const paraCancelar = cancelaIngressos
      ? validos.slice(0, pedido.quantidade).map((t) => t.id)
      : [];

    if (paraCancelar.length > 0) {
      await tx
        .update(tickets)
        .set({
          status: 'cancelado',
          canceladoEm: new Date(),
          canceladoMotivo: 'reembolso',
          atualizadoEm: new Date(),
        })
        .where(inArray(tickets.id, paraCancelar));
    }

    const totalDevolvido = jaReembolsado + decisao.valorCentavos;
    const novoStatus = totalDevolvido >= dados.totalCentavos ? 'refunded' : 'partially_refunded';

    await tx
      .update(orders)
      .set({ status: novoStatus, atualizadoEm: new Date() })
      .where(eq(orders.id, pedido.orderId));

    /**
     * Trilha obrigatória. Reembolso sem registro de quem autorizou é a porta
     * de entrada da fraude interna — e é o primeiro item que uma auditoria
     * pede.
     */
    await tx.insert(auditLog).values({
      tenantId: pedido.tenantId,
      userId: pedido.solicitadoPor ?? null,
      acao: 'reembolso',
      entidade: 'orders',
      entidadeId: pedido.orderId,
      depois: {
        valorCentavos: decisao.valorCentavos,
        tipo: decisao.tipo,
        motivo: pedido.motivo,
        manual: Boolean(pedido.manual),
        ingressos: paraCancelar.length,
        ...(pedido.problema
          ? {
              problema: pedido.problema.problema,
              modalidade: pedido.problema.modalidade,
              justificativa: pedido.problema.justificativa,
            }
          : {}),
      },
    });
  });

  /**
   * Devolução por problema no evento avisa o comprador por e-mail, com o
   * motivo e o relato do produtor (ADR-026). Sem aviso, o comprador só
   * descobre o estorno na fatura — e reclama do que já foi resolvido.
   */
  if (pedido.problema) {
    await enfileirar(db, {
      nome: 'avisar-devolucao',
      tenantId: pedido.tenantId,
      payload: { refundId: registro.id },
      dedupeKey: `avisar-devolucao:${registro.id}`,
    });
  }

  return {
    ok: true,
    refundId: registro.id,
    valorCentavos: decisao.valorCentavos,
    tipo: decisao.tipo,
  };
}

/**
 * Lê o pedido e monta o contexto da decisão. Compartilhado entre a execução
 * e a simulação que o comprador vê antes de confirmar.
 */
type Executor = Pick<Database, 'select'>;

async function carregarPedido(
  db: Executor,
  orderId: string,
  quantidade: number,
  opcoes: { travar?: boolean } = {},
) {
  const consulta = db
    .select({
      id: orders.id,
      tenantId: orders.tenantId,
      status: orders.status,
      totalCentavos: orders.totalCentavos,
      subtotalCentavos: orders.subtotalCentavos,
      convenienciaCentavos: orders.convenienciaCentavos,
      criadoEm: orders.criadoEm,
      providerTransactionId: orders.providerTransactionId,
      canal: orders.canal,
      eventoInicio: events.dataInicio,
      eventoStatus: events.status,
      cancelamentoAteDiasCompra: events.cancelamentoAteDiasCompra,
      cancelamentoAteHorasEvento: events.cancelamentoAteHorasEvento,
      permiteReembolsoParcial: events.permiteReembolsoParcial,
    })
    .from(orders)
    .innerJoin(events, eq(events.id, orders.eventId))
    .where(eq(orders.id, orderId))
    .limit(1);
  const [dados] = opcoes.travar ? await consulta.for('update', { of: orders }) : await consulta;

  if (!dados) return { ok: false as const, erro: 'Pedido não encontrado.' };
  if (dados.status !== 'paid' && dados.status !== 'partially_refunded') {
    return { ok: false as const, erro: 'Só pedido pago pode ser reembolsado.' };
  }

  const ingressos = await db
    .select({ id: tickets.id, status: tickets.status })
    .from(tickets)
    .where(eq(tickets.orderId, orderId));

  const validos = ingressos.filter((t) => t.status === 'valido');

  const [somaAnterior] = await db
    .select({ total: sql<number>`coalesce(sum(${refunds.valorCentavos}), 0)` })
    .from(refunds)
    // `processing` conta: estorno pedido e ainda não confirmado pela operadora
    // já está comprometido. Sem isto, um segundo pedido somava acima do total.
    .where(and(eq(refunds.orderId, orderId), inArray(refunds.status, ['succeeded', 'processing'])));

  const jaReembolsado = Number(somaAnterior?.total ?? 0);

  const contexto = {
    compradoEm: dados.criadoEm,
    eventoInicio: dados.eventoInicio,
    agora: new Date(),
    cancelamentoAteDiasCompra: dados.cancelamentoAteDiasCompra,
    cancelamentoAteHorasEvento: dados.cancelamentoAteHorasEvento,
    permiteReembolsoParcial: dados.permiteReembolsoParcial,
    eventoCancelado: dados.eventoStatus === 'cancelado',
    subtotalCentavos: dados.subtotalCentavos,
    convenienciaCentavos: dados.convenienciaCentavos,
    totalCentavos: dados.totalCentavos,
    ingressosNoPedido: ingressos.length,
    ingressosParaReembolsar: quantidade,
    jaReembolsadoCentavos: jaReembolsado,
  };

  return { ok: true as const, dados, ingressos, validos, jaReembolsado, contexto };
}

/**
 * O que aconteceria se o comprador pedisse o cancelamento agora — sem
 * executar nada. A tela mostra o valor e o prazo antes do botão.
 */
export async function simularReembolso(orderId: string, quantidade: number): Promise<Decisao> {
  const r = await carregarPedido(serviceDb(), orderId, quantidade);
  if (!r.ok) return { permitido: false, explicacao: r.erro };
  return avaliarReembolso(r.contexto);
}
