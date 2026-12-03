# Registrador de domínios — Hostinger

Primeiro lançamento: registo de domínios **.com**. A API real respondeu HTTP 200 à disponibilidade e ao catálogo nas 10 extensões internacionais vendidas; **.ai** fica fora da automação até se confirmar um período compatível, com autorização explícita de um administrador em cada encomenda. As outras extensões já podem ser activadas, uma a uma, em Integrações → Registrador. **.ao** e **.co.ao** ficam em registo manual: o painel não as deixa seleccionar. A documentação oficial não confirma o suporte a estas extensões, nem houve consulta à conta.

## Operações da API

Fonte: SDK oficial `github.com/hostinger/api-python-sdk`, pasta `docs/` (DomainsPortfolioApi, DomainsAvailabilityApi, DomainsWHOISApi, BillingCatalogApi, BillingPaymentMethodsApi, BillingOrdersApi e os modelos respectivos).

- Base: `https://developers.hostinger.com`.
- Autenticação: Bearer, com o token gerado no hPanel.
- O portal `developers.hostinger.com` não respondeu a partir do ambiente de desenvolvimento. Tudo o que está abaixo vem do SDK.

| Necessidade | Operação | Confirmada | Uso na ViralizaHost |
|---|---|---|---|
| Listar domínios | `GET /api/domains/v1/portfolio` → `id, domain, type, status, created_at, expires_at, verification` | Sim | «Testar ligação»; recuperação depois de timeout ou 202; encomendas antigas |
| Estado de um domínio | `GET /api/domains/v1/portfolio/{domain}` → `status, registered_at, expires_at, name_servers, …`. Só aparece depois de registado | Sim | «Registado» só com esta confirmação |
| Disponibilidade | `POST /api/domains/v1/availability` `{domain, tlds[], with_alternatives}` → `is_available, is_premium, restriction`. Limite de 90 pedidos/min | Sim | Pesquisa e revalidação antes da compra. Domínios premium vão para revisão manual |
| Preços | `GET /api/billing/v1/catalog?name=.COM*` → `prices[]: id, currency, price, first_period_price, period, period_unit` (cêntimos) | Sim; o filtro é por prefixo (ver «Selecção do produto e do preço») | Produto pela extensão exacta e um só preço do período; caso contrário, revisão manual |
| Comprar e registar | `POST /api/domains/v1/portfolio` `{domain, item_id, payment_method_id?, domain_contacts{owner_id,admin_id,billing_id,tech_id}, additional_details?, coupons?}` → encomenda `{id, status, currency, subtotal, total}` | Sim | Só a partir do diálogo «Registar na Hostinger». Sem `payment_method_id`, a Hostinger usa o método predefinido; a ViralizaHost envia o id do método predefinido mostrado ao administrador |
| Pagamento pendente | Resposta **HTTP 202**: o pagamento está em processamento e o domínio **não** foi registado | Sim | Estado «Pagamento ao fornecedor pendente». Só é possível consultar, nunca comprar de novo |
| Concluir registo já pago | `POST /api/domains/v1/portfolio/{domain}/setup` `{domain_contacts?, additional_details?}`. Sem nova encomenda nem pagamento | Sim | «Concluir registo na Hostinger» |
| Nameservers | `PUT /api/domains/v1/portfolio/{domain}/nameservers` `{ns1, ns2, ns3?, ns4?}` | Sim | Aplicados depois de registado (a compra não aceita nameservers) |
| Contactos do titular | `POST /api/domains/v1/whois` `{tld, country, entity_type, whois_details, tld_details?}` → `{id}`. As chaves exigidas dependem da extensão e do país; um 422 lista as que faltam em `errors.whois_details` | Sim (as chaves por extensão não estão documentadas) | Perfil criado uma vez por titular e extensão. Um 422 pede a correcção antes de qualquer compra |
| Método de pagamento | `GET /api/billing/v1/payment-methods` → `id, name, identifier, is_default, is_expired, is_suspended` | Sim | Só o rótulo (ex.: «Visa **** 4242»). O cartão fica na Hostinger |
| Estado de uma encomenda | Não existe GET de encomendas de facturação | **Não** | A recuperação usa o portefólio. Se continuar inconclusivo, vai para revisão manual no hPanel |
| Verificação pendente | `verification.type`: `manual_review`, `sms_code`, `contact_verification` | Sim | Mostra a acção a fazer no hPanel |

