import { NextResponse } from 'next/server';
import { z } from 'zod';

import {
  codigoDeVerificacao,
  montarPrestacaoDeContas,
  prestacaoEmCsv,
  registrarEmissao,
} from '@/lib/prestacao-contas';
import { getAuth } from '@/lib/session-cookie';

export const dynamic = 'force-dynamic';

/** Planilha da prestação de contas, emitida pela plataforma — ADR-028. */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ tenantId: string; eventId: string }> },
): Promise<NextResponse> {
  const auth = await getAuth();
  if (!auth?.adminPlataforma) return NextResponse.json({ erro: 'não encontrado' }, { status: 404 });
  const { tenantId, eventId } = await params;
  if (!z.uuid().safeParse(tenantId).success || !z.uuid().safeParse(eventId).success) {
    return NextResponse.json({ erro: 'não encontrado' }, { status: 404 });
  }

  const p = await montarPrestacaoDeContas(tenantId, eventId);
  if (!p) return NextResponse.json({ erro: 'não encontrado' }, { status: 404 });
  const codigo = codigoDeVerificacao(p);
  await registrarEmissao({ tenantId, eventId, userId: auth.userId, codigo, formato: 'planilha', pelaPlataforma: true });

  return new NextResponse(prestacaoEmCsv(p, codigo), {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="prestacao-de-contas-${codigo}.csv"`,
      'cache-control': 'no-store',
    },
  });
}
