import { NextResponse } from 'next/server';
import { timingSafeEqual } from 'node:crypto';

import { concluirJob, falharJob, reservarJobs, type NomeJob } from '@/lib/jobs';
import { reembolsarPedidosDoEvento, type PayloadCancelamento } from '@/jobs/cancelar-evento';
import { enviarIngressos, type PayloadEnvio } from '@/jobs/enviar-ingressos';
import { conciliarPedidos } from '@/jobs/conciliacao';
import { reembolsarPagamentosAtrasados } from '@/jobs/reembolso-atrasado';
import { devolverPedidosExpirados } from '@/jobs/expirar-reservas';
import { agendarRepassesPendentes, executarRepassesVencidos } from '@/lib/payouts';
import { avisarRepasse, type PayloadAvisoRepasse } from '@/jobs/avisar-repasse';
import { avisarSolicitacao, type PayloadAvisoSolicitacao } from '@/jobs/avisar-solicitacao';
import { avisarDevolucao, type PayloadAvisoDevolucao } from '@/jobs/avisar-devolucao';
import { processarEstornoEmMassa, retomarEstornosSemJob } from '@/lib/estornos-evento';
import { reconciliarReembolsos } from '@/lib/refunds';
import { env } from '@/lib/env';

/**
 * Worker das tarefas em fila — plano, seção 13.
 *
 * Chamado pelo agendador da Vercel (ver vercel.json) e protegido por segredo.
 * Sem a proteção, qualquer um dispararia o processamento da fila de fora.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const NOMES: NomeJob[] = [
  'enviar-ingressos',
  'expirar-reservas',
  'reembolso-automatico',
  'pagamento-atrasado',
  'conciliacao',
  'repasses',
  'avisar-repasse',
  'avisos',
  'estorno-evento',
];

/** Comparação em tempo constante: `===` vaza o prefixo acertado pelo tempo. */
function segredoConfere(recebido: string | null, esperado: string): boolean {
  if (!recebido) return false;
  const a = Buffer.from(recebido, 'utf8');
  const b = Buffer.from(esperado, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ nome: string }> },
): Promise<NextResponse> {
  const { nome } = await params;

  const cabecalho = request.headers.get('authorization');
  const token = cabecalho?.startsWith('Bearer ') ? cabecalho.slice(7) : null;

  if (!segredoConfere(token, env().JOB_SECRET)) {
    return NextResponse.json({ erro: 'não autorizado' }, { status: 401 });
  }

  if (!NOMES.includes(nome as NomeJob)) {
    return NextResponse.json({ erro: 'tarefa desconhecida' }, { status: 404 });
  }

  // Expiração de reserva não usa fila: é uma varredura, e enfileirar uma
  // tarefa por reserva vencida seria mais caro que a própria varredura.
  if (nome === 'expirar-reservas') {
    const resultado = await devolverPedidosExpirados();
    return NextResponse.json(resultado);
  }

  /**
   * Varredura, não fila: procurar os pedidos pagos sem ingresso é uma
   * consulta só, e enfileirar uma tarefa por pedido custaria mais que ela.
   */
  if (nome === 'pagamento-atrasado') {
    const detalhe = await reembolsarPagamentosAtrasados();
    return NextResponse.json({ detalhe });
  }

  if (nome === 'conciliacao') {
    const relatorio = await conciliarPedidos();
    if (relatorio.divergencias.length > 0) {
      console.error('[conciliacao] divergências', relatorio.divergencias);
    }
    return NextResponse.json(relatorio);
  }

  /**
   * Motor de repasse (ADR-021). Varredura, não fila: a tabela `payouts` já é
   * a fila — cada linha tem data prevista, status e tentativas.
   */
  if (nome === 'repasses') {
    const agendados = await agendarRepassesPendentes();
    const executados = await executarRepassesVencidos();
    const falhas = executados.filter((r) => r.status === 'failed');
    if (falhas.length > 0) console.error('[repasses] falhas', falhas);

    // Os avisos ao produtor saem na mesma passagem: sem cron próprio, um
    // repasse liberado de madrugada avisa no máximo uma hora depois.
    const avisos = await processarFila('avisar-repasse');
    return NextResponse.json({ agendados, executados, avisos });
  }

  // Avisos por e-mail que não são ingresso: solicitações do comprador.
  if (nome === 'avisos') {
    const relatorio = [
      ...(await processarFila('avisar-solicitacao')),
      ...(await processarFila('avisar-devolucao')),
    ];
    return NextResponse.json({ processados: relatorio.length, relatorio });
  }

  /**
   * Devoluções que ficaram no meio do caminho (função que estourou o tempo,
   * operadora que não respondeu) são retomadas aqui, a cada minuto, com a
   * mesma chave de idempotência.
   */
  if (nome === 'reembolso-automatico') {
    const reconciliacao = await reconciliarReembolsos();
    const relatorio = await processarFila(nome);
    return NextResponse.json({ reconciliacao, processados: relatorio.length, relatorio });
  }

  // Execução em andamento cujo job morreu (tentativas esgotadas) volta à fila.
  if (nome === 'estorno-evento') {
    const retomados = await retomarEstornosSemJob();
    const relatorio = await processarFila(nome);
    return NextResponse.json({ retomados, processados: relatorio.length, relatorio });
  }

  const relatorio = await processarFila(nome as NomeJob);
  return NextResponse.json({ processados: relatorio.length, relatorio });
}