**Campos do titular enviados** (`whois_details`): `first_name`, `last_name`, `company_name`, `email`, `phone`, `address`, `city`, `state`, `zip`, `country` (o `country` também segue no topo do pedido, em ISO de 2 letras).

### Perfil WHOIS: o que está e o que não está confirmado

A documentação oficial (especificação 3.9.2 e SDK) diz só isto: *as chaves exigidas em `whois_details` dependem da extensão, do país e do tipo de entidade e podem ser específicas do país (por exemplo `state_lt`/`zip_lt` na Lituânia, em vez de `state`/`zip`); um 422 lista, em `errors.whois_details`, todas as chaves em falta ou inválidas, com a restrição de cada uma e, nos campos de valores fixos, **todas as opções permitidas**, para corrigir tudo numa só repetição.* **Os nomes das chaves para Angola, o formato do indicativo (campo à parte do número local) e as opções de província não estão documentados.**

Foi isto que causou a janela com listas enormes: a resposta 422 traz, por campo, todas as opções (países, províncias, indicativos), e a janela mostrava o JSON bruto. Os dados guardados (`AO`, `Luanda`, `+244…`) eram enviados tal como estão. Não é possível confirmar sem a resposta real qual o formato aceite; por isso a integração passou a **seguir o que a própria API indica**:

1. **Reutilizar antes de criar.** `GET /api/domains/v1/whois?tld=com` lista os perfis da conta. Se existir um do mesmo titular (extensão, país, tipo, e-mail e nome iguais), é reutilizado e **nada é criado**. A API também tem `GET /whois/{id}/usage` e `PUT /whois/change`, mas não são precisos para este fluxo.
2. **Criar com os dados guardados.** `POST /whois` com as chaves habituais.
3. **Uma repetição guiada pela API (só do perfil, sem custo).** Se o 422 pedir um indicativo (chave tipo `phone_country_code`), o valor vem do país do titular, o número local fica sem indicativo e, quando há lista de opções, só se usa uma opção que a API aceite. Província e país só se corrigem por **igualdade** com uma opção da API (sem acentos nem maiúsculas); nunca por aproximação.
4. **Sem inventar.** Código postal em falta, ou número de porta, nunca se preenchem com `0000` ou valores semelhantes: se a Hostinger exigir o campo, o pedido fica **«Pendente de revisão»** com a explicação. A morada pode ficar sem número de porta.

### Rejeição «geral» (sem campo identificado)

Se o 422 trouxer uma mensagem **da própria `whois_details`** (em vez de uma chave por campo), ou nenhum `errors`, não há campo a corrigir. A janela mostra *«Nenhum pedido de compra foi enviado. A Hostinger não aceitou o perfil do titular e não indicou qual dado precisa de correção. Referência: VH-ORD-…/xxxxxx.»*, **não conta como campo** e nunca mostra «_general». Só é atribuída a um campo se a mensagem citar **um único** campo conhecido (`whois_details.state`, «zip»…). Uma rejeição geral com opções enumeradas já foi tratada, por engano, como «Campo _general — Escolha um valor aceite»: era o fallback de `friendly()` sobre a chave `_general` que `parseIssues` cria para `errors.whois_details`.

**Diagnóstico seguro** (evento `whois` da operação e `pm2 logs viralizahost | grep "whois rejeitado"`): `ref`, código HTTP, etapa (`criar_perfil_whois`), tentativa, se os campos foram ajustados, nomes das chaves rejeitadas (e nº de opções), **forma** da resposta (só chaves e tipos, ex.: `whois_details:array(1)`) e um resumo curto com e-mails e números longos mascarados e as listas omitidas. Nunca o corpo do pedido nem dados pessoais.

### Mensagens e estados na janela «Registar na Hostinger»

- Cada rejeição aparece **junto do campo**, em português, com um resumo curto no topo; o foco vai para o primeiro campo com erro e só se mostram os erros da tentativa atual. As listas de valores nunca chegam ao painel nem aos registos (só um resumo técnico sanitizado). Campos de valores fixos curtos (≤ 40) viram uma lista de escolha.
- «Guardar e validar na Hostinger» (e «Validar dados do titular (sem comprar)») cria ou reutiliza o perfil **sem comprar**.

