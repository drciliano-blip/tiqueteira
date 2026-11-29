'use client';

import { useActionState, useEffect, useState, useTransition } from 'react';

import { formatarBRL } from '@/lib/money';
import { calcularPrevia, estornarEvento, type EstadoEstorno } from './acoes';

const PROBLEMAS = [
  { valor: 'evento_nao_realizado', rotulo: 'O evento não aconteceu' },
  { valor: 'servico_diferente_do_ofertado', rotulo: 'O evento foi diferente do anunciado' },
  { valor: 'servico_nao_prestado', rotulo: 'O público não recebeu o que comprou' },
  { valor: 'reclamacao_procedente', rotulo: 'Outro problema reconhecido' },
] as const;

const CAMPO =
  'mt-1.5 w-full rounded-botao border border-line bg-base px-3 py-2.5 text-sm focus:border-accent focus:outline-none';

export function FormularioEstorno({ tenantId, eventId }: { tenantId: string; eventId: string }) {
  const [modalidade, setModalidade] = useState<'integral' | 'abatimento'>('abatimento');
  const [percentual, setPercentual] = useState('');
  const [previa, setPrevia] = useState<{ pedidos: number; totalCentavos: number } | null>(null);
  const [, iniciar] = useTransition();
  const [estado, enviar, enviando] = useActionState<EstadoEstorno, FormData>(
    estornarEvento.bind(null, tenantId, eventId),
    {},
  );

  useEffect(() => {
    const id = setTimeout(() => {
      iniciar(async () => {
        const r = await calcularPrevia(tenantId, eventId, modalidade, percentual);
        setPrevia('erro' in r ? null : r);
      });
    }, 300);
    return () => clearTimeout(id);
  }, [tenantId, eventId, modalidade, percentual]);

  if (estado.ok) {
    return (
      <p role="status" className="rounded-botao border border-sucesso/40 bg-sucesso/10 px-4 py-3 text-sm text-sucesso">
        Estorno iniciado. As devoluções saem em lotes nos próximos minutos; o andamento aparece no
        histórico abaixo.
      </p>
    );
  }

  return (
    <form action={enviar} className="space-y-6 rounded-cartao border border-line bg-raised p-4">
      <fieldset>
        <legend className="text-sm font-medium">O que aconteceu</legend>
        <div className="mt-2 space-y-2">
          {PROBLEMAS.map((p) => (
            <label key={p.valor} className="flex items-center gap-3 text-sm">
              <input type="radio" name="problema" value={p.valor} required className="h-4 w-4" />
              {p.rotulo}
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset>
        <legend className="text-sm font-medium">Quanto devolver a cada comprador</legend>
        <div className="mt-2 space-y-2">
          <label className="flex items-start gap-3 text-sm">
            <input
              type="radio"
              name="modalidade"
              value="abatimento"
              checked={modalidade === 'abatimento'}
              onChange={() => setModalidade('abatimento')}
              className="mt-1 h-4 w-4"
            />
            <span>
              Uma parte do valor (abatimento)
              <span className="block text-xs text-faint">
                O evento aconteceu, mas pior que o anunciado. Os ingressos continuam valendo.
              </span>
            </span>
          </label>
          {modalidade === 'abatimento' && (
            <div className="ml-7">
              <label htmlFor="percentual" className="block text-sm">
                Percentual a devolver
              </label>
              <div className="mt-1.5 flex items-center gap-2">
                <input
                  id="percentual"
                  name="percentual"
                  inputMode="decimal"
                  required
                  value={percentual}
                  onChange={(e) => setPercentual(e.target.value)}
                  placeholder="30"
                  className="tabular w-24 rounded-botao border border-line bg-base px-3 py-2.5 text-sm focus:border-accent focus:outline-none"
                />
                <span className="text-sm text-muted">% do que cada um pagou</span>
              </div>
            </div>
          )}
          <label className="flex items-start gap-3 text-sm">
            <input
              type="radio"
              name="modalidade"
              value="integral"
              checked={modalidade === 'integral'}
              onChange={() => setModalidade('integral')}
              className="mt-1 h-4 w-4"
            />
            <span>
              Tudo (devolução integral)
              <span className="block text-xs text-faint">
                Devolve o valor pago, taxa incluída, e cancela os ingressos que ainda valem.
              </span>
            </span>
          </label>
        </div>
      </fieldset>

      {previa && (
        <p className="tabular rounded-botao border border-line bg-base px-3 py-2.5 text-sm">
          {previa.pedidos === 0 ? (
            'Nenhum pedido a devolver com estes dados.'
          ) : (
            <>
              <strong>{previa.pedidos}</strong> {previa.pedidos === 1 ? 'pedido' : 'pedidos'} ·
              cerca de <strong>{formatarBRL(previa.totalCentavos)}</strong> no total
            </>
          )}
        </p>
      )}

      <div>
        <label htmlFor="justificativa" className="block text-sm font-medium">
          Relato aos compradores
        </label>
        <textarea
          id="justificativa"
          name="justificativa"
          required
          minLength={15}
          maxLength={2000}
          rows={4}
          placeholder="O que aconteceu e por que a casa está devolvendo. Este texto vai no e-mail de cada comprador."
          className={CAMPO}
        />
      </div>

      <label className="flex items-start gap-3 text-sm">
        <input type="checkbox" name="confirmo" required className="mt-0.5 h-4 w-4" />
        <span>
          Entendo que a devolução não pode ser desfeita e fica registrada com o meu nome.
        </span>
      </label>

      {estado.erro && (
        <p role="alert" className="rounded-botao border border-perigo/40 bg-perigo/10 px-3 py-2.5 text-sm text-perigo">
          {estado.erro}
        </p>
      )}

      <button
        type="submit"
        disabled={enviando}
        className="rounded-botao bg-perigo px-5 py-2.5 text-sm font-semibold text-white disabled:opacity-60"
      >
        {enviando ? 'Iniciando…' : 'Estornar compradores'}
      </button>
    </form>
  );
}
