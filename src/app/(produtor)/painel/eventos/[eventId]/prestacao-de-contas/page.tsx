import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { z } from 'zod';

import { BotaoImprimir } from '@/components/botao-imprimir';
import { DocumentoPrestacaoDeContas } from '@/components/prestacao-contas';
import { temPapel } from '@/lib/auth';
import { tenantAtual } from '@/lib/painel-contexto';
import { codigoDeVerificacao, montarPrestacaoDeContas, registrarEmissao } from '@/lib/prestacao-contas';

export const metadata: Metadata = { title: 'Prestação de contas', robots: { index: false, follow: false } };
export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ eventId: string }> };

/** Prestação de contas do evento — ADR-028. Só o dono do produtor. */
export default async function PrestacaoDeContas({ params }: Props) {
  const { eventId } = await params;
  if (!z.uuid().safeParse(eventId).success) notFound();
  const ctx = await tenantAtual();
  if (!ctx || !temPapel(ctx.auth, ctx.tenant.id, 'owner')) notFound();

  const p = await montarPrestacaoDeContas(ctx.tenant.id, eventId);
  if (!p) notFound();
  const codigo = codigoDeVerificacao(p);
  await registrarEmissao({
    tenantId: ctx.tenant.id,
    eventId,
    userId: ctx.auth.userId,
    codigo,
    formato: 'pdf',
    pelaPlataforma: false,
  });

  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-4 py-8 print:p-0">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3 print:hidden">
        <Link href={`/painel/eventos/${eventId}`} className="text-sm text-muted hover:text-txt">
          ← {p.evento.titulo}
        </Link>
        <div className="flex flex-wrap gap-2">
          <a
            href={`/painel/eventos/${eventId}/prestacao-de-contas/planilha`}
            className="rounded-botao border border-line-forte px-4 py-2 text-sm font-medium transition hover:border-accent hover:text-accent"
          >
            Baixar planilha
          </a>
          <BotaoImprimir />
        </div>
      </div>
      <p className="mb-4 text-xs text-faint print:hidden">
        Só totais, sem dados pessoais de compradores: pode ser enviado a terceiros. Cada emissão fica registrada.
      </p>
      <DocumentoPrestacaoDeContas p={p} codigo={codigo} emitidoPor={ctx.auth.nome} />
    </main>
  );
}
