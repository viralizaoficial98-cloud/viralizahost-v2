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

`scripts/mariadb/rehearsal/vps-delivery-e2e.cjs` (96 verificações), contra `mock-hostinger.mjs`:

- percurso completo e permissões nas chamadas diretas à API;
- pagamento pendente, comprovativo e validado sem ativação: nada comprado;
- duplo clique e 4 pedidos concorrentes: uma só compra;
- compra com HTTP 500 e VM em `initial`;
- compra com HTTP 500 e subscrição sem VM, depois «Concluir configuração»;
- VM existente por configurar;
- item realmente incompatível com os recursos vendidos (4 vCPU / 16 GB / 200 GB num KVM 2), com bloqueio antes da compra;
- **caso real:** «VPS NVMe 4» = KVM 2 (2 / 8 / 100 / 8 TB), SKU `hostingercombr-vps-kvm2-brl-1y`, Campinas, AlmaLinux 9. A verificação passa mesmo com nomes diferentes. HTTP 500 com subscrição, subscrição sem VM com motivo, VM `initial` com ID confirmado e «Concluir configuração». AlmaLinux 9 indisponível pede aprovação antes de trocar para o 10. Com o AlmaLinux 9 disponível, configura sem aprovação;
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

## 7. Retomar a encomenda VH-ORD-202612-0001 (VPS NVMe 4, Campinas, AlmaLinux 9, ciclo anual)

**Correspondência comercial:** «VPS NVMe 4» na ViralizaHost é «KVM 2» na Hostinger: 2 vCPU, 8 GB de RAM, 100 GB NVMe e 8 TB de tráfego. O SKU esperado para o ciclo anual é `hostingercombr-vps-kvm2-brl-1y`. O item enviado estava, portanto, **certo**.

A validação (`checkPlanMapping` antes de comprar, `checkBoughtMatches` depois) **nunca compara nomes**. Compara o mapeamento comercial (o item pertence ao produto associado ao plano), os recursos (vCPU, RAM, disco e tráfego) e o ciclo (12 meses). O nome «KVM 2» da subscrição contra «VPS NVMe 4» do plano não gera divergência. O ensaio `vps-delivery-e2e.cjs`, secção 9b, cobre este caso.

Situação conhecida: foi enviado `hostingercombr-vps-kvm2-brl-1y`, a Hostinger respondeu HTTP 500 e ficou no hPanel uma subscrição KVM 2 com a configuração pendente.

**Não iniciar nova compra.** Nenhum passo abaixo compra. Se «Iniciar ativação» for usado por engano, o sistema recusa (409), porque já existe uma operação.

1. Publicar o PR depois de revisto. Correr a migração 25 com `--dry-run` e depois a real. A operação existente passa a «iniciada» e «por confirmar». Os identificadores do fornecedor ficam como estavam.
2. Em **Pedidos → Encomendas → VH-ORD-202612-0001**, carregar em **«Consultar Hostinger»**. A reconciliação:
   - procura a subscrição recente do catálogo VPS que ainda não esteja reclamada por outra operação (se houver várias, pede revisão manual e não escolhe);
   - confirma que os recursos e o ciclo coincidem com o vendido. Para o KVM 2 anual coincidem, por isso **não há divergência**;
   - se a API ainda não expõe uma VM utilizável (configuração pendente no hPanel), mostra o motivo («subscrição … sem VM utilizável»). Basta consultar de novo mais tarde.
3. Quando existir uma VM da subscrição, com **ID confirmado** e em estado `initial`, o painel mostra **«Concluir configuração»**. Como a subscrição foi encontrada por pesquisa (não por resposta nem por hostname), a configuração nunca é automática: exige este clique e a confirmação.
   - Em alternativa, depois de conferir a VM no hPanel, associar pelo ID com **«Associar VPS…»**. Esta ação recusa VMs protegidas, internas ou ligadas a outro cliente.
4. «Concluir configuração» envia o `setup` com os dados da encomenda: **Campinas** (centro de dados), **AlmaLinux 9** (template), hostname e chaves SSH. A senha inicial, se o administrador quiser definir uma, é pedida na ativação. Se a operação não a tiver, o cliente define o acesso em «Os meus VPS».
5. **AlmaLinux 9 indisponível:** o sistema não troca a versão sozinho. Pára antes de configurar, mostra o contratado («AlmaLinux 9») e o que a Hostinger oferece (por exemplo AlmaLinux 10), e pede aprovação expressa. A aprovação exige o template escolhido, um motivo e o texto «ACEITO A DIVERGENCIA». Só depois de aprovada a configuração segue. Convém confirmar com o cliente antes.
6. Com a VM em `running`, o serviço fica ativo e associado ao cliente, e aparece em «Os meus VPS».

Se o passo 2 apontar uma divergência real (recursos ou ciclo diferentes do vendido), nada é configurado. Nesse caso a decisão é da equipa, com o cliente: aprovar a divergência ou tratar a subscrição no hPanel.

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
