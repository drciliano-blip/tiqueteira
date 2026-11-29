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
 *   morrer no meio, sobra um registro `processing` sem `efetivado_em`, que a
 *   reconciliação (`reconciliarReembolsos`) retoma com a mesma chave.
 * - **Auditoria.** Quem autorizou, quando e por quê. Sem isso, reembolso vira
 *   porta de fraude interna.
 */
import 'server-only';

import { and, eq, inArray, isNull, sql } from 'drizzle-orm';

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
import { transicionar, type OrderStatus } from '@/domain/order';
import { podeTransicionarDevolucao } from '@/domain/refund-status';
import { enfileirar } from '@/lib/jobs';
import { getPaymentProvider } from '@/lib/payments/provider';
import { PaymentProviderError } from '@/lib/payments/types';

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
  | { ok: false; erro: string; jaSolicitado?: boolean; pendente?: boolean };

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
        /**
         * Abatimento mantém o ingresso: o serviço foi prestado, só que pior do
         * que o anunciado. Em todos os outros casos, o ingresso devolvido deixa
         * de valer na porta.
         */
        ingressosACancelar:
          pedido.problema?.modalidade === 'abatimento' ? 0 : Math.min(pedido.quantidade, validos.length),
        avisarComprador: Boolean(pedido.problema),
      })
      .onConflictDoNothing()
      .returning({ id: refunds.id });

    if (!registro) {
      // A chave já existia: este mesmo reembolso já foi pedido.
      return { ok: false as const, erro: 'Este reembolso já foi solicitado.', jaSolicitado: true };
    }

    /**
     * Trilha obrigatória, gravada junto com a decisão: quem autorizou, quanto
     * e por quê. Reembolso sem registro de quem autorizou é a porta de entrada
     * da fraude interna — e é o primeiro item que uma auditoria pede.
     */
    await tx.insert(auditLog).values({
      tenantId: pedido.tenantId,
      userId: pedido.solicitadoPor ?? null,
      acao: 'reembolso',
      entidade: 'orders',
      entidadeId: pedido.orderId,
      depois: {
        refundId: registro.id,
        valorCentavos: decisao.valorCentavos,
        tipo: decisao.tipo,
        motivo: pedido.motivo,
        manual: Boolean(pedido.manual),
        ingressos: pedido.problema?.modalidade === 'abatimento' ? 0 : Math.min(pedido.quantidade, validos.length),
        ...(problema
          ? {
              problema: problema.problema,
              modalidade: problema.modalidade,
              justificativa: problema.justificativa,
              ...(pedido.estornoEventoId ? { estornoEventoId: pedido.estornoEventoId } : {}),
            }
          : {}),
      },
    });

    return { ok: true as const, decisao, registro };
  });

  if (!preparado.ok) {
    return {
      ok: false,
      erro: preparado.erro,
      ...('jaSolicitado' in preparado && preparado.jaSolicitado ? { jaSolicitado: true } : {}),
    };
  }
  const { decisao, registro } = preparado;

  const efeito = await efetivarReembolso(registro.id);
  if (!efeito.ok) {
    return { ok: false, erro: efeito.erro, ...(efeito.pendente ? { pendente: true } : {}) };
  }
  return { ok: true, refundId: registro.id, valorCentavos: decisao.valorCentavos, tipo: decisao.tipo };
}

export type ResultadoEfetivacao =
  | { ok: true; status: 'succeeded' | 'processing' }
  | { ok: false; erro: string; pendente?: boolean };

/**
 * Segunda fase da devolução: fala com a PSP e aplica o efeito (ingressos,
 * pedido, auditoria, aviso). Pode ser chamada quantas vezes for preciso para
 * a mesma devolução — é o que a reconciliação faz quando o processo morre no
 * meio (tempo da função esgotado, queda de rede):
 *
 * - a PSP recebe sempre a MESMA chave de idempotência, gravada na primeira
 *   fase; repetir a chamada não devolve duas vezes;
 * - o efeito no banco é guardado por `efetivado_em`: só a primeira chamada
 *   que chega lá cancela ingresso e muda o pedido;
 * - sem resposta da PSP (exceção, tempo esgotado) NÃO é recusa: a devolução
 *   fica `processing`, continua contando no saldo e é conferida de novo.
 *   Marcar como `failed` liberava o saldo e um novo pedido devolvia de novo.
 */
