'use server';

import { z } from 'zod';

import { redefinirSenha } from '@/lib/senha';

const Campos = z.object({ nova: z.string().max(200), confirmacao: z.string().max(200) });

export type EstadoRedefinir = { ok?: boolean; erro?: string };

export async function salvarSenhaNova(
  token: string,
  _a: EstadoRedefinir,
  formData: FormData,
): Promise<EstadoRedefinir> {
  if (!z.string().regex(/^[A-Za-z0-9_-]{20,100}$/).safeParse(token).success) {
    return { erro: 'Link inválido. Peça um novo.' };
  }
  const campos = Campos.safeParse({ nova: formData.get('nova'), confirmacao: formData.get('confirmacao') });
  if (!campos.success) return { erro: 'Preencha a senha nova e a confirmação.' };
  if (campos.data.nova !== campos.data.confirmacao) {
    return { erro: 'A confirmação não é igual à senha nova.' };
  }
  const r = await redefinirSenha(token, campos.data.nova);
  return r.ok ? { ok: true } : { erro: r.erro };
}