async function processarFila(
  nome: NomeJob,
): Promise<{ id: string; ok: boolean; detalhe: string }[]> {
  // Um lote de estorno por chamada: cada lote faz até 10 chamadas à PSP e a
  // função tem 60 s. Os outros esperam o próximo minuto.
  const pendentes = await reservarJobs(nome, nome === 'estorno-evento' ? 1 : 20);
  const relatorio: { id: string; ok: boolean; detalhe: string }[] = [];

  for (const job of pendentes) {
    try {
      let detalhe = 'sem ação';

      if (job.nome === 'enviar-ingressos') {
        detalhe = await enviarIngressos(
          job.payload as PayloadEnvio,
          env().TICKET_HMAC_SECRET,
          env().NEXT_PUBLIC_APP_URL,
        );
      } else if (job.nome === 'reembolso-automatico') {
        detalhe = await reembolsarPedidosDoEvento(job.payload as PayloadCancelamento);
      } else if (job.nome === 'estorno-evento') {
        detalhe = await processarEstornoEmMassa(job.payload as { estornoId: string });
      } else if (job.nome === 'avisar-devolucao') {
        detalhe = await avisarDevolucao(
          job.payload as PayloadAvisoDevolucao,
          env().NEXT_PUBLIC_APP_URL,
        );
      } else if (job.nome === 'avisar-solicitacao') {
        detalhe = await avisarSolicitacao(
          job.payload as PayloadAvisoSolicitacao,
          env().NEXT_PUBLIC_APP_URL,
        );
      } else if (job.nome === 'avisar-repasse') {
        detalhe = await avisarRepasse(
          job.payload as PayloadAvisoRepasse,
          env().NEXT_PUBLIC_APP_URL,
        );
      }

      await concluirJob(job.id);
      relatorio.push({ id: job.id, ok: true, detalhe });
    } catch (e) {
      const erro = e instanceof Error ? e.message : String(e);
      await falharJob(job.id, erro, job.tentativas);
      relatorio.push({ id: job.id, ok: false, detalhe: erro });
    }
  }

  return relatorio;
}

/**
 * O agendador da Vercel chama por GET. Aceita os dois métodos, com a mesma
 * checagem de segredo.
 */
export async function GET(
  request: Request,
  contexto: { params: Promise<{ nome: string }> },
): Promise<NextResponse> {
  return POST(request, contexto);
}
