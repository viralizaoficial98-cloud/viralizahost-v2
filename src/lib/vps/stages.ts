// Estados do percurso de um VPS vendido pelo checkout (módulo partilhado: servidor e interfaces, sem dependências).
//   pagamento → «Validar pagamento» (Pedidos → Encomendas) → «Iniciar ativação» → compra → configuração → entrega.
// Validar o pagamento NUNCA compra nem configura nada: deixa o pedido «pronto para ativação».

export const AWAITING_ACTIVATION_MSG = 'Pagamento validado. Aguarda «Iniciar ativação» no painel (Pedidos → Encomendas).'

export type VpsStage =
  | 'awaiting_payment'      // por pagar / comprovativo por validar
  | 'awaiting_activation'   // pagamento validado, ativação por iniciar
  | 'purchasing'            // compra enviada ao fornecedor / em curso
  | 'purchase_unconfirmed'  // resposta inconclusiva (timeout, HTTP 500): em reconciliação
  | 'subscription_pending'  // subscrição encontrada, ainda sem VM utilizável na API
  | 'needs_setup'           // VM comprada e por configurar: «Concluir configuração»
  | 'configuring'           // configuração enviada, a instalar
  | 'divergence'            // divergência (recursos, duração, template) por aprovar
  | 'blocked'               // verificação antes da compra falhou (nada foi comprado)
  | 'awaiting_choice'       // o cliente ainda não escolheu a instalação
  | 'ready'                 // VPS pronto

export const VPS_STAGE_LABEL: Record<VpsStage, string> = {
  awaiting_payment: 'A aguardar pagamento', awaiting_activation: 'Pagamento validado — ativação por iniciar', purchasing: 'A comprar no fornecedor',
  purchase_unconfirmed: 'Compra por confirmar (reconciliação)', subscription_pending: 'Subscrição criada — VM ainda indisponível', needs_setup: 'VM comprada — configuração por concluir',
  configuring: 'A configurar / instalar', divergence: 'Divergência por aprovar', blocked: 'Bloqueado antes da compra (nada foi comprado)', awaiting_choice: 'A aguardar a escolha do cliente', ready: 'Pronto',
}
/** Texto para o cliente (Área do Cliente). */
export const VPS_STAGE_CLIENT: Record<VpsStage, string> = {
  awaiting_payment: 'A aguardar a validação do pagamento', awaiting_activation: 'Pagamento validado — a preparar o VPS', purchasing: 'A preparar o VPS', purchase_unconfirmed: 'A preparar o VPS',
  subscription_pending: 'A preparar o VPS', needs_setup: 'A preparar o VPS', configuring: 'A preparar o VPS', divergence: 'A preparar o VPS (em verificação pela equipa)',
  blocked: 'A preparar o VPS (em verificação pela equipa)', awaiting_choice: 'A aguardar a sua escolha de instalação', ready: 'Pronto a utilizar',
}

export interface StageFacts {
  paymentStatus: string | null; serviceActive: boolean; awaitingChoice?: boolean
  op?: { status: string; started_at?: string | null; provider_vm_id?: string | null; provider_subscription_id?: string | null; provider_status?: string | null; setup_status?: string | null; plan_check_failed?: boolean } | null
  divergencePending?: boolean
}
export function vpsStage(f: StageFacts): VpsStage {
  if (f.serviceActive || f.op?.status === 'active') return 'ready'
  if (f.paymentStatus !== 'paid') return 'awaiting_payment'
  if (f.awaitingChoice) return 'awaiting_choice'
  const op = f.op
  if (!op || (op.status === 'pending' && !op.started_at)) return 'awaiting_activation'
  if (f.divergencePending) return 'divergence'
  if (op.status === 'pending' || op.status === 'failed') return op.plan_check_failed ? 'blocked' : (op.status === 'failed' ? 'blocked' : 'purchasing')
  if (op.status === 'unknown' && !op.provider_subscription_id && !op.provider_vm_id) return 'purchase_unconfirmed'
  if (!op.provider_vm_id) return op.provider_subscription_id ? 'subscription_pending' : (op.status === 'unknown' ? 'purchase_unconfirmed' : 'purchasing')
  if (op.provider_status === 'initial' && op.setup_status !== 'sent' && op.setup_status !== 'sending') return 'needs_setup'
  if (op.status === 'submitting' || op.status === 'payment_processing') return 'purchasing'
  return 'configuring'
}