| Situação | Mensagem | Compra enviada? |
|---|---|---|
| Dados do titular rejeitados | «Nenhum pedido de compra foi enviado.» + avisos por campo | Não |
| Falha temporária (timeout, 5xx) ao validar | indica que pode validar novamente | Não |
| Compra enviada, resposta inconclusiva | «Resultado por confirmar. Consulte o estado na Hostinger antes de repetir.» | Sim: segunda compra **bloqueada** |
| Falha desconhecida | mensagem curta com a referência do incidente; o detalhe sanitizado fica no registo do servidor | — |

## Selecção do produto e do preço (catálogo)

O filtro `GET /api/billing/v1/catalog?name=.COM*` é por **prefixo**. Respostas reais:

| Filtro | Produtos devolvidos |
|---|---|
| `.COM*` | .COM Domain, .COM.BR Domain, .COM.ES Domain, .COMPANY Domain |
| `.NET*` | .NET Domain, .NET.IN Domain, .NETWORK Domain |
| `.ORG*` | .ORG Domain, .ORG.BR Domain, .ORG.UK Domain |
| `.SHOP*` | .SHOP Domain, .SHOPPING Domain |
| `.AI*` | .AI Domain, sem preço de 1 ano (o teste só listou outro período) |

Regra (`src/lib/registrar/hostinger-catalog.ts`):
1. O produto escolhe-se pela **extensão exacta do nome** («.COM Domain» → `.com`; «.COM.BR Domain» → `.com.br`). A comparação é normalizada e não distingue maiúsculas. Nunca se escolhe por prefixo nem pelo id. Transferências, renovações e outras categorias ficam excluídas.
2. Depois escolhe-se **um** preço para o período pedido: `year` × N, ou `month` × 12·N.
3. Moeda e valores em **unidades menores** ficam tal como a API os devolve (`registrar_operations.cost_minor`, `cost_currency`).
4. Vai para revisão manual quando:
   - não há produto exacto;
   - há mais de um produto exacto;
   - não há preço para o período;
   - há mais de um preço para o período;
   - o preço é inválido.

Testes de regressão com os exemplos reais: `node --test scripts/registrar/hostinger-catalog.test.mjs`.

**Consulta só de leitura** (só faz `GET` ao catálogo). Lista os produtos devolvidos, o produto exacto, todos os seus períodos (unidades menores e moeda) e a selecção. Para confirmar os períodos de «.AI Domain»:

```bash
read -rsp "Token Hostinger: " HOSTINGER_TOKEN; echo; cd /var/www/viralizahost-main && HOSTINGER_TOKEN="$HOSTINGER_TOKEN" node scripts/registrar/hostinger-catalogo.mjs .ai .com .net .org .shop; unset HOSTINGER_TOKEN
```

**.ai** está em registo manual (`manualExtensions` da Hostinger em `src/lib/registrar/settings.ts`): o painel mostra-a desactivada «(por confirmar)» e o servidor recusa-a. Só deve sair desta lista quando a consulta acima mostrar um período compatível com a oferta da ViralizaHost (registo de 1 ano a 3 anos). Os preços de venda **não** são alterados com base nestes valores.

## Comportamento na ViralizaHost

1. **Integrações → Registrador → Hostinger**
   - Token próprio, guardado cifrado (o mesmo mecanismo das outras credenciais). O painel só mostra «configurado»; mudar de fornecedor apaga o token anterior.
   - «Testar ligação» só faz leituras (portefólio e métodos de pagamento) e diz se o token foi aceite.
   - Em produção o endereço da API é sempre o oficial. Em ensaio aponta para a API simulada.
2. **Aprovar o pagamento nunca compra.** O domínio fica em «Aguarda autorização: Registar na Hostinger».
3. **«Registar na Hostinger…»** (encomenda paga, domínio .com autorizado):
   - Pré-visualização com domínio, período, titular, nameservers, custo e moeda da Hostinger, e método de pagamento predefinido, com o aviso de que pode haver débito.
   - O administrador marca a confirmação e confirma.
   - Antes de enviar, o servidor volta a validar pagamento, portefólio, disponibilidade, custo e titular. Se algo mudou desde a pré-visualização, pede nova revisão.
