# «Instalar painel» na Área do Cliente (Os meus VPS → SO e aplicações)

## Diagnóstico: porque só apareciam sistemas operativos
Não foi possível consultar o catálogo real nem a VM 2225125 (não há token de produção nesta sessão): **nada abaixo vem de consultas reais**. Causas confirmadas no código e na especificação oficial (OpenAPI 6.3.0 da Hostinger):

- A API devolve cada template só com `{id, name, description, documentation}`: **não há categoria, indicador de painel, licença nem compatibilidade**. A classificação é feita pela ViralizaHost (`classifyTemplate`, heurística por nome) e pelo mapeamento do administrador (Cloud VPS → Integrações → Imagens).
- Templates novos são importados com `enabled:false`; só o que o administrador activa aparece.
- A lista «Reinstalar» misturava as categorias e filtrava licenças pagas (`sellable`), plano, RAM e localização; os painéis ficavam de fora ou misturados.
- A especificação não menciona CloudPanel, cPanel nem Plesk: **IDs reais de templates de painel, licenças e requisitos não estão confirmados** e não foram inventados. O ID 1220 (CloudPanel) existe só no simulador.

## O que foi implementado
- Secção própria «Instalar painel» (separador «SO e aplicações»): por painel mostra nome, SO incluído, licença (confirmada / por confirmar), disponibilidade para o VPS e motivo do bloqueio; «Instalar» só no modelo elegível. CloudPanel e cPanel/WHM surgem primeiro.
- «Reinstalar» passou a listar só sistemas operativos; um painel enviado por essa via é recusado (422).
- Catálogo vazio ≠ fornecedor indisponível (mensagens distintas). Painéis manuais (id não numérico/origem manual) são marcados como instalação pela equipa.
- Admin: campo «Licença confirmada» por imagem (`licenseConfirmed`), além de `accessUrl`, `minRamGb`, `includedOs`.

## Segurança (servidor)
Posse do VPS, estado, VM interna/protegida e `clientManagement` revalidados em cada pedido; o modelo é resolvido no catálogo autorizado e a elegibilidade recalculada (activo, plano/localização, RAM mínima face à VM real, licença paga ou por confirmar → bloqueado, template presente no fornecedor, VM ligada/desligada, sem acções pendentes). Confirmação explícita (aceitar + escrever REINSTALAR). Reserva atómica por VPS (`vps_install_operations`, índice único `(service_id, active)`): cliques duplos e pedidos concorrentes resultam num só `recreate`. Resposta inconclusiva (timeout/5xx) fica «por confirmar»: não se repete até reconciliar com o fornecedor (só contam acções posteriores ao pedido, `baseline_action`); sem qualquer sinal após `VPS_INSTALL_NO_EVIDENCE_SECONDS` (120 s) a reserva é libertada. A chave de host SSH é invalidada após cada reinstalação (o terminal continua a exigir verificação da identidade do servidor). Sem compra de licenças. Auditoria: `client_install_requested|reinstall|unknown|failed|done`, `client_panel_password` (sem segredos).

## Progresso e acesso
Pedido aceite → Instalação em curso → Instalação concluída (ou «Resultado por confirmar» / «Erro»), recuperado ao recarregar. «Instalação concluída» ≠ painel disponível: «Abrir painel» só com endereço configurado pelo administrador **e** porta a responder; senão explica o passo seguinte. A palavra-passe do painel (`PUT …/panel-password`) é enviada uma vez ao fornecedor e nunca guardada nem registada; as ligações não têm credenciais.

## Ensaios (todos no simulador; nenhuma reinstalação real)
`vps-install-panel-e2e.cjs` (89): catálogo com painel elegível / sem painéis / fornecedor em baixo; selecção, requisitos e cancelar sem enviar; sucesso e estado após recarregar; modelo inválido/incompatível, licença por confirmar, VPS de outro cliente, VM protegida; clique duplo e 6 pedidos concorrentes; resposta lenta, 5xx e recusa 4xx (contagem de `recreate` em cada cenário); chave de host; regressão da reinstalação de SO; desktop e mobile. Regressão: vps-install 121, vps-access 94, vps-delivery 96, vps-terminal 104, vps-purchase 143, vps-cycles 52, cloud-vps 158, `node --test scripts/vps` 18.
Limitação: o simulador não aborta a ligação do cliente; o «timeout» é coberto por resposta lenta (200 tardio) e por 5xx tardio, não por abort real.

## Por verificar antes de produção
IDs reais dos templates de painel e SO incluído; licenças/requisitos (RAM, disco) por painel; endereço e porta de acesso de cada painel; consulta só-leitura à VM 2225125 com o token real.
