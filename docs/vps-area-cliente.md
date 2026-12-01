# Área do Cliente: «Os meus VPS»

A página de detalhe de um VPS (`/vps/:id`) está organizada em seis separadores. O acesso ao servidor tem prioridade: o cartão «Acesso ao VPS» é o primeiro bloco da Visão geral. Quando o acesso ainda não foi definido, a página abre diretamente em «Acesso».

| Separador | Conteúdo |
|---|---|
| **Visão geral** | Acesso ao VPS (IP, utilizador, porta, comando SSH copiável), detalhes, ficha técnica, energia (ligar, desligar e reiniciar, ações que já existiam) e renovação/upgrade |
| **Acesso** | Guia de primeiro acesso, chaves SSH públicas (com origem e remoção), redefinição da palavra-passe root, nota sobre a consola |
| **Segurança** | Firewall do VPS e boas práticas |
| **Backups e monitorização** | Backups, snapshots e métricas |
| **SO e aplicações** | Reinstalar (destrutivo) e Docker Manager |
| **DNS** | Hostname, DNS inverso (PTR) e servidores de nomes da VM |

## Acesso ao VPS

- **Comando SSH:** `ssh root@<IP>`, copiável, mais o IP.
- **Chaves públicas SSH** (`GET …/ssh-keys` da Hostinger). Cada chave mostra a impressão digital SHA256 (o navegador **não recebe o corpo da chave**) e a origem:
  - **Adicionada por si:** foi adicionada no portal. É removível.
  - **Do seu pedido:** foi indicada na encomenda. É removível.
  - **Equipa ViralizaHost:** foi posta na ativação pela equipa (suporte e entrega). **Não é removível** no portal.
  - **Gerida pelo fornecedor:** qualquer outra chave, por exemplo posta no hPanel. **Não é removível** no portal.
- **Remover uma chave** exige escrever REMOVER. O servidor só aceita impressões digitais de chaves desta VM. Se a remoção deixar a VM sem chaves nem palavra-passe definida, o cliente é avisado.
- **Palavra-passe root:** a ação existente, com regras visíveis. A palavra-passe segue uma só vez para a Hostinger e nunca é guardada nem registada.
- **Guia de primeiro acesso:**
  - definir a forma de entrada;
  - abrir o terminal (PowerShell no Windows, Terminal no macOS e Linux);
  - ligar-se;
  - confirmar a impressão digital do servidor na primeira ligação;
  - proteger o servidor.

## Consola web: avaliação

**Não existe uma API oficial da Hostinger para criar uma sessão de consola web de um VPS.** A especificação 3.9.2 (todos os caminhos `/api/vps/v1/…`) não tem nenhum recurso de consola, VNC, WebSocket ou terminal. A única ocorrência de «console» na especificação é o registo de uma aplicação Node.js (hospedagem). Por isso **não foi integrada nenhuma consola**.

**Terminal SSH próprio (avaliado, não implementado).** Seria tecnicamente possível: um terminal no navegador, com um proxy no servidor que abre a ligação SSH ao VPS. Exigiria o seguinte:

1. **Um serviço WebSocket separado.** Os route handlers do Next.js não fazem upgrade de WebSocket. Seria preciso um processo próprio atrás do nginx, com autenticação por token curto emitido pela sessão do cliente.
2. **Credencial do cliente só em memória.** O proxy teria de receber, por sessão e sem a guardar, a palavra-passe ou a chave privada do cliente. O desenho «a credencial nunca passa pelo servidor» é incompatível com um terminal web; a alternativa é o cliente carregar a chave privada em cada sessão, o que é uma decisão de segurança a tomar.
3. **Validação da chave do servidor.** A API não devolve a chave do host (host key). Seria preciso fixá-la na primeira ligação (trust on first use) e alertar quando mudar, guardando a impressão digital por VM, e tratar reinstalações.
4. **Sessão limitada.** Isolar por VM (só o IP da VM do titular, verificado em cada pedido), com expiração, limite de tempo e de sessões, auditoria e proteção contra uso do proxy para chegar a outros destinos.
5. **Rede.** Saída SSH a partir do servidor da aplicação para os IPs dos VPS.

Como nenhuma opção segura e funcional ficou pronta neste PR, **o acesso por SSH continua disponível** e a interface diz expressamente que a consola web não existe, com o comando a copiar. Se a ViralizaHost quiser avançar, o próximo passo é decidir o ponto 2 (credencial) e criar o serviço do ponto 1.

## Capacidades reais

`GET …?view=capabilities` sonda a Hostinger (só leitura, 60 s em cache) antes de oferecer cada ação:

| Ação | Como é confirmada |
|---|---|
| Energia, palavra-passe root, chaves SSH, reinstalar, hostname, PTR, servidores de nomes | Disponíveis na API para qualquer VM |
| Métricas, backups, firewall | `GET` ao recurso. 404, 403 ou 422 significam «não disponível» e o separador mostra o motivo em vez do cartão |
| Snapshots | `GET …/snapshot`: um 404 quer dizer «sem snapshot» (suportado) |
| Docker Manager | `GET …/docker`: só existe em VMs com Docker. Sem isso, explica que é preciso uma instalação com Docker |
| Consola web | Indisponível (ver acima) |

**Docker Manager:** só gere projetos já existentes (listar, ligar, parar e reiniciar; remover com confirmação). Criar ou atualizar projetos fica de fora, porque executaria código arbitrário do cliente a partir de um URL.

**Monarx:** não é oferecido no portal, porque o custo e a licença não estão confirmados.

## Destrutivas e custos

- **Destrutivas, com confirmação escrita:**
  - reinstalar (REINSTALAR);
  - restaurar um backup ou snapshot (RESTAURAR);
  - apagar um snapshot (APAGAR);
  - remover uma chave SSH (REMOVER);
  - remover um projeto Docker (REMOVER);
  - repor o hostname (REPOR);
  - alterar os servidores de nomes (ALTERAR);
  - remover o PTR (REMOVER).
- **Interrupção de serviço:** desligar e reiniciar pedem confirmação.
- **Custos:** nenhuma das ações oferecidas no portal gera custos adicionais. O que implica custos (renovação, upgrade) continua a seguir pedido ao suporte.

## Segurança no servidor

- **Posse:** cada função resolve o serviço por `services.profile_id`. O VPS de outro cliente responde 404, sem revelar que existe.
- **VMs interditas:** além das protegidas (`vps_instances.is_protected` e a lista fixa), recusam-se com 403 VMs internas e VMs que pertençam a outro serviço, na tabela das operações ou em `vps_instances`.
- **Escopo por VM:** chaves SSH, backups, projetos Docker e IPs (PTR) só aceitam identificadores que pertençam a **esta** VM.
- **Segredos:** palavras-passe e chaves privadas nunca são registadas nem devolvidas. A auditoria guarda só a impressão digital. Nenhuma credencial, sessão ou token da conta Hostinger chega ao navegador.
- **Limites:** todos os pedidos têm limite de taxa por cliente e IP.

## Testes

`scripts/mariadb/rehearsal/vps-access-e2e.cjs` (simulador, sem compras reais), 94 verificações:

- acesso e comando SSH;
- chaves (origem, remoção e proteção das chaves da equipa e do fornecedor);
- palavra-passe root sem fugas para registos;
- capacidades e Docker (com e sem Docker na VM);
- DNS (hostname, PTR, nameservers);
- o cliente 2 tenta tudo no VPS do cliente 1 (a VM não recebe nenhuma operação);
- VM protegida, interna e de outro serviço;
- separadores e capturas, em desktop e iPhone.

Capturas em `docs/capturas/vps-area-cliente/`.