4. **Segurança contra duplicação**
   - Uma operação por item (`registrar_operations`) e uma reserva de 120 s: duplo clique, dois separadores ou dois administradores geram uma só compra.
   - Timeout ou resposta ambígua (5xx) → «inconclusivo». A acção seguinte consulta o portefólio; se o domínio aparecer, associa-o sem nova compra.
   - Se continuar ausente, vai para revisão manual no hPanel. Só então «Libertar nova tentativa…», com nota obrigatória e nova consulta antes de libertar.
5. **Encomendas antigas** (cenário de referência VH-ORD-202611-0002 / krutuja.com). Antes de qualquer compra, a ViralizaHost consulta a conta:
   - domínio já registado → «Associar (sem nova compra)»;
   - domínio pago a aguardar configuração → «Concluir registo (sem nova compra)».
6. **Nameservers e DNS.** Os nameservers da encomenda são aplicados depois do registo. Uma falha aparece à parte («Nameservers por aplicar», com repetição) e não desfaz o registo. «DNS pendente» mantém-se até a delegação pública responder com os nameservers esperados («Verificar DNS»).
7. **«Marcar como registado…»** mantém-se para registos manuais (com referência) e nunca chama a Hostinger.

## Migração

`database/mariadb/migrations/20261127_11_registrar_hostinger.sql`. É idempotente e não altera dados existentes:
- acrescenta colunas a `registrar_operations` (autorização, custo, item, encomenda do fornecedor, nameservers, DNS e reserva);
- cria `registrar_operation_events`, com a auditoria de cada tentativa e consulta;
- cria `registrar_contacts`, com os perfis WHOIS criados na Hostinger.

## Configurar em produção (só leitura)

1. hPanel → perfil → **API** → gerar um token. Guarde-o só no painel da ViralizaHost.
2. Painel ViralizaHost → **Integrações → Registrador de domínios**:
   - Fornecedor «Hostinger», modo «Produção»;
   - colar o token;
   - seleccionar só **.com**;
   - «Guardar».
3. **Testar ligação**. Deve aparecer «Token aceite pela Hostinger: N domínio(s) na conta. Método de pagamento predefinido: …». Este teste só lê; não compra nem regista.
4. Activar a integração (exige um teste bem-sucedido). Activar não compra nada: cada compra continua a exigir «Confirmar e registar» numa encomenda.
5. Validar a encomenda antiga, só por leitura: Encomendas → VH-ORD-202611-0002 → «Registar na Hostinger…» abre a pré-visualização, que só consulta a conta.
   - Se krutuja.com já estiver pago na conta Hostinger, o diálogo propõe «Concluir registo (sem nova compra)».
   - Se já estiver registado, propõe «Associar domínio já registado».
   - Se não estiver na conta, mostra o custo e o botão de compra. **Não confirmar a compra** sem decisão explícita.

## Publicação

Executar depois do merge na `main`. Aplica a migração `20261127_11_registrar_hostinger.sql`, compila e reinicia **só** `viralizahost`. Não altera a configuração do registrador e não chama a Hostinger.

