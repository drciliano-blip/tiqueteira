'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';

import { mensagemDeEspera, registrarTentativa } from '@/lib/rate-limit';
import { atualizarMeuNome, sairDeTodosOsAparelhos, trocarMinhaSenha } from '@/lib/senha';
import { clearSessionCookie, getAuth } from '@/lib/session-cookie';

export type EstadoConta = { ok?: boolean; erro?: string };

export async function salvarNome(_a: EstadoConta, formData: FormData): Promise<EstadoConta> {
  const auth = await getAuth();
  if (!auth) redirect('/entrar');
  const r = await atualizarMeuNome(auth.userId, String(formData.get('nome') ?? ''));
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

  const nova = String(formData.get('nova') ?? '');
  if (nova !== String(formData.get('confirmacao') ?? '')) {
    return { erro: 'A confirmação não é igual à senha nova.' };
  }
  const r = await trocarMinhaSenha({
    userId: auth.userId,
    sessionId: auth.sessionId,
    atual: String(formData.get('atual') ?? ''),
    nova,
  });
  return r.ok ? { ok: true } : { erro: r.erro };
}

export async function sairDeTudo(): Promise<void> {
  const auth = await getAuth();
  if (auth) await sairDeTodosOsAparelhos(auth.userId);
  await clearSessionCookie();
  redirect('/entrar');
}
