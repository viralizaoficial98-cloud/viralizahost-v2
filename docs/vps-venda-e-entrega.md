# Venda e entrega de Cloud VPS

Percurso completo: **Plano → Configuração → Checkout e pagamento → Validação no painel → Ativação → Área do Cliente**.

Reutiliza o configurador, o checkout, os métodos de pagamento e a integração Hostinger que já existiam. O VPS é uma linha da encomenda com a sua própria configuração.

> **Regra central:** validar o pagamento **nunca compra nada**. A compra só começa quando um administrador carrega em **«Iniciar ativação»**, com confirmação expressa. Isto vale também no modo comercial «Automático».

## 1. Configuração, checkout e pagamento

- O botão do configurador abre o checkout (`/carrinho/finalizar`). O servidor decide o passo (conta → dados → pagamento). O carrinho é gravado no servidor antes de seguir.
- A encomenda guarda, em `order_items.options`:
  - plano (slug, nome, produto e item Hostinger, ciclo, meses, características vendidas);
  - localização (`id`, nome, país);
  - sistema/template exato (`id` técnico e nome);
  - hostname, chave SSH pública e extras.
- O checkout mostra o resumo da configuração, o total, a moeda e o método de pagamento. A transferência bancária mostra instruções, referência da encomenda e envio do comprovativo ligado à encomenda.
- **Voltar atrás ou retomar:** o configurador repõe do carrinho o ciclo, a instalação, a localização, o hostname, a chave SSH e os extras do plano.
- **Revalidação no servidor** (preço, plano, duração, localização, template):
  - se algo mudou, a mensagem diz qual opção («Reveja o pedido…») e o total aceite é comparado (`409 price_changed`);
  - o duplo clique ou a re-submissão usa a chave de idempotência e devolve a mesma encomenda.
- Enviar um comprovativo, ou regressar de uma página de pagamento, **não aprova** o VPS.

## 2. Validação no painel

Em **Pedidos → Encomendas** (e nas tarefas do VPS, em Cloud VPS → Aprovisionamento) cada VPS mostra um painel com:

- cliente, referência, valor, método de pagamento, comprovativo e referência de transação;
- configuração completa (nomes e IDs técnicos);
- estado do pagamento (quem validou e quando);
- estado da compra e estado da configuração, separados;
- verificação plano → item, divergências, Monarx, acesso inicial e histórico com o autor de cada passo.

Ações (todas validadas no servidor, também em chamadas diretas à API; só administradores):

| Ação | Condição | Efeito |
|---|---|---|
| **Validar pagamento** | comprovativo / pagamento pendente | pagamento aprovado; encomenda «pronta para ativação». Não compra. |
| **Iniciar ativação** | pagamento validado, ativação não iniciada | reserva atómica (uma só operação por serviço), regista quem iniciou e quando, e começa a compra. |
| **Consultar Hostinger** | compra iniciada | reconciliação por identificadores do fornecedor. Nunca repete a compra. |
| **Concluir configuração** | VM comprada, em `initial` | envia o `setup` com os dados da encomenda. |
| **Aprovar divergência** | divergência pendente | exige motivo e o texto «ACEITO A DIVERGENCIA». |
| **Confirmar que nada foi comprado** | resultado por confirmar, depois de verificar no hPanel | autoriza uma nova tentativa. |

Estados (`src/lib/vps/stages.ts`): aguarda pagamento → pronto para ativação → a comprar → compra por confirmar → subscrição criada sem VM → VM por configurar → a configurar → divergência por aprovar → bloqueado antes da compra → pronto.

## 3. Compra e configuração na Hostinger

- **Verificação antes de comprar** (`checkPlanMapping`): o item pertence ao produto, as características vendidas (vCPU, RAM, disco) coincidem com o produto Hostinger, e a duração do item coincide com o ciclo. Se não coincidirem, **nada é comprado**. O painel explica o que difere e o que corrigir (Cloud VPS → Planos e preços).
- **Controlos de compra real mantidos:** `VPS_LIVE_PURCHASES`, limite de custo por ciclo, limite mensal, modo de teste e a VM protegida 1564781 (segunda barreira no cliente da API).
- **Dados enviados** (todos lidos da encomenda): `item_id`, `setup.template_id`, `setup.data_center_id`, hostname do cliente (ou o gerado), chaves SSH (a do cliente e a do administrador) e Monarx, quando pedido.
  - Docker Manager **não** é oferecido: a API só gere projetos Docker depois de a VM existir.
