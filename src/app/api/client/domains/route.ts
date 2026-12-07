import { NextRequest, NextResponse } from 'next/server'
import { createAuthClient } from '@/lib/supabase/server'
import { getPool } from '@/lib/db/pool'
import { clientDomainProgress } from '@/lib/commerce/domain-progress'
import { checkDns } from '@/lib/registrar/hostinger-flow'

export const dynamic = 'force-dynamic'

// «Os meus domínios»: só os domínios do cliente autenticado. A única ação de gestão é «Verificar DNS» (só leituras DNS):
// nunca compra, regista nem altera nada no fornecedor. Domínio de outra conta → 404; ainda não registado → 409.
export async function GET() {
  const { data: { user } } = await (await createAuthClient()).auth.getUser()
  if (!user) return NextResponse.json({ error: 'Não autenticado.' }, { status: 401 })
  return NextResponse.json({ items: await clientDomainProgress(user.id) }, { headers: { 'Cache-Control': 'no-store' } })
}

export async function POST(req: NextRequest) {
  const { data: { user } } = await (await createAuthClient()).auth.getUser()
  if (!user) return NextResponse.json({ error: 'Não autenticado.' }, { status: 401 })
  const b = await req.json().catch(() => ({})) as { action?: string; serviceId?: string }
  if (b.action !== 'check_dns') return NextResponse.json({ error: 'Ação inválida.' }, { status: 400 })
  const [mine] = await clientDomainProgress(user.id, String(b.serviceId ?? ''))
  if (!mine) return NextResponse.json({ error: 'Domínio não encontrado.' }, { status: 404 })
  if (!mine.registered) return NextResponse.json({ error: 'O domínio ainda não está registado.' }, { status: 409 })
  // No máximo uma verificação por 15 s por domínio
  const [[op]] = await getPool().query("SELECT dns_checked_at FROM registrar_operations WHERE service_id = ? AND operation = 'register' AND dns_checked_at > NOW(6) - INTERVAL 15 SECOND", [mine.serviceId]) as unknown as [[{ dns_checked_at: string }?]]
  if (op) return NextResponse.json({ status: mine.dnsActive ? 'confirmed' : 'pending', message: 'Verificado há instantes.' })
  try {
    const r = await checkDns(mine.serviceId)
    return NextResponse.json({ status: r.status, message: r.status === 'confirmed' ? 'O DNS está activo.' : 'O DNS ainda não está activo: a propagação pode demorar algumas horas.' })
  } catch { return NextResponse.json({ error: 'Não foi possível verificar agora. Tente mais tarde.' }, { status: 502 }) }
}