/** Sem resposta neste tempo, trata como "sem resposta": fica pendente. */
const TEMPO_PSP_MS = 15_000;

/**
 * Muda o status SÓ se a devolução ainda estiver `processing` (comparar e
 * gravar). Duas chamadas concorrentes — a original e a reconciliação — não
 * sobrescrevem uma à outra: quem chega depois lê o que ficou.
 */
async function fecharStatus(
  id: string,
  para: 'succeeded' | 'failed' | 'processing',
  campos: Partial<typeof refunds.$inferInsert>,
): Promise<'succeeded' | 'failed' | 'processing'> {
  if (para !== 'processing' && !podeTransicionarDevolucao('processing', para)) return 'processing';
  const db = serviceDb();
  const [mudou] = await db
    .update(refunds)
    .set({ ...campos, status: para, atualizadoEm: new Date() })
    .where(and(eq(refunds.id, id), eq(refunds.status, 'processing')))
    .returning({ status: refunds.status });
  if (mudou) return para;
  const [atual] = await db.select({ status: refunds.status }).from(refunds).where(eq(refunds.id, id)).limit(1);
  return atual?.status === 'succeeded' || atual?.status === 'failed' ? atual.status : 'processing';
}

function comPrazo<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((ok, falha) => {
    const t = setTimeout(() => falha(new Error(`operadora sem resposta em ${ms / 1000} s`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        ok(v);
      },
      (e) => {
        clearTimeout(t);
        falha(e);
      },
    );
  });
}