- **Senha root:** o administrador define uma senha forte ou pede que seja gerada. Também pode acrescentar uma chave SSH pública.
  - A senha vai ao fornecedor só na memória do pedido.
  - Fica guardada **cifrada** (AES-256-GCM, `WHM_ENCRYPTION_KEY`; sem chave a operação é recusada), com validade de 14 dias.
  - **Nunca** aparece em logs, eventos, auditoria, notas, comprovativos nem histórico da encomenda.
  - O administrador nunca vê uma senha gerada.
- **Template indisponível** (por exemplo AlmaLinux 9 deixa de existir e a Hostinger sugere AlmaLinux 10): para antes de comprar, mostra o contratado, o disponível e a sugestão. O administrador aprova explicitamente, escolhendo o template.
- **Duplicados:**
  - uma linha `vps_provider_orders` por serviço, criada atomicamente em «Iniciar ativação»;
  - pedidos concorrentes: um é aceite e os outros recebem 409;
  - reprocessar a encomenda não compra de novo.
- **Timeout, HTTP 500 ou 202 (pagamento em processamento):** o estado passa a «por confirmar» e entra em reconciliação por identificadores do fornecedor (resposta → hostname → subscrição → pesquisa heurística).
  - **A ausência de VM com o hostname não prova que a compra falhou.**
  - Só a identificação certa configura automaticamente. A heurística (subscrição recente, não reclamada, produto do catálogo VPS) exige «Concluir configuração».
  - Várias candidatas → revisão manual.
  - Uma subscrição sem VM utilizável → mostra o motivo e permite nova consulta.
- **Entrega:** com a VM em `running`, o serviço fica ativo e associado ao cliente. Não se configura nem associa uma VM interna, protegida ou já ligada a outro cliente.

Estados guardados em `vps_provider_orders`: `status` (compra), `setup_status` / `setup_message` (configuração), `started_by` / `started_at`, `match_kind`, `plan_check`, `divergence`, `monarx`.

## 4. Área do Cliente

- Estados: «A aguardar pagamento», «Pagamento em validação», «A preparar o VPS», «Necessita de intervenção», «Pronto a utilizar». Os detalhes internos não são expostos.
- **Credenciais iniciais:** com o VPS pronto, o dono vê a senha **uma única vez**.
  - A revelação é atómica (a segunda tentativa recebe 410) e tem `Cache-Control: no-store`.
  - É registada sem o valor.
  - Outro cliente não tem acesso.

## 5. Migração e publicação

`database/mariadb/migrations/20261211_25_vps_sale_delivery.sql` (idempotente, só acrescenta):

- colunas novas em `vps_provider_orders` (ver acima);
- tabela `vps_access_secrets`;
- preenche `started_at` nas operações já existentes com estado diferente de `pending`, e `setup_status='done'` nas ativas.

```bash
node --env-file=.env.local scripts/mariadb/migrate-schema.mjs --dry-run
node --env-file=.env.local scripts/mariadb/migrate-schema.mjs
```

Variáveis: `WHM_ENCRYPTION_KEY` (≥ 64 caracteres) é necessária para guardar a senha inicial. `VPS_LIVE_PURCHASES` **não deve ser definida** numa revisão (nada compra de verdade).

Reversão: reverter o código. As colunas e a tabela novas são aditivas e podem ficar.

## 6. Testes (simulador)

`scripts/mariadb/rehearsal/vps-delivery-e2e.cjs` (77 verificações), contra `mock-hostinger.mjs`:

- percurso completo e permissões nas chamadas diretas à API;
- pagamento pendente, comprovativo e validado sem ativação: nada comprado;
- duplo clique e 4 pedidos concorrentes: uma só compra;
- compra com HTTP 500 e VM em `initial`;
- compra com HTTP 500 e subscrição sem VM, depois «Concluir configuração»;
- VM existente por configurar;
- item incompatível com o plano (caso NVMe 4 → KVM 2), com bloqueio antes da compra;
- AlmaLinux 9 → 10 com aprovação;
- VM protegida e VM de outro cliente;
- senha mostrada uma só vez e sem fugas;
- price_changed e opções indisponíveis;
- checkout com resumo e retoma do configurador.

