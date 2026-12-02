import { NextResponse } from 'next/server';
import { z } from 'zod';

import { temPapel } from '@/lib/auth';
import {
  codigoDeVerificacao,
  montarPrestacaoDeContas,
  prestacaoEmCsv,
  registrarEmissao,
} from '@/lib/prestacao-contas';
import { getAuth } from '@/lib/session-cookie';

export const dynamic = 'force-dynamic';

/** Prestação de contas em planilha — ADR-028. Só o dono do produtor. */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ eventId: string }> },
): Promise<NextResponse> {
  const { eventId } = await params;
  if (!z.uuid().safeParse(eventId).success) return NextResponse.json({ erro: 'evento inválido' }, { status: 404 });

  const auth = await getAuth();
  const vinculo = auth?.papeis[0];
  if (!auth || !vinculo || !temPapel(auth, vinculo.tenantId, 'owner')) {
    return NextResponse.json({ erro: 'sem permissão' }, { status: 403 });
  }

  const p = await montarPrestacaoDeContas(vinculo.tenantId, eventId);
  if (!p) return NextResponse.json({ erro: 'evento não encontrado' }, { status: 404 });
  const codigo = codigoDeVerificacao(p);
  await registrarEmissao({
    tenantId: vinculo.tenantId,
    eventId,
    userId: auth.userId,
    codigo,
    formato: 'planilha',
    pelaPlataforma: false,
  });

  return new NextResponse(prestacaoEmCsv(p, codigo), {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="prestacao-de-contas-${codigo}.csv"`,
      'cache-control': 'no-store',
    },
  });
}
