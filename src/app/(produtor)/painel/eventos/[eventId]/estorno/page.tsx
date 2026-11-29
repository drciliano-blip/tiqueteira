import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { eq } from 'drizzle-orm';
import { z } from 'zod';

import { withTenant } from '@/db/client';
import { events } from '@/db/schema';
import { dataCurta, hora } from '@/lib/datas';
import { estornosDoEvento } from '@/lib/estornos-evento';
import { formatarBRL } from '@/lib/money';
import { tenantAtual } from '@/lib/painel-contexto';
import { ROTULO_SOLICITACAO } from '@/lib/solicitacoes';
import { FormularioEstorno } from './formulario';

export const metadata: Metadata = { title: 'Estorno do evento' };
export const dynamic = 'force-dynamic';

const SITUACAO: Record<string, { texto: string; cor: string }> = {
  processando: { texto: 'Devolvendo…', cor: 'text-alerta' },
  concluido: { texto: 'Concluído', cor: 'text-sucesso' },
  concluido_com_falhas: { texto: 'Concluído com falhas', cor: 'text-perigo' },
};

/** Estorno em massa por problema no evento — ADR-026. */
export default async function EstornoDoEvento({ params }: { params: Promise<{ eventId: string }> }) {
  const { eventId } = await params;
  if (!z.uuid().safeParse(eventId).success) notFound();
  const ctx = await tenantAtual();
  if (!ctx) notFound();

  const [evento] = await withTenant(ctx.tenant.id, (tx) =>
    tx
      .select({ id: events.id, titulo: events.titulo, status: events.status })
      .from(events)
      .where(eq(events.id, eventId))
      .limit(1),
  );
  if (!evento) notFound();

  const execucoes = await estornosDoEvento(ctx.tenant.id, eventId);
  const emAndamento = execucoes.some((e) => e.status === 'processando');
  const podeDecidir = ctx.papel === 'owner' || ctx.papel === 'admin';

  return (
    <main className="mx-auto w-full max-w-3xl flex-1 px-4 py-8">
      <Link href={`/painel/eventos/${eventId}`} className="text-sm text-muted transition hover:text-txt">
        ← {evento.titulo}
      </Link>
      <h1 className="mt-4 font-titulo text-xl font-bold">Estornar compradores por problema no evento</h1>
      <p className="prosa mt-2 text-sm text-muted">
        Quando o evento inteiro teve problema — atração que não veio, estrutura que falhou,
        horário muito reduzido —, devolva a todos de uma vez, direto pela plataforma. Cada
        comprador recebe a devolução no mesmo meio de pagamento e um e-mail com o seu relato. O
        estorno sai do seu repasse; se o repasse já foi feito, sai da reserva de garantia.
      </p>

      {evento.status === 'cancelado' ? (
        <p className="mt-6 rounded-botao border border-line bg-raised px-4 py-3 text-sm text-muted">
          Este evento foi cancelado: a devolução integral a todos já foi feita automaticamente.
        </p>
      ) : !podeDecidir ? (
        <p className="mt-6 text-sm text-muted">Só dono ou administrador pode estornar o evento.</p>
      ) : emAndamento ? (
        <p
          role="status"
          className="mt-6 rounded-botao border border-alerta/40 bg-alerta/10 px-4 py-3 text-sm text-alerta"
        >
          Estorno em andamento: as devoluções saem em lotes nos próximos minutos e cada
          comprador recebe um e-mail. Atualize a página para acompanhar no histórico abaixo.
        </p>
      ) : (
        <div className="mt-6">
          <FormularioEstorno tenantId={ctx.tenant.id} eventId={eventId} />
        </div>
      )}

      {execucoes.length > 0 && (
        <section className="mt-10">
          <h2 className="text-xs font-semibold uppercase tracking-[0.14em] text-faint">Histórico</h2>
          <ul className="mt-3 space-y-3">
            {execucoes.map((e) => {
              const s = SITUACAO[e.status]!;
              const registros = e.falhas as { orderId: string; erro: string; ignorado?: boolean }[];
              const falhas = registros.filter((f) => !f.ignorado);
              const ignorados = registros.length - falhas.length;
              return (
                <li key={e.id} className="rounded-cartao border border-line bg-raised p-4 text-sm">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <p className="font-medium">
                      {ROTULO_SOLICITACAO[e.problema]} ·{' '}
                      {e.modalidade === 'integral'
                        ? 'devolução integral'
                        : `abatimento de ${(e.percentualBps! / 100).toLocaleString('pt-BR')}%`}
                    </p>
                    <p className={`text-xs ${s.cor}`}>{s.texto}</p>
                  </div>
                  <p className="tabular mt-0.5 text-xs text-faint">
                    {dataCurta(e.criadoEm)}, {hora(e.criadoEm)} · {e.pedidosDevolvidos} pedidos ·{' '}
                    {formatarBRL(e.valorDevolvidoCentavos)}
                  </p>
                  <p className="mt-2 whitespace-pre-wrap text-muted">{e.justificativa}</p>
                  {ignorados > 0 && (
                    <p className="mt-2 text-xs text-faint">
                      {ignorados} {ignorados === 1 ? 'pedido não tinha' : 'pedidos não tinham'}{' '}
                      nada a devolver (sem ingresso ou já devolvidos).
                    </p>
                  )}
                  {falhas.length > 0 && (
                    <details className="mt-2">
                      <summary className="cursor-pointer text-xs text-perigo">
                        {falhas.length} pedidos não foram devolvidos
                      </summary>
                      <ul className="mt-2 space-y-1 text-xs">
                        {falhas.map((f) => (
                          <li key={f.orderId}>
                            <Link href={`/painel/vendas/${f.orderId}`} className="text-accent">
                              ver pedido
                            </Link>{' '}
                            — {f.erro}
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </main>
  );
}
