'use server';

import { headers } from 'next/headers';
import { z } from 'zod';

import { env } from '@/lib/env';
import { mensagemDeEspera, registrarTentativa } from '@/lib/rate-limit';
import { pedirRedefinicao } from '@/lib/senha';

export type EstadoEsqueci = { enviado?: boolean; erro?: string };

export async function pedirLinkDeSenha(_a: EstadoEsqueci, formData: FormData): Promise<EstadoEsqueci> {
  // Normalizado: "Fulano@X.com " e "fulano@x.com" contam no mesmo limite.
  const email = z
    .string()
    .trim()
    .toLowerCase()
    .pipe(z.email('Informe um e-mail válido.'))
    .safeParse(formData.get('email') ?? '');
  if (!email.success) return { erro: email.error.issues[0]?.message ?? 'E-mail inválido.' };

  const cab = await headers();
  const ip = cab.get('x-forwarded-for')?.split(',')[0]?.trim() ?? cab.get('x-real-ip') ?? 'sem-ip';
  for (const alvo of [email.data, ip]) {
    const limite = await registrarTentativa('redefinirSenha', alvo);
    if (!limite.permitido) return { erro: mensagemDeEspera(limite.esperarSegundos) };
  }

  await pedirRedefinicao(email.data, env().NEXT_PUBLIC_APP_URL);
  // Sempre a mesma resposta, exista a conta ou não.
  return { enviado: true };
}
