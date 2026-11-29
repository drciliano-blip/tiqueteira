'use server';

import { z } from 'zod';

import { redefinirSenha } from '@/lib/senha';

export type EstadoRedefinir = { ok?: boolean; erro?: string };

export async function salvarSenhaNova(
  token: string,
  _a: EstadoRedefinir,
  formData: FormData,
): Promise<EstadoRedefinir> {
  if (!z.string().regex(/^[A-Za-z0-9_-]{20,100}$/).safeParse(token).success) {
    return { erro: 'Link inválido. Peça um novo.' };
  }
  const nova = String(formData.get('nova') ?? '');
  if (nova !== String(formData.get('confirmacao') ?? '')) {
    return { erro: 'A confirmação não é igual à senha nova.' };
  }
  const r = await redefinirSenha(token, nova);
  return r.ok ? { ok: true } : { erro: r.erro };
}
