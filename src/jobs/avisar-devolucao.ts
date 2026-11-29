/**
 * Aviso ao comprador de devolução por problema no evento — ADR-026.
 *
 * Vale para o estorno individual e para o estorno em massa. Se a devolução
 * fechou uma solicitação aberta pelo próprio comprador, quem avisa é o job
 * da solicitação (ADR-023) — e este se cala, para não chegar e-mail dobrado.
 */
import 'server-only';

import { and, eq } from 'drizzle-orm';

import { serviceDb } from '@/db/client';
import { events, orders, refunds, solicitacoes, tenants } from '@/db/schema';
import { enviarEmail, esc, moldura } from '@/lib/email';
import { formatarBRL } from '@/lib/money';
import { ROTULO_SOLICITACAO } from '@/lib/solicitacoes';

export type PayloadAvisoDevolucao = { refundId: string };

export async function avisarDevolucao(
  payload: PayloadAvisoDevolucao,
  appUrl: string,
): Promise<string> {
  const db = serviceDb();
  const [r] = await db
    .select({
      tipo: refunds.tipo,
      canal: orders.canal,
      valor: refunds.valorCentavos,
      status: refunds.status,
      tenantId: refunds.tenantId,
      relato: refunds.observacao,
      incluiConveniencia: refunds.incluiConveniencia,
      orderId: refunds.orderId,
      numero: orders.numero,
      email: orders.compradorEmail,
      evento: events.titulo,
      casa: tenants.nome,
    })
    .from(refunds)
    .innerJoin(orders, and(eq(orders.id, refunds.orderId), eq(orders.tenantId, refunds.tenantId)))
    .innerJoin(events, and(eq(events.id, orders.eventId), eq(events.tenantId, refunds.tenantId)))
    .innerJoin(tenants, eq(tenants.id, refunds.tenantId))
    .where(eq(refunds.id, payload.refundId))
    .limit(1);

  if (!r) return `devolução ${payload.refundId} não existe`;
  if (!r.email) return 'pedido sem e-mail (venda de balcão)';
  // Ainda na operadora: falha de propósito para o job tentar de novo depois.
  if (r.status === 'processing' || r.status === 'requested') {
    throw new Error(`devolução ainda ${r.status}`);
  }
  if (r.status !== 'succeeded') return `devolução ${r.status}: sem aviso`;

  const [solicitacao] = await db
    .select({ id: solicitacoes.id })
    .from(solicitacoes)
    .where(and(eq(solicitacoes.refundId, payload.refundId), eq(solicitacoes.tenantId, r.tenantId)))
    .limit(1);
  if (solicitacao) return 'avisado pela solicitação';

  const motivo =
    r.tipo in ROTULO_SOLICITACAO
      ? ROTULO_SOLICITACAO[r.tipo as keyof typeof ROTULO_SOLICITACAO]
      : 'Problema no evento';

  const html = moldura(
    `
<div style="font-size:12px;letter-spacing:1px;text-transform:uppercase;color:#30a46c;">${esc(r.casa)}</div>
<h1 style="margin:8px 0 0;font-size:22px;line-height:1.25;">Devolução de ${esc(formatarBRL(r.valor))}</h1>
<p style="margin-top:8px;color:#8a8b99;">${esc(r.evento)} · pedido nº ${r.numero} · ${esc(motivo)}</p>
${r.relato ? `<p style="margin-top:12px;white-space:pre-wrap;">${esc(r.relato)}</p>` : ''}
<p style="margin-top:12px;color:#8a8b99;">
  ${r.canal === 'online' ? 'O valor volta pelo mesmo meio de pagamento da compra, no prazo da operadora.' : 'A compra foi feita no balcão: a casa combina com você como o valor é devolvido.'}
  ${r.incluiConveniencia ? 'A taxa de conveniência foi devolvida junto.' : 'Os ingressos continuam válidos.'}
</p>
<div style="margin-top:24px;">
  <a href="${appUrl}/meus-ingressos/pedido/${r.orderId}" style="display:inline-block;background:#5b4bff;color:#ffffff;text-decoration:none;padding:13px 22px;border-radius:10px;font-weight:600;">
    Ver o pedido
  </a>
</div>`,
  );

  const envio = await enviarEmail({
    para: r.email,
    assunto: `Devolução de ${formatarBRL(r.valor)} — ${r.evento}`,
    html,
    texto: `Devolução de ${formatarBRL(r.valor)} — ${r.evento}, pedido nº ${r.numero}.\n${r.relato ?? ''}\n${appUrl}/meus-ingressos/pedido/${r.orderId}`,
  });
  if (!envio.ok) throw new Error(envio.erro);
  return `aviso de devolução enviado${envio.simulado ? ' (simulado)' : ''}`;
}