O simulador ganhou estes controlos (todos só de ensaio):

- `POST /_next?mode=erro500|erro500vm|ok`
- `POST /_sub`, `POST /_materialize`, `POST /_subs_clear`
- `POST /_templates?set=al10|default`
- os itens `…-brl-1y` e `…-brl-2y`.

As suítes antigas (`vps-purchase`, `vps-install`, `cloud-vps`) passaram a chamar «Iniciar ativação» depois de validar o pagamento, porque validar já não compra.

## 7. Retomar a encomenda VH-ORD-202612-0001 (NVMe 4, Campinas, AlmaLinux 9)

Situação conhecida: foi enviado o item `hostingercombr-vps-kvm2-brl-1y`, a Hostinger respondeu HTTP 500 e ficou no hPanel uma subscrição **KVM 2** com configuração pendente. O plano vendido (NVMe 4, 4 vCPU / 16 GB / 200 GB) não corresponde a um KVM 2 (2 / 8 / 100).

**Não repetir a compra e não usar o botão de nova tentativa até concluir os passos 1 a 4.**

1. Publicar o PR depois de revisto. Correr a migração 25 com `--dry-run` e depois a real. A operação existente fica como iniciada e «por confirmar», sem perder os identificadores.
2. Em **Pedidos → Encomendas → VH-ORD-202612-0001**, carregar em **«Consultar Hostinger»**. A reconciliação procura a subscrição recente. Se for única, compara os recursos e a duração com o plano vendido e mostra a **divergência de recursos** (KVM 2 ≠ NVMe 4). Nada é configurado nem comprado.
3. Corrigir o mapeamento do plano NVMe 4 para o item KVM 4 de 1 ano em **Cloud VPS → Planos e preços**. A verificação plano → item recusa mapeamentos incorretos.
4. Decisão da equipa, com o cliente:
   - **Manter o KVM 2** (o cliente aceita menos recursos): aprovar a divergência de recursos (motivo + «ACEITO A DIVERGENCIA») e usar **«Concluir configuração»**.
   - **Entregar o NVMe 4:** cancelar ou reembolsar a subscrição KVM 2 no hPanel. Depois, verificado no hPanel, usar «Confirmar que nada foi comprado» e **«Iniciar ativação»** com o item correto. A compra autoriza-se com o `VPS_LIVE_PURCHASES` da produção, o limite de custo e a confirmação expressa.
5. **AlmaLinux 9:** se o template deixou de existir, a Hostinger sugere o 10. O painel mostra a divergência de sistema, e só avança se o administrador a aprovar escolhendo o template.

## 8. Limitações da API Hostinger (v3.9.2)

- Não há chave de idempotência na compra. Daí a reserva atómica local e a reconciliação.
- HTTP 202 significa «pagamento em processamento».
- A senha gerada não é devolvida: por isso a senha inicial é definida pela ViralizaHost e entregue pelo mecanismo cifrado.
- Uma subscrição pode existir sem uma VM utilizável durante algum tempo. O estado é mostrado e permite nova consulta.

## 9. Capturas

Em `docs/capturas/vps-venda-entrega/`:

- `checkout-00-configurador.png`, `checkout-01-pagamento.png`: configurador e checkout, com resumo, total e método de pagamento.
- `admin-01-encomenda-pronta-para-ativacao.png`, `admin-02-iniciar-ativacao.png`, `admin-03-encomenda-ativa.png`, `admin-04-tarefas-vps.png`: encomenda no painel.
- `cliente-01-vps-credenciais.png`: Área do Cliente, com as credenciais mostradas uma só vez.

## 10. Regressão completa (`run-all.sh`, simulador)

Todas as suítes passam, exceto:

- `purchase-flows-e2e.cjs`, passo 8 («VPS sem domínio»): procura `#planos a[href^="/comprar/vps-"]`, mas o botão do plano abre o configurador Cloud VPS desde uma missão anterior. `src/app/servidor-vps` não foi alterado por este PR, por isso a falha não vem desta alteração. Fica por adaptar, fora do âmbito.
- `hostinger-activation-e2e.cjs` falhou uma vez na corrida completa e passou 23/23 ao repetir isoladamente. É o registrador de domínios, sem relação com VPS.