export async function efetivarReembolso(refundId: string): Promise<ResultadoEfetivacao> {
  const db = serviceDb();
  const [r] = await db
    .select({
      id: refunds.id,
      tenantId: refunds.tenantId,
      orderId: refunds.orderId,
      status: refunds.status,
      valor: refunds.valorCentavos,
      motivo: refunds.motivo,
      tipo: refunds.tipo,
      chave: refunds.idempotencyKey,
      solicitadoPor: refunds.solicitadoPor,
      observacao: refunds.observacao,
      ingressosACancelar: refunds.ingressosACancelar,
      avisarComprador: refunds.avisarComprador,
      efetivadoEm: refunds.efetivadoEm,
      providerTransactionId: orders.providerTransactionId,
      canal: orders.canal,
    })
    .from(refunds)
    .innerJoin(orders, and(eq(orders.id, refunds.orderId), eq(orders.tenantId, refunds.tenantId)))
    .where(eq(refunds.id, refundId))
    .limit(1);
  if (!r) return { ok: false, erro: 'Devolução não encontrada.' };
  if (r.status === 'failed') return { ok: false, erro: 'A operadora recusou o estorno. Tente de novo.' };

  let status: 'succeeded' | 'processing' = r.status === 'succeeded' ? 'succeeded' : 'processing';

  /**
   * Venda de bilheteria não passou pela PSP: o dinheiro está com a casa, em
   * espécie ou na maquininha dela. Registrar aqui e devolver na mão é o único
   * caminho honesto — pedir estorno à PSP de algo que ela não recebeu falha.
   */
  const semTransacao = !r.providerTransactionId || r.canal !== 'online';

  if (status === 'processing') {
    if (semTransacao) {
      const final = await fecharStatus(r.id, 'succeeded', {
        concluidoEm: new Date(),
        observacao: `${r.observacao ?? ''} Devolução fora da plataforma (venda de bilheteria).`.trim(),
      });
      if (final === 'failed') return { ok: false, erro: 'A operadora recusou o estorno. Tente de novo.' };
      status = final;
    } else {
      try {
        const resultado = await comPrazo(
          getPaymentProvider().refund({
            idempotencyKey: r.chave,
            providerTransactionId: r.providerTransactionId!,
            amount: r.valor,
            reason: r.motivo,
          }),
          TEMPO_PSP_MS,
        );

        const pedido = resultado.status === 'succeeded' ? 'succeeded' : resultado.status === 'failed' ? 'failed' : 'processing';
        const final = await fecharStatus(r.id, pedido, {
          providerRefundId: resultado.providerRefundId,
          ...(pedido === 'succeeded' ? { concluidoEm: new Date(), ultimoErro: null } : {}),
          ...(pedido === 'failed' ? { ultimoErro: 'PSP recusou o estorno' } : {}),
        });
        if (final === 'failed') {
          // Recusa explícita: aí sim o valor volta a ficar disponível. Se o
          // efeito já tinha sido aplicado, a tela de saúde alerta.
          if (r.efetivadoEm) console.error('[reembolso] recusado pela PSP depois de efetivado', r.id);
          return { ok: false, erro: 'A operadora recusou o estorno. Tente de novo.' };
        }
        status = final;
      } catch (e) {
        const erro = e instanceof Error ? e.message : String(e);
        // A operadora respondeu e disse não (validação, estado): é recusa.
        // Só a falta de resposta fica em aberto.
        // O adaptador da PSP real precisa marcar "em andamento" (409) como
        // retentável: não é recusa, é a mesma devolução ainda rodando.
        if (e instanceof PaymentProviderError && !e.retryable) {
          const final = await fecharStatus(r.id, 'failed', { ultimoErro: erro.slice(0, 2000) });
          if (final === 'failed') {
            if (r.efetivadoEm) console.error('[reembolso] recusado pela PSP depois de efetivado', r.id);
            return { ok: false, erro: 'A operadora recusou o estorno. Tente de novo.' };
          }
          // Outra chamada já confirmou: vale o que ela gravou.
          status = final;
        } else {
          await db
            .update(refunds)
            .set({ ultimoErro: erro.slice(0, 2000), atualizadoEm: new Date() })
            .where(and(eq(refunds.id, r.id), eq(refunds.status, 'processing')));
          return {
            ok: false,
            pendente: true,
            erro: 'Não foi possível confirmar com a operadora. A devolução será conferida de novo automaticamente.',
          };
        }
      }
    }
  }

  if (!r.efetivadoEm) await aplicarEfeito(r);

  /**
   * Devolução por problema no evento avisa o comprador por e-mail, com o
   * motivo e o relato do produtor (ADR-026) — quando a operadora confirmar.
   * A chave de deduplicação deixa a reconciliação chamar isto de novo.
   */
  if (status === 'succeeded' && r.avisarComprador) {
    await enfileirar(db, {
      nome: 'avisar-devolucao',
      tenantId: r.tenantId,
      payload: { refundId: r.id },
      dedupeKey: `avisar-devolucao:${r.id}`,
    });
  }

  return { ok: true, status };
}

/**
 * Cancela os ingressos e atualiza o pedido, numa transação, com o pedido
 * travado. O status é recalculado AQUI, pelas devoluções gravadas — não por
 * um retrato tirado antes: duas devoluções do mesmo pedido terminando juntas
 * deixavam o pedido "parcial" depois de devolvido por inteiro.
 */
