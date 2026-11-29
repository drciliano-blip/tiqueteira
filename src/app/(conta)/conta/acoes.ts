'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';

import { mensagemDeEspera, registrarTentativa } from '@/lib/rate-limit';
import { atualizarMeuNome, sairDeTodosOsAparelhos, trocarMinhaSenha } from '@/lib/senha';
import { clearSessionCookie, getAuth } from '@/lib/session-cookie';

const Texto = z.string().max(200);
const CamposSenha = z.object({ atual: Texto, nova: Texto, confirmacao: Texto });

export type EstadoConta = { ok?: boolean; erro?: string };

export async function salvarNome(_a: EstadoConta, formData: FormData): Promise<EstadoConta> {
  const auth = await getAuth();
  if (!auth) redirect('/entrar');
  const nome = Texto.safeParse(formData.get('nome'));
  if (!nome.success) return { erro: 'Informe nome e sobrenome.' };
  const r = await atualizarMeuNome(auth.userId, nome.data);
  if (!r.ok) return { erro: r.erro };
  revalidatePath('/conta');
  return { ok: true };
}

export async function trocarSenha(_a: EstadoConta, formData: FormData): Promise<EstadoConta> {
  const auth = await getAuth();
  if (!auth) redirect('/entrar');

  // A senha atual é conferida: sem limite, esta tela vira ataque de força bruta.
  const limite = await registrarTentativa('login', `troca:${auth.userId}`);
  if (!limite.permitido) return { erro: mensagemDeEspera(limite.esperarSegundos) };

  const campos = CamposSenha.safeParse({
    atual: formData.get('atual'),
    nova: formData.get('nova'),
    confirmacao: formData.get('confirmacao'),
  });
  if (!campos.success) return { erro: 'Preencha os três campos.' };
  if (campos.data.nova !== campos.data.confirmacao) {
    return { erro: 'A confirmação não é igual à senha nova.' };
  }
  const r = await trocarMinhaSenha({
    userId: auth.userId,
    sessionId: auth.sessionId,
    atual: campos.data.atual,
    nova: campos.data.nova,
  });
  return r.ok ? { ok: true } : { erro: r.erro };
}

export async function sairDeTudo(): Promise<void> {
  const auth = await getAuth();
  if (auth) await sairDeTodosOsAparelhos(auth.userId);
  await clearSessionCookie();
  redirect('/entrar');
}