```bash
bash -s <<'PUBLICAR'
set -euo pipefail
GIT_DIR=/var/www/viralizahost-main
PROD_DIR=/var/www/viralizahost
DB=viralizahost_viralizaHost
TS=$(date +%F-%H%M)

echo "== 1. Commit da main e versão em produção"
git -C "$GIT_DIR" fetch -q origin main
git -C "$GIT_DIR" checkout -q main
git -C "$GIT_DIR" merge -q --ff-only origin/main
COMMIT=$(git -C "$GIT_DIR" rev-parse HEAD)
DEPLOYED=$(curl -fsS https://viralizahost.com/api/version | grep -o '"commit":"[0-9a-f]\{40\}"' | cut -d'"' -f4 || true)
[ -n "$DEPLOYED" ] || { echo "Não foi possível ler o commit em produção (/api/version) — parar"; exit 1; }
echo "main: $(git -C "$GIT_DIR" log --oneline -1) · produção: $DEPLOYED"
git -C "$GIT_DIR" merge-base --is-ancestor "$DEPLOYED" "$COMMIT"
git -C "$GIT_DIR" diff --name-only "$DEPLOYED" "$COMMIT" -- database/mariadb/migrations

echo "== 2. Configuração (só nomes, sem valores)"
for k in WHM_ENCRYPTION_KEY; do grep -q "^$k=." "$PROD_DIR/.env.local" && echo "$k: definido" || { echo "$k: EM FALTA — o token não pode ser cifrado"; exit 1; }; done
grep -q '^REGISTRAR_TEST_PROVISIONING=1' "$PROD_DIR/.env.local" && { echo "REGISTRAR_TEST_PROVISIONING=1 em produção — remover antes de publicar"; exit 1; } || true

echo "== 3. Backup da base e da pasta de produção"
mysqldump --defaults-extra-file="$HOME/.vh-my.cnf" --single-transaction --routines "$DB" | gzip > "/var/backups/viralizahost-base-$TS.sql.gz"
gunzip -t "/var/backups/viralizahost-base-$TS.sql.gz"
tar --exclude=node_modules --exclude=.next/cache -czf "/var/backups/viralizahost-prod-$TS.tgz" -C /var/www viralizahost
tar -tzf "/var/backups/viralizahost-prod-$TS.tgz" > /dev/null
chmod 600 "/var/backups/viralizahost-base-$TS.sql.gz" "/var/backups/viralizahost-prod-$TS.tgz"
pm2 describe viralizahost > "/var/backups/viralizahost-pm2-$TS.txt"

echo "== 4. Código (preserva .env.local, node_modules e ficheiros carregados)"
git -C "$GIT_DIR" archive "$COMMIT" | tar -x -C "$PROD_DIR"
git -C "$GIT_DIR" diff --name-only --diff-filter=D "$DEPLOYED" "$COMMIT" | while read -r f; do rm -f -- "$PROD_DIR/$f" && echo "removido: $f"; done
grep -q "$COMMIT" "$PROD_DIR/src/lib/release-id.ts"
cd "$PROD_DIR"
if ! git -C "$GIT_DIR" diff --quiet "$DEPLOYED" "$COMMIT" -- package.json package-lock.json; then npm ci; fi

echo "== 5. Migração (20261127_11_registrar_hostinger.sql)"
env | grep -q '^DB_NAME=' && { echo "DB_NAME definido na shell — parar"; exit 1; } || true
node --env-file=.env.local scripts/mariadb/migrate-schema.mjs
mysql --defaults-extra-file="$HOME/.vh-my.cnf" "$DB" -e "SHOW TABLES LIKE 'registrar_operation_events'; SHOW TABLES LIKE 'registrar_contacts'; SHOW COLUMNS FROM registrar_operations LIKE 'locked_until'; SELECT provider, mode, enabled, JSON_LENGTH(extensions) ext FROM registrar_settings"

echo "== 6. Build e reinício só de viralizahost"
npm run build 2>&1 | tail -5
pm2 restart viralizahost
sleep 8

echo "== 7. Verificação"
curl -fsS https://viralizahost.com/api/version; echo
curl -fsS https://viralizahost.com/api/version | grep -q "\"commit\":\"$COMMIT\"" && echo "OK: produção a servir $COMMIT"
curl -sS -o /dev/null -w "registo Hostinger sem sessão %{http_code} (esperado 401)\n" -X POST -H 'Content-Type: application/json' -d '{}' https://viralizahost.com/api/admin/registrar/hostinger
curl -sS -o /dev/null -w "/admin/settings/integrations/registrar %{http_code}\n" https://viralizahost.com/admin/settings/integrations/registrar
pm2 ls
PUBLICAR
```

Depois seguir «Configurar em produção (só leitura)», acima.

**Reversão:** repor `/var/backups/viralizahost-prod-<TS>.tgz`, compilar e reiniciar `viralizahost`. A migração só acrescenta colunas e tabelas, por isso a versão anterior continua a funcionar.

## Activar e diagnosticar «Registar na Hostinger»

**Correcção do PR seguinte ao #39.** Activar a integração pelo painel era sempre recusado com «Teste a ligação com sucesso antes de activar a integração»:
- A página envia o campo «Utilizador», que fica escondido para a Hostinger, como `''`, e o servidor comparava esse valor com o `NULL` guardado. A configuração contava como «alterada» e o teste de ligação deixava de valer.
- A caixa «Activar integração» ficava marcada depois do erro, por isso a integração parecia activa com `enabled = 0` na base.
- Com `enabled = 0`, a lista de encomendas escondia o botão e «Repetir» gravava «extensão sem integração automática activa».