async function aplicarEfeito(r: {
  id: string;
  tenantId: string;
  orderId: string;
  valor: number;
  tipo: string;
  motivo: string;
  solicitadoPor: string | null;
  observacao: string | null;
  ingressosACancelar: number;
}): Promise<void> {
  await serviceDb().transaction(async (tx) => {
    // Trava o pedido ANTES de tocar na devolução — a mesma ordem da primeira
    // fase. Ordem trocada entre as duas dava impasse (deadlock) no banco.
    const [pedido] = await tx
      .select({ status: orders.status, total: orders.totalCentavos })
      .from(orders)
      .where(and(eq(orders.id, r.orderId), eq(orders.tenantId, r.tenantId)))
      .for('update')
      .limit(1);
    if (!pedido) return;

    // Guarda: só uma chamada efetiva. As outras param aqui.
    const [marcado] = await tx
      .update(refunds)
      .set({ efetivadoEm: new Date() })
      .where(and(eq(refunds.id, r.id), isNull(refunds.efetivadoEm)))
      .returning({ id: refunds.id });
    if (!marcado) return;

    let cancelados: string[] = [];
    if (r.ingressosACancelar > 0) {
      const validos = await tx
        .select({ id: tickets.id })
        .from(tickets)
        .where(
          and(
            eq(tickets.orderId, r.orderId),
            eq(tickets.tenantId, r.tenantId),
            eq(tickets.status, 'valido'),
          ),
        )
        .limit(r.ingressosACancelar);
      cancelados = validos.map((t) => t.id);
      if (cancelados.length > 0) {
        await tx
          .update(tickets)
          .set({
            status: 'cancelado',
            canceladoEm: new Date(),
            canceladoMotivo: 'reembolso',
            atualizadoEm: new Date(),
          })
          .where(inArray(tickets.id, cancelados));
      }
    }

    const [soma] = await tx
      .select({ total: sql<number>`coalesce(sum(${refunds.valorCentavos}), 0)` })
      .from(refunds)
      .where(
        and(
          eq(refunds.orderId, r.orderId),
          eq(refunds.tenantId, r.tenantId),
          inArray(refunds.status, ['succeeded', 'processing']),
        ),
      );
    const devolvido = Number(soma?.total ?? 0);
    const alvo: OrderStatus = devolvido >= pedido.total ? 'refunded' : 'partially_refunded';
    const transicao = transicionar(pedido.status as OrderStatus, alvo);
    if (transicao.ok) {
      await tx
        .update(orders)
        .set({ status: alvo, atualizadoEm: new Date() })
        .where(eq(orders.id, r.orderId));
    } else if (transicao.motivo !== 'ja_esta_assim') {
      console.error('[reembolso] transição de pedido recusada', { ...transicao, refundId: r.id });
    }

    // O efeito também fica na trilha: quando ingresso e pedido mudaram.
    await tx.insert(auditLog).values({
      tenantId: r.tenantId,
      userId: r.solicitadoPor ?? null,
      acao: 'reembolso_efetivado',
      entidade: 'orders',
      entidadeId: r.orderId,
      depois: {
        refundId: r.id,
        valorCentavos: r.valor,
        tipo: r.tipo,
        motivo: r.motivo,
        ingressos: cancelados.length,
        pedido: transicao.ok ? alvo : pedido.status,
      },
    });
  });
}

/**
 * Retoma devoluções que ficaram no meio do caminho: registradas e não
 * efetivadas, ou ainda `processing` na operadora. Roda a cada minuto. O
 * intervalo de 2 minutos deixa a execução original terminar antes.
 */
export async function reconciliarReembolsos(
  filtro: { estornoEventoId?: string } = {},
  limite = 10,
): Promise<{ conferidos: number; pendentes: number }> {
  const db = serviceDb();
  const linhas = (await db.execute(sql`
    select id from refunds
     where (efetivado_em is null or status = 'processing')
       and status <> 'failed'
       ${filtro.estornoEventoId ? sql`and estorno_evento_id = ${filtro.estornoEventoId}` : sql`and atualizado_em < now() - interval '2 minutes'`}
     order by solicitado_em
     limit ${limite}
  `)) as unknown as { id: string }[];

  let pendentes = 0;
  for (const { id } of linhas) {
    const r = await efetivarReembolso(id);
    if (!r.ok && r.pendente) pendentes += 1;
  }
  return { conferidos: linhas.length, pendentes };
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
