'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';

import { JUSTIFICATIVA_MINIMA, PROBLEMAS_NO_EVENTO } from '@/domain/refund-policy';
import { requireRole } from '@/lib/auth';
import { iniciarEstornoEmMassa, previaDoEstorno } from '@/lib/estornos-evento';
import { getAuth } from '@/lib/session-cookie';

export type EstadoEstorno = { ok?: boolean; erro?: string };

/** "30" ou "12,5" → bps. */
function percentualEmBps(texto: string): number | null {
  const m = /^(\d{1,2})(?:[.,](\d{1,2}))?$/.exec(texto.trim());
  if (!m) return null;
  return Number(m[1]) * 100 + Number((m[2] ?? '0').padEnd(2, '0'));
}

const Dados = z.object({
  problema: z.enum(PROBLEMAS_NO_EVENTO, 'Escolha o que aconteceu.'),
  modalidade: z.enum(['integral', 'abatimento']),
  percentual: z.string().optional(),
  justificativa: z
    .string()
    .trim()
    .min(JUSTIFICATIVA_MINIMA, `Descreva o que aconteceu (pelo menos ${JUSTIFICATIVA_MINIMA} caracteres).`)
    .max(2000),
  confirmo: z.literal('on', 'Marque a confirmação: a devolução não pode ser desfeita.'),
});

/** Estorno em massa por problema no evento — ADR-026. Dono ou administrador. */
export async function estornarEvento(
  tenantId: string,
  eventId: string,
  _a: EstadoEstorno,
  formData: FormData,
): Promise<EstadoEstorno> {
  if (!z.uuid().safeParse(eventId).success) return { erro: 'Evento inválido.' };
  const auth = await getAuth();
  try {
    requireRole(auth, tenantId, 'admin');
  } catch {
    return { erro: 'Estorno do evento exige dono ou administrador.' };
  }

  const d = Dados.safeParse(Object.fromEntries(formData));
  if (!d.success) return { erro: d.error.issues[0]?.message ?? 'Confira os campos.' };

  let percentualBps: number | undefined;
  if (d.data.modalidade === 'abatimento') {
    const bps = percentualEmBps(d.data.percentual ?? '');
    if (bps === null || bps < 1 || bps > 9_999) {
      return { erro: 'Informe o percentual do abatimento, de 0,01 a 99,99.' };
    }
    percentualBps = bps;
  }

  const r = await iniciarEstornoEmMassa({
    tenantId,
    eventId,
    problema: d.data.problema,
    modalidade: d.data.modalidade,
    ...(percentualBps ? { percentualBps } : {}),
    justificativa: d.data.justificativa,
    solicitadoPor: auth?.userId ?? null,
  });
  if (!r.ok) return { erro: r.erro };

  revalidatePath(`/painel/eventos/${eventId}/estorno`);
  return { ok: true };
}

/** Prévia: quantos pedidos e quanto sai, antes de confirmar. */
export async function calcularPrevia(
  tenantId: string,
  eventId: string,
  modalidade: 'integral' | 'abatimento',
  percentual: string,
): Promise<{ pedidos: number; totalCentavos: number } | { erro: string }> {
  if (!z.uuid().safeParse(eventId).success) return { erro: 'Evento inválido.' };
  const auth = await getAuth();
  try {
    requireRole(auth, tenantId, 'admin');
  } catch {
    return { erro: 'Sem permissão.' };
  }
  if (modalidade === 'integral') return previaDoEstorno(tenantId, eventId, 'integral');
  const bps = percentualEmBps(percentual);
  if (bps === null || bps < 1 || bps > 9_999) return { pedidos: 0, totalCentavos: 0 };
  return previaDoEstorno(tenantId, eventId, 'abatimento', bps);
}