Agora:
- Os campos vazios contam como «sem valor».
- Se a gravação falhar, a caixa volta ao estado guardado, com a etiqueta «activa/inactiva» e um aviso «ligação testada, mas inactiva».
- A elegibilidade é calculada no servidor com a configuração actual e o domínio normalizado (`GET /api/admin/orders` → `services[].hostinger`), com o motivo visível quando não é elegível.
- As encomendas antigas com acções pendentes aparecem sempre na lista, mesmo fora das 300 mais recentes.

**Consulta só de leitura** em produção (não altera nada):

```bash
mysql --defaults-extra-file="$HOME/.vh-my.cnf" viralizahost_viralizaHost -e "
SELECT provider, mode, enabled, extensions, last_test_ok, last_test_at FROM registrar_settings WHERE id = 1;
SELECT o.order_number, o.payment_status, s.service_type, CONCAT('[', s.domain, ']') dominio, s.provisioning_status, s.provisioning_error, oi.domain_operation
  FROM orders o JOIN services s ON s.order_id = o.id LEFT JOIN order_items oi ON oi.id = s.order_item_id WHERE o.order_number = 'VH-ORD-202611-0002';
SELECT ro.provider, ro.status, ro.provider_status, ro.attempts FROM registrar_operations ro JOIN services s ON s.id = ro.service_id JOIN orders o ON o.id = s.order_id WHERE o.order_number = 'VH-ORD-202611-0002';"
```

Interpretação:
- **`enabled = 0` com `last_test_ok = 1`:** é o bug acima. Depois de publicar, marque «Activar integração» e «Guardar».
- **Linha em `registrar_operations` de outro fornecedor com estado `submitted`/`unknown`:** resolva-a com «Libertar nova tentativa…» ou «Marcar como registado…».

## Perfil WHOIS: chaves que a API pede (VH-ORD-202612-0002)

A Hostinger devolve `errors.whois_details` como lista de mensagens, uma por chave (ex.: `"country_code" must be country`). Cada mensagem é atribuída à chave que cita
(nunca «geral») e o pedido é refeito até 3 vezes, **só a criação do perfil (sem custo, sem compra)**, com os dados guardados do titular: `country` → `country_code`,
indicativo e número local em chaves separadas (`phone_cc`, `phone_number`), `zip_general`, `state_ao`, `organization`. Uma chave sem equivalente guardado (ex.: NIF) não é inventada:
o pedido pára e indica o campo. Um perfil já existente do mesmo titular (extensão, país, tipo, e-mail e nome) é reutilizado em vez de criar outro.

## Concluir registo na Hostinger (assinatura existente)

Quando a compra devolve erro/timeout mas a Hostinger já criou a assinatura (o domínio está no portefólio e ainda não está registado), o painel
(Pedidos → Encomendas → «Registar na Hostinger») passa a oferecer **«Concluir registo na Hostinger»**, que usa a operação oficial
`POST /api/domains/v1/portfolio/{domain}/setup` com `domain_contacts` explícitos (`owner_id`, `admin_id`, `tech_id`, `billing_id`). Não cria nova compra.

- **Antes de propor o passo:** consulta `GET /portfolio/{domínio}` e `GET /portfolio`. Se o domínio já está registado → «Associar»; se aguarda verificação ou o pedido
  de conclusão já foi enviado → só «Consultar estado»; se aguarda configuração → «Concluir registo».
- **Perfil WHOIS ↔ titular:** o perfil usado (indicado, em cache ou existente na conta) tem de corresponder ao titular da encomenda (nome, apelido, e-mail, país, tipo e,
  nas empresas, o nome da empresa). O painel mostra esse titular e o perfil; um perfil incompatível ou inexistente bloqueia o setup (nada é enviado). Sem perfil, cria-se um (sem custo).
- **Compra bloqueada** enquanto existir a assinatura ou o resultado do pedido anterior estiver por confirmar.
- **Um só pedido:** o setup é reservado atomicamente (duplo clique, dois separadores). Resposta inconclusiva (5xx/timeout) → «conclusão pedida — por confirmar»: não é repetido, só se consulta.
- **«Registado» só com confirmação** da Hostinger (nova consulta depois do setup). Ensaio: `scripts/mariadb/rehearsal/hostinger-setup-e2e.mjs`.

## Entrega automatizada de domínios («Aprovar e entregar domínio»)

Fluxo: **encomenda → pagamento confirmado → aprovação do administrador (1 ação) → registo → nameservers → DNS → «Os meus domínios»**.
A confirmação do pagamento continua separada da aprovação que autoriza a compra no fornecedor.

