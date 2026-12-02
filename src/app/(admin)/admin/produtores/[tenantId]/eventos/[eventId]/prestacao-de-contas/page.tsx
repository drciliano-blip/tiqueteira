import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { z } from 'zod';

import { BotaoImprimir } from '@/components/botao-imprimir';
import { DocumentoPrestacaoDeContas } from '@/components/prestacao-contas';
import { exigirAdmin } from '@/lib/admin';
import { codigoDeVerificacao, montarPrestacaoDeContas, registrarEmissao } from '@/lib/prestacao-contas';

export const metadata: Metadata = { title: 'Prestação de contas', robots: { index: false, follow: false } };
export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ tenantId: string; eventId: string }> };

/**
 * A plataforma emite a prestação de contas quando o produtor ou um órgão
 * solicita — ADR-028. A emissão fica registrada como feita pela plataforma.
 */
export default async function PrestacaoDeContasAdmin({ params }: Props) {
  const auth = await exigirAdmin();
  const { tenantId, eventId } = await params;
  if (!z.uuid().safeParse(tenantId).success || !z.uuid().safeParse(eventId).success) notFound();

  const p = await montarPrestacaoDeContas(tenantId, eventId);
  if (!p) notFound();
  const codigo = codigoDeVerificacao(p);
  await registrarEmissao({ tenantId, eventId, userId: auth.userId, codigo, formato: 'pdf', pelaPlataforma: true });

  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-4 py-8 print:p-0">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3 print:hidden">
        <Link href={`/admin/produtores/${tenantId}`} className="text-sm text-muted hover:text-txt">
          ← Produtor
        </Link>
        <div className="flex flex-wrap gap-2">
          <a
            href={`/admin/produtores/${tenantId}/eventos/${eventId}/prestacao-de-contas/planilha`}
            className="rounded-botao border border-line-forte px-4 py-2 text-sm font-medium transition hover:border-accent hover:text-accent"
          >
            Baixar planilha
          </a>
          <BotaoImprimir />
        </div>
      </div>
      <DocumentoPrestacaoDeContas p={p} codigo={codigo} emitidoPor={`${auth.nome} (YourTicket)`} />
    </main>
  );
}