**Validação antes de comprar** (painel, `delivery.checks`): domínio, preço confirmado, dados do titular, perfil WHOIS e nameservers escolhidos. O que bloqueia é listado e os dados preenchidos são preservados.

**Aprovação** (`POST /api/admin/registrar/hostinger {action:'deliver'}`): reserva a operação de forma atómica (bloqueio de 120 s + reservas de compra/setup) e executa só o que falta, consultando sempre o fornecedor antes de repetir:

| Estado | Passo |
| --- | --- |
| Sem compra e tudo confirmado | um único pedido de compra |
| Subscrição `pending_setup` | conclui o registo com o perfil WHOIS validado |
| Timeout / erro inconclusivo / estado pendente | consulta o fornecedor (`reconcile`) antes de qualquer nova tentativa |
| Já registado | associa e segue para o DNS |

«Registado» só aparece depois da confirmação do registador.

**DNS** (`runDns`, retomável com `resume_dns` – nunca repete compra nem registo):

| Modo | Escolha do cliente | Comportamento |
| --- | --- | --- |
| `hosting` | domínio + alojamento ViralizaHost | espera o aprovisionamento do WHM (que cria a zona) e verifica; nunca cria zona paralela; `afterHostingProvisioned` retoma automaticamente |
| `viraliza` | só domínio, DNS ViralizaHost | consulta o WHM (`dumpzone`) e cria a zona (`adddns`) apenas se faltar; `domain_zones` garante uma zona por domínio; após erro confirma se a zona foi criada |
| `external` | nameservers externos | aplica e verifica a delegação; a zona é gerida pelo fornecedor externo |

Verificação (`src/lib/dns/probe.ts`): delegação pública + SOA autoritativo em `ns1` e `ns2`. Veredictos: `ok`, `propagating`, `zone_missing` (REFUSED/NXDOMAIN/…), `wrong_delegation`, `unreachable`. Falha de DNS → «Domínio registado · DNS pendente» + «Retomar configuração DNS». Sem destino de alojamento definido, site e e-mail ficam por configurar (não se inventam IPs).

**Cliente** (`/domains`, `/orders/[id]`): progresso pagamento → registo → DNS → alojamento; nameservers, expiração, «Verificar DNS» (`POST /api/client/domains`, só leitura, restrito ao dono) e renovação. Pedidos de verificação de contacto aparecem com instruções.

**Ensaios**: `scripts/mariadb/rehearsal/domain-delivery-e2e.mjs` (70 verificações; Hostinger + WHM simulados com DNS autoritativo UDP) e `scripts/registrar/dns-probe.test.mjs`. Variáveis só de ensaio: `VH_DNS_TEST=1`, `DNS_TEST_RESOLVER`, `DNS_TEST_SERVERS` (ignoradas em produção sem `VH_DNS_TEST=1`).

**Destino do DNS (`adddns`)**: o contrato da função assume `ip` obrigatório (não foi possível confirmar na documentação do cPanel a partir do ambiente de desenvolvimento, nem num WHM real). Por isso, **sem destino definido não se envia `adddns`**: o domínio fica «Registado · DNS pendente» na fase `awaiting_destination`. O painel pede o IPv4 público do servidor de alojamento (campo «Destino do site e e-mail»; privados, loopback e reservados são recusados) e «Retomar configuração DNS» repete só o DNS (`resume_dns` / `deliver` aceitam `destinationIp`). Se já existir uma conta de alojamento do cliente para o domínio, usa-se o seu IP.

**Bloqueio expirado (120 s)**: cada operação guarda um `lock_token`; só o dono liberta o bloqueio. Se expirar com a 1.ª operação em curso: a compra não se repete (reserva atómica `submitted`; a 2.ª consulta o fornecedor e a escrita tardia da 1.ª não repõe o estado), e a zona não se duplica (reserva atómica em `domain_zones`; reserva `creating` com menos de 300 s impede um 2.º `adddns`). Ensaios na secção 12 de `domain-delivery-e2e.mjs`.

**Limitações**: o contrato real do `adddns` (obrigatoriedade de `ip`) por confirmar num servidor real; o estado `pending_setup` do fornecedor foi validado só no simulador (a evidência real da assinatura 37044019 exige a consulta, só de leitura, com o token de produção, que não existe neste ambiente); a verificação de DNS real depende de propagação.
